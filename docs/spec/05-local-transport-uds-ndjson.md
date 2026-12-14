# 05 — 默认本机转发传输绑定（POSIX UDS + NDJSON）

本文档定义 v1.0 唯一必选默认本机转发传输绑定——POSIX `AF_UNIX` `SOCK_STREAM` + UTF-8 NDJSON 单向行流——涵盖 **Ingest Endpoint** 路径发现、OS 权限、单实例保护、**Ephemeral Adapter** 与 **Persistent Adapter** 连接语义、帧上限与非阻塞背压熔断。

规范决策依据：[ADR-0004](../adr/0004-uds-ndjson-local-transport-and-discovery-binding.md)。

---

## 1. 传输通道选型与跨平台边界

- **v1 唯一必选默认绑定（MUST）**：在 POSIX 平台（macOS / Linux）上，**Monitor Core** `MUST` 监听单个 `AF_UNIX` `SOCK_STREAM` 本机套接字，承载纯单向 UTF-8 NDJSON（Newline-Delimited JSON）字节流；同一 **Ingest Endpoint** 同时承接 **Ephemeral Adapter** 的短连接写入与 **Persistent Adapter** 的长连接持续推流。
- **纯单向零 RTT**：通道上 `MUST NOT` 存在应用层逐帧 ACK、双向 `hello <-> welcome` 握手或服务器主动向 **Adapter** 写回控制指令。
- **未来扩展保留**：Loopback HTTP 仅保留为未来可选扩展，非 v1 必选。若未来实现扩展至 Windows，约定以 Named Pipe（推荐路径 `\\.\pipe\agent-monitor-v1`）承载完全同构的单向 UTF-8 NDJSON 字节流语义（v1 不展开 Windows 专属 ACL 与发现细节）。

---

## 2. N-to-1 端点发现、权限与单实例保护

### 2.1 确定性零文件发现优先级

所有 **Adapter** `MUST` 仅向当前 OS 用户下的单一 **Ingest Endpoint** 上报，热路径禁止读写发现文件，按以下确定性优先级解析套接字路径：

1. 若环境变量 `AGENT_MONITOR_DISABLED=1`（或 `"true"`）：**Adapter** `MUST` 静默跳过所有上报逻辑并正常退出（`exit 0`）。
2. 若环境变量 `AGENT_MONITOR_SOCKET` 已设置且非空：使用其指定的绝对路径（用于显式覆盖与隔离测试）。
3. 否则若环境变量 `XDG_RUNTIME_DIR` 已设置且非空：使用 `$XDG_RUNTIME_DIR/agent-monitor/ingest.sock`。
4. 否则（macOS 及未设置 `XDG_RUNTIME_DIR` 的环境默认）：使用 `$HOME/.agent-monitor/ingest.sock`。
   - 规避 macOS 下 GUI 应用与终端/tmux 进程 `$TMPDIR` 不一致的问题，且路径长度安全低于 POSIX `sockaddr_un.sun_path`（macOS `104` 字节）限制。

### 2.2 OS 文件权限（同用户隔离）

- **Ingest Endpoint** 父目录（如 `~/.agent-monitor` 或 `$XDG_RUNTIME_DIR/agent-monitor`）`MUST` 强制设为 **`0700`**。
- Socket 文件 `ingest.sock` `MUST` 强制设为 **`0600`**（依赖 OS 内核 UID 隔离，v1 无需额外本机 Token 或鉴权头）。

### 2.3 单实例防抢占与死 Socket 清理

- **Monitor Core** 启动绑定 **Ingest Endpoint** 前，`MUST` 通过同目录排他锁文件（如 `ingest.lock` 配合 `flock(LOCK_EX | LOCK_NB)`）或非阻塞 `connect()` 探测现有 `ingest.sock`：
  - 若已有存活 **Monitor Core** 持有锁或接受连接：新实例 `MUST` 快速失败退出并打印清晰错误，`MUST NOT` 静默 `unlink` 抢占现有端点。
  - 仅当确认为上次异常崩溃遗留的死 socket（锁未持有或非阻塞 `connect()` 返回 `ECONNREFUSED`，并核对目标仍为同一 socket）时，允许 `unlink()` 后重新 `bind()` 与 `listen()`。
- **Monitor Core** `MAY` 在同目录写入只读诊断文件 `runtime.json`（含 `pid`、`started_at`、`protocol_version`、`socket_path`），仅供 CLI 状态查询与排障使用，**Adapter** 热路径 `MUST NOT` 依赖它。

---

## 3. 双模式连接生命周期

### 3.1 Ephemeral Adapter（短命即发即退）

适用于同步/异步 Hook 脚本与 `statusLine` 回调：

