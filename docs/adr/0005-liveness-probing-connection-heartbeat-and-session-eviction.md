# 采用两层探活分工、连接级心跳、宽限防闪断与 Session 级归约淘汰定义失联兜底契约

为在不托管进程、单向只读观测前提下，同时覆盖纯 **Ephemeral Adapter**（如仅配置 Hook）与 **Persistent Adapter**（如 `pi` Extension、Daemon/FS Watcher）的 `SIGKILL`、终端强关、通道闪断及崩溃后置落盘，并杜绝将合法超长静默（全量测试、人工审批、交互 TUI 过夜待命）误判为 `stale`，我们决定由 **Monitor Core** 承担 **Liveness Lease** 计时、断连裁决与可选的通用本机 OS **Process Fingerprint** 校验，由各端 **Adapter** 承担 **Harness** 专属探活；心跳统一收口为连接级 **Adapter Heartbeat**，意外 `EOF` 执行“死亡短路 + 短宽限防闪断”，并采用 `stale` 自愈清空旧阻塞、迟到权威证据原地收敛及 **Session** 原子归档淘汰策略。

## Considered Options

- **Monitor Core 彻底不做 OS 进程探活，完全依赖常驻 Watcher Adapter**：放弃。仅启用轻量 Hook（**Ephemeral Adapter**）的用户在遭遇 `SIGKILL` 或直接关闭终端时不会触发任何退出 Hook，若 **Monitor Core** 不支持基于自报 **Process Fingerprint** 的通用本机进程核验，则无法及时识别 `stale (process_lost)`。
- **在 Monitor Core 内置四端专属探活逻辑（如 `flock`、`crashes.json`、`agy conversations list`）**：放弃。直接破坏 **Monitor Core** 与具体 **Harness** 解耦的核心架构边界。
- **凭“长时间无业务事件”将常规 `working` 或 `working (waiting_background)` 自动降级为 `stale` 或 `idle`**：放弃。长耗时编译、超过 1 小时的全量测试后台命令、数小时人工审批与过夜 TUI 待命均为高频合法场景，时间阈值武断改态会持续制造误报；只要观测通道或独占进程存活，应只向上游透传时长与后台任务元数据。
- **同时保留实例级 `instance.heartbeat` 与连接级 `adapter.heartbeat`**：放弃。多实例常驻连接（如 `codex` Daemon Watcher 观测 20 个会话）下实例级心跳会造成 `N×` 帧放大，且不能比 Adapter 主动上报 `instance.ended`/`state.snapshot` 更快发现单实例消失；统一收口为连接级 **Adapter Heartbeat**，与 [ADR-0004](./0004-uds-ndjson-local-transport-and-discovery-binding.md) 的 `adapter.hello`/`adapter.bye` 对称简洁。
- **Persistent Adapter 意外 `EOF` 时 0ms 立即将名下全部实例标为 `stale`**：放弃。背压熔断（2s 写满断开后 `250ms` 自动重连）或独立 Watcher 重启期间真实 Agent 进程仍存活，0ms 立刻标 `stale` 会造成监控面板批量闪烁与误告警。
- **单实例级别的提前裁剪淘汰（在活跃 Session 内删掉已结束的历史子节点）**：放弃。会破坏活跃 **Session** 的完整拓扑上下文；统一以整棵 **Session** 全员不再活跃为归档门槛更干净且无拓扑残缺。

## Consequences

- **两层探活职责与 Process Fingerprint 单向语义**：
  - **Monitor Core** 保持 **Harness** 无关，绝不盲扫全机进程表猜测关联；各 **Adapter** 在 `instance.started` / `state.snapshot` / **Semantic Event** 中自报可选 **Process Fingerprint**（`{ pid, started_at, shared?: boolean }`，默认 `shared: false`）绑定至具体 `instance_id`。
  - **Monitor Core** 对无常驻心跳保护的活体实例按推荐 **`10s`–`15s`** 周期（及意外 `EOF` 时即时按需）执行非破坏性进程核验与启动时间比对（防 PID 复用），遵循单向语义：**进程已死 ⇒ 绑定该指纹的全部 `alive` 实例立即转为 `stale (process_lost)`**；**进程仍活 ⇒ 仅 `shared: false`（独占进程）可作为单实例保活依据**，`shared: true`（如 `claude` In-process Teammate、`pi` 同进程 SDK 子代理、`codex` 共享 Daemon）仅证明宿主未崩，不单独豁免无心跳共享子实例的兜底收敛。
  - 所有 **Harness** 专属探活（`codex` `flock`、`pi` `crashes.json`、`claude agents --json` 与后台任务进程/输出探测、`agy conversations list`）均由各端 **Adapter** 执行并翻译为标准事件或 **State Snapshot**。
