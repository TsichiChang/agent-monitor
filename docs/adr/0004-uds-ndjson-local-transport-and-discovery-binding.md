# 采用 POSIX Unix Domain Socket + NDJSON 单向流作为默认本机转发与发现绑定

为在不托管任何 **Harness** 进程的前提下，同时兼顾 `claude`、`codex`、`agy`、`pi` 四端差异巨大的 **Adapter** 运行形态（亚毫秒延迟敏感的同步 Hook、短命异步 Hook、以及 `pi` 进程内扩展与各端常驻 Watcher），我们决定将 **POSIX `AF_UNIX` `SOCK_STREAM` + UTF-8 NDJSON 单向行流** 定为 v1 唯一必选（MUST）的默认本机转发绑定，采用 **N-to-1** 单一 **Ingest Endpoint**、热路径零发现文件直连、无盘化分级断连容错，以及严格非阻塞的帧上限与背压熔断契约。

## Considered Options

- **Loopback HTTP（`127.0.0.1` POST）作为默认绑定**：放弃。端口存在冲突或动态发现负担；`127.0.0.1` 缺乏操作系统级同用户隔离，易受本机其他进程或浏览器侧访问，被迫引入本机 Token/鉴权机制（超出 v1 范围）；同步 Hook 走 HTTP/子进程握手开销高于 UDS；且短请求模型无法为 **Persistent Adapter** 提供原生连接 `EOF` 即时重启感知。
- **v1 同时强制监听 UDS 与 Loopback HTTP 双绑定**：放弃。增加双倍规范面与测试成本，且调研已证实 `claude` 的 `SessionStart` 并不支持原生 `type: "http"` Hook，仍需命令转发路径，HTTP 并不能消除命令侧适配。
- **文件系统 Spool 目录（监控端轮询消费小文件）**：放弃。高频事件与 `300ms` `statusLine` 会产生大量小文件 I/O、锁竞争、顺序漂移与清理负担，违背低延迟轻量转发定位。
- **多 Monitor Core 扇出（Adapter 发现并多播至多个监听端）**：放弃。把路由发现、部分失败与超时放大直接压给每个 **Harness** 的 Hook 与扩展；多 UI/多消费者扇出应由单一 **Monitor Core** 在下游统一承担。
- **Monitor Core 离线时在本地磁盘 Spool 队列补发**：放弃。离线落盘引入文件锁、过期事件风暴与磁盘清理复杂度；结合已锁定的中途接入快照恢复机制与 **Persistent Adapter** 重连快照补发即可覆盖无盲区恢复。
- **逐帧应用层 ACK 或常驻连接双向 `hello ↔ welcome` 握手**：放弃。引入往返 RTT 与读循环状态机，一旦 **Monitor Core** 处理缓慢或卡死，ACK 阻塞极易反噬拖慢或卡死目标 **Harness**。
- **热路径读取发现文件，或在 macOS 默认使用 `$TMPDIR` / `/tmp`**：放弃。发现文件给 `agy` 同步 Hook 增添额外文件打开与 JSON 解析开销；macOS 下 GUI 应用（如 Antigravity App / IDE / Desktop）与终端/tmux 进程的 `$TMPDIR` 往往不同，会导致同一用户下的 **Adapter** 与 **Monitor Core** 找不到彼此，而 `/tmp` 另引入目录抢注与权限校验风险。
- **二进制长度前缀帧、不设单帧上限或仅定性描述非阻塞**：放弃。二进制帧损失 `nc`/`socat` 与行级日志的直观调试能力；无上限帧易被误透传的大段工具输出拖垮缓冲；不给出推荐默认超时与队列边界会导致四端实现者口径漂移（如误配秒级同步超时拖死 `agy`）。

## Consequences

- **单一必选传输绑定与跨平台边界**：
  - v1 规范以 POSIX（macOS / Linux）的 **`AF_UNIX` `SOCK_STREAM` + UTF-8 NDJSON** 为唯一必选默认本机传输绑定；Loopback HTTP 仅保留为未来可选扩展，非 v1 必选。
  - 若未来实现扩展至 Windows，规范约定以 Named Pipe（如 `\\.\pipe\agent-monitor-v1`）承载完全同构的单向 NDJSON 字节流语义，v1 不展开 Windows 专属 ACL 与发现细节。