- **零握手**：`connect() -> write(frame + "\n") -> close()`（或一次写入极少量连续帧后立即关闭）。
- **无重试、无本地落盘**：连接失败（如 `ENOENT` / `ECONNREFUSED`）、超时或写错误时，`MUST` 静默丢弃帧并以 `exit 0` 退出，`MUST NOT` 写本地 spool 文件或重试拖慢宿主 **Harness**。
- **EOF 语义**：未发送 `adapter.hello` 的连接关闭被 **Monitor Core** 视为正常结束，不触发任何失联逻辑。

### 3.2 Persistent Adapter（常驻长连接）

适用于进程内扩展（如 `pi` Extension）、Daemon/SQLite/FS Watcher 与 ACP 桥接进程：

- **单向声明首帧**：建连后 `MUST` 立即单向发送一条 `adapter.hello`（`connection_mode: "persistent"`、每次进程启动唯一的 `adapter_epoch`），不等待回包。
- **周期保活**：空闲期间按推荐 **`10s`** 间隔发送连接级 `adapter.heartbeat`（详见文档 04）。
- **优雅退出**：进程正常退出前 `SHOULD` 尽力发送 `adapter.bye` 并刷新写缓冲后关闭连接。
- **意外断开与指数退避重连**：
  - 未发 `adapter.bye` 的连接 `EOF` 被 **Monitor Core** 视为意外断开，触发文档 04 的死亡短路 / `5s` 重连宽限逻辑。
  - 断连期间 **Persistent Adapter** `MUST` 丢弃过时的过程事件（无磁盘 spool），在内存中维护最新状态并以**指数退避 + 随机抖动**重连（推荐 **`250ms` 起步**，倍增至上限 **`5s`–`10s`**）。
  - 重连成功后 `MUST` 重新发送 `adapter.hello`（保持同进程 `adapter_epoch`；若进程重启则生成新 `adapter_epoch`），并以 `adapter.sync_start(reason: "reconnect", scope: "full")` → 全部活跃实例 `state.snapshot` → `adapter.sync_end` 完成对齐回放。

---

## 4. NDJSON 帧格式、大小上限与接收端隔离

1. **编码与行分隔**：
   - 每帧 `MUST` 为单个不含未转义换行符（`\n` / `\r`）的 UTF-8 JSON 对象，以单字节 `\n`（`0x0A`）结尾。
   - 接收端 `SHOULD` 宽容剥离行尾可选 `\r`（`0x0D`），并静默忽略纯空行。
2. **64 KiB 硬上限**：
   - 单帧（含末尾 `\n`）硬上限为 **64 KiB（65,536 bytes）**。
   - 发送前预计超限时，**Adapter** `MUST` 按文档 02 第 5.2 节预算裁剪文本字段并置顶层 `truncated: true`。
3. **接收端单行隔离与防 OOM 熔断**：
   - 对 `≤ 64 KiB` 的畸形 JSON、schema 校验失败帧或未知 `type` 帧，**Monitor Core** `MUST` 仅丢弃该单行并累加诊断计数，`MUST NOT` 断开常驻连接。
   - 对超过 `64 KiB` 的单行，**Monitor Core** `MUST` 丢弃至下一个 `\n` 并累加 `oversized_frame_dropped` 计数；若单行连续无 `\n` 超过 **1 MiB（1,048,576 bytes）**防 OOM 熔断上限，或同一连接持续发送非法大帧，**Monitor Core** `MUST` 主动关闭该异常连接。

---

## 5. 严格非阻塞预算与写阻塞熔断

任何观测通道故障或 **Monitor Core** 阻塞 `MUST NOT` 反噬拖慢或卡死被观测的 **Harness**：

| Adapter 形态 | 默认硬超时 / 队列预算 | 触发后的必选行为 |
| :--- | :--- | :--- |
| **同步 Ephemeral Adapter**（如 `agy` 同步 Hook / `statusLine`） | 端到端 **`≤ 50ms`**（其中 `connect` **`≤ 20ms`**） | 立即中止、静默丢弃并以 `exit 0` 退出 |
| **异步 Ephemeral Adapter**（如 `claude` / `codex` `async: true` Hook） | 端到端 **`≤ 200ms`** | 立即中止、静默丢弃并以 `exit 0` 退出 |
| **Persistent Adapter** | 强制**非阻塞 I/O**；有界内存发送队列（推荐默认 **`256 条消息` 或 `1 MiB`**）；持续不可写熔断阈值 **`2s`** | 队列满时优先丢弃旧的普通 **Semantic Event**、按 `instance_id` 覆盖保留最新 **State Snapshot** 并递增 `dropped_count`（随下次 `adapter.heartbeat` 上报），恢复畅通后补发一次 **State Snapshot** 校准；若 socket 持续不可写/背压满载超过 **`2s`**，`MUST` 主动断开连接切入指数退避重连 |