- **观测失联与业务静默严格解耦**：
  - 只要观测通道活跃（**Liveness Lease** 有效）或独占 **Process Fingerprint** 证实存活，**任何常规态（含 `working (running)`、`working (waiting_background)`、`waiting_input`、`idle`、`finished (turn_completed)`）绝不因业务静默衰减为 `stale`**。
  - `stale` 仅由观测失联触发：① 意外 `EOF`（过宽限期）→ `stale (adapter_disconnected)`；② **Adapter Heartbeat** 租约超时 → `stale (heartbeat_timeout)`；③ OS 进程核验失败或 Adapter 报告无崩溃证据的锁释放/失联 → `stale (process_lost)`；④ 仅对**既无常驻心跳又未上报有效独占进程指纹**的无保护纯盲区 `working` 实例保留可配置兜底安全网（推荐默认 **`30 分钟`** 衰减为 `stale (heartbeat_timeout)`）。
  - 对于 `working (waiting_background)`，协议提供轻量可选字段 `background_task_count?: integer` 与 `background_tasks?: [{ id, label?, started_at? }]` 随事件/快照透传给下游 UI 展示数量与各自已运行时间，由有能力拿到任务句柄的端（如 `claude`）在 **Adapter** 侧主动探活纠偏，不设默认硬超时降级。
- **连接级心跳、意外 `EOF` 与 `adapter.bye` 裁决**：
  - 取消早先草案中的 `instance.heartbeat`，统一由 **Persistent Adapter** 按连接发送 **`adapter.heartbeat`**（推荐默认间隔 **`10s`**、**Liveness Lease** 超时 **`30s`**）。
  - 收到未发 `adapter.bye` 的意外 `EOF` 时，若实例绑定了 **Process Fingerprint** 且立即核验已死亡，**`0ms` 短路直入 `stale (process_lost)`**；否则进入可配置重连宽限期（推荐默认 **`5s`**），宽限内重连补发 **State Snapshot** 或收到其他活源事件则零闪烁衔接，超时未恢复再转 `stale (adapter_disconnected)`。
  - 收到优雅 `adapter.bye` 后，对其名下仍 `alive` 的实例按多源 **OR 逻辑**无缝交由剩余活源或独占 **Process Fingerprint** 继续保活；若已无任何剩余保活途径，则经同一重连宽限期后落入 `stale (adapter_disconnected)`。
- **多源 OR 保活与迟到权威证据原地收敛**：
  - 同一 **Agent Instance** 存在多个观测源时按 **OR 逻辑**保活，仅在全部已登记活源失联（或强探活证实进程死亡）时进入 `stale`。
  - 处于 `stale` 的实例若随后收到确凿崩溃记录（如 `pi` `crashes.json` 命中）或正常退出证据，允许**直接原地收敛为 `ended` 态**（`error (runtime_error)` 或 `finished (exited|cancelled)`）；仅有锁释放/`inProgress` 截断而无崩溃错误载荷的异常消失仍保持 `stale (process_lost)`。
- **自愈重置与 Session 原子归档淘汰**：
  - 实例从 `stale` 收到有效 **Semantic Event** 或活体 **State Snapshot** 原地复活时，默认**清空失联前遗留的旧 Pending Blocker 集合**（若复活快照/事件显式声明当前阻塞则重建），防止失联期间已解除的旧审批永久锁死实例。
  - 归档/淘汰以 **Session** 为最小原子单位，**仅在整棵 Session 所有成员均不再活跃（全员 `ended` 或 `stale`，无任何活态节点）时才启动倒计时**（长耗时前台/后台任务运行期间永不计时）：推荐默认保留窗口为**全员 `ended` 保留 `15 分钟`**、**含 `stale` 且无活节点保留 `30 分钟`**（均可配置）；保留期内任意成员状态变化或复活即清零计时器，归档移出活跃视图后若因 `--resume` 或新事件再度活跃则正常重新拉起。