- **N-to-1 端点发现、权限与单实例保护**：
  - 所有 **Adapter** 仅向本机当前用户的单一 **Ingest Endpoint** 上报，热路径零发现文件 I/O，按确定性优先级解析路径：`AGENT_MONITOR_SOCKET` > `$XDG_RUNTIME_DIR/agent-monitor/ingest.sock`（若设置 `XDG_RUNTIME_DIR`）> `$HOME/.agent-monitor/ingest.sock`（macOS 及无 `XDG_RUNTIME_DIR` 环境默认，安全低于 macOS `sun_path` 104 字节限制且跨 GUI/终端一致）；同时提供 `AGENT_MONITOR_DISABLED=1` 作为显式静默关闭开关。
  - 端点父目录强制 `0700`、Socket 文件强制 `0600`（同机 OS 用户隔离）。
  - **Monitor Core** 启动时通过同目录排他锁文件（如 `ingest.lock`）或非阻塞 `connect()` 探测现有 socket：若已有存活 **Monitor Core** 则快速失败退出，禁止静默抢占覆盖；仅当确认是上次崩溃遗留的死 socket 时 `unlink` 重绑。同目录可写只读 `runtime.json` 仅供 CLI/排障诊断。
- **双模式连接与单向声明（零 RTT）**：
  - **Ephemeral Adapter**（Hook / `statusLine`）：零握手，`connect -> write -> close`；连接失败、超时或写错立即静默丢弃并以 `exit 0` 退出，绝不落盘或重试；**Monitor Core** 将其连接 `EOF` 视为正常结束。
  - **Persistent Adapter**（`pi` Extension、日志/SQLite Watcher、ACP 桥）：建连后立即单向发送 `adapter.hello`（含 `protocol_version`、`adapter_id`、`harness`、`connection_mode: "persistent"`、可选 `pid`），不等待回包；正常退出前尽力发送 `adapter.bye`。未发 `adapter.bye` 的意外 `EOF` 供 **Monitor Core** 作为即时通道断开信号（加速 `SIGKILL`/崩溃核验）。断连期间丢弃过时过程事件，按指数退避 + 随机抖动重连（`250ms` 起步，上限 `5s`–`10s`），重连成功后主动为全部活跃 **Agent Instance** 补发最新 **State Snapshot**。
- **NDJSON 帧约束、截断与接收端隔离**：
  - 单帧为不含未转义换行符的 UTF-8 JSON 对象，以 `\n`（`0x0A`）分隔（接收端宽容剥离可选 `\r`），硬上限 **64 KiB（65,536 bytes）**。可能超限时，**Adapter** 须在序列化前截断非关键文本字段（如摘要或 **Turn-End Classifier** 摘录）并标记 `truncated: true`。
  - **Monitor Core** 对 64 KiB 内畸形或 schema 非法单行执行单行隔离丢弃并记诊断计数，不中断常驻连接；对超过 64 KiB 的行丢弃至下一个 `\n`，若单行无换行超过 **1 MiB** 防 OOM 上限或持续违规则主动断开该异常连接。
- **严格非阻塞预算与写阻塞熔断**：
  - 同步 **Ephemeral Adapter**（如 `agy` 同步 Hook / `statusLine`）：端到端默认硬超时 **≤ 50ms**（其中 `connect` ≤ 20ms）；异步 **Ephemeral Adapter**（如 `claude`/`codex` `async: true` Hook）：默认硬超时 **≤ 200ms**；超时或异常一律静默 `exit 0`。
  - **Persistent Adapter**：写路径强制非阻塞 I/O；内存发送队列有界（推荐默认 **256 条消息** 或 **1 MiB**），队列满时优先丢弃旧的普通过程事件、覆盖保留各活跃实例最新 **State Snapshot** 并累计 `dropped_count`，畅通后发一次 **State Snapshot** 校准；若连接持续不可写/背压满载超过 **2s**，主动断开 socket 并切入指数退避重连，避免 **Monitor Core** 假死反噬 **Harness**。
