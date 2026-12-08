# 采用被动推入引导、同步批次对账与状态/元数据分离合并定义中途接入契约

为在不托管进程、单向传输（[ADR-0004](./0004-uds-ndjson-local-transport-and-discovery-binding.md)）且 **Monitor Core** 保持严格 **Harness** 无关（[ADR-0005](./0005-liveness-probing-connection-heartbeat-and-session-eviction.md)）的前提下，可靠解决 `claude`、`codex`、`agy`、`pi` 四端在 **Monitor Core** 冷启动/重启或 **Persistent Adapter** 断连重连时的状态重建、实时流交错竞争、断连缺失实例幽灵残留及部分可见性盲区问题，我们决定由外部 **Adapter** 通过同一 **Ingest Endpoint** 被动推入冷启动快照，引入连接级 **Sync Batch** 对账原语与进程代际 `adapter_epoch`，执行“时间锚点约束 + 状态拒退但元数据单调补齐 + 阻塞可见性区分 + 冷启动禁触分类器”的 Cutover 规则，采用活体优先的历史裁剪与无插桩盲区隔离边界，并以正交的 `confidence` / **Observability Blind Spot** 诚实表达离线观测完整度。

## Considered Options

- **协议要求 Monitor Core 内置四端扫描器或插件式拉起扫描子进程**：放弃。将子进程生命周期管理、PATH/权限与超时强杀重新引入 **Monitor Core**，直接违背不托管进程与 Core/Harness 解耦的架构边界；具体部署启动器仍可在拉起 **Monitor Core** 后外部触发一次性扫描推入。
- **不在协议中定义同步批次边界，改由 `adapter.heartbeat` 周期携带全量 `active_instance_ids[]` 或完全不对账**：放弃。完全不对账会导致 **Persistent Adapter** 断连期间已退出的共享进程实例（`shared: true`）被连接级心跳永久误续租成幽灵卡片；在每 `10s` 心跳中重复携带全量活跃 ID 列表则会放大常驻流量，且无法为冷启动拓扑提供批次收敛信号。
- **迟到的冷启动快照直接按高水位整帧丢弃**：放弃。冷启动扫描通常耗时 `150ms–1s`，期间先到的实时 Hook 往往缺少 `parent_instance_id`、`group_id` 或 **Process Fingerprint**；整帧丢弃虽避免状态回冲，却会永久丢失冷启动扫描补齐的拓扑边与进程指纹。
- **在冷启动时回捞磁盘上全部历史已结束会话/子代理，或为最近 15 分钟已退出的顶层会话全盘扫盘复活**：放弃。四端磁盘往往累积数百历史会话，长会话亦可能包含数十个已结束一次性子代理；全量加载制造严重冷启动噪音与 I/O 开销，且易将用户刚关闭的终端重新“诈尸”回面板。
- **将 `pi --no-extensions` / `codex exec --ephemeral` / `claude --bare` 等无插桩盲区进程强行建模为 `idle (unknown)` 或 `stale (unknown)` 卡片**：放弃。外部无锁、无长持 FD、瞬态不落盘导致其永远无法正常迁移状态，强塞进六态状态机会制造永久假待命或假失联告警，稀释真实 `stale` 信号的可信度。
- **冷启动批次收到 `adapter.sync_end` 前整批冻结（含顶层 Session）延迟上屏**：放弃。慢速磁盘扫描会导致面板整体白屏等待，违背 [ADR-0003](./0003-multi-agent-session-topology-and-aggregation-contract.md) 已确认顶层会话 `0ms` 即时呈现的体验约束。
- **仅靠单一 `confidence` 标量或完全不标注离线磁盘快照的审批盲区**：放弃。离线冷启动（如 `codex` 路径 B 或无 `statusLine`/ACP 的 `agy`）会把挂起审批弹窗暂时看成 `working (tool_use)`，缺少具体盲区维度会误导用户长期忽视卡死的审批。

## Consequences

- **被动推入引导与无插桩硬边界**：
  - **Monitor Core** 保持纯被动接收且零 **Harness** 逻辑；冷启动快照统一经同一 **Ingest Endpoint** 由两类源推入：① 已在运行的 **Persistent Adapter** 按指数退避重连后主动回放内存/Daemon 快照；② 一次性冷启动扫描 **Adapter**（或首次启动的常驻 Watcher）扫描本机持久化真源后推入快照。
  - 六态状态机仅对具备可观测信号的 **Agent Instance** 负责；`pi --no-extensions`、`codex exec --ephemeral`、`claude --bare` 等完全无插桩盲区进程默认忽略、不进入状态机也不参与 **Session** 聚合（严禁按 `.jsonl` 末尾硬猜状态；若外围工具需要角落提示，仅可作为独立于状态机的可选诊断元数据）。
- **Sync Batch 对账与 `adapter_epoch` 代际契约**：
  - 新增连接级批次原语 **`adapter.sync_start`** 与 **`adapter.sync_end`**，声明 `sync_id`、`reason: "bootstrap" | "reconnect" | "resync"` 与 `scope: "full" | "partial"`。
  - 仅当完整收到 `scope: "full"` 的 `adapter.sync_end` 时执行缺失对账，且**严格限定作用域**：仅检查此前绑定在**同一 `adapter_id`**、且建档/上次由该源确认时间早于本次 `sync_start` 的 `alive` 实例（绝不跨 `adapter_id` 误杀其他来源实例，也不误杀批次期间新抵达的实时实例）；未收到 `adapter.sync_end` 即断连的残缺批次保留已到达快照但**不触发**缺失摘除。
  - 确认缺失的实例先从该 `adapter_id` 解绑；按 [ADR-0005](./0005-liveness-probing-connection-heartbeat-and-session-eviction.md) 多源 **OR 逻辑**若仍有其他活源或独占 **Process Fingerprint** 证实存活则继续保活，否则**直接收口为 `stale (process_lost)`**（不拖 `5s` 宽限；若 Adapter 缓存了确凿退出/崩溃记录则应直接补发 `instance.ended` 或终态快照）。
  - 在 `adapter.hello` 中增加进程代际标识 **`adapter_epoch`**（每次 **Persistent Adapter** 进程启动生成唯一值）：同一 `adapter_id` 携带新 `adapter_epoch` 重连时，**Monitor Core** 重置该 `adapter_id` 的同源 `seq` 水位，首帧快照改按 `occurred_at` 参与跨源高水位裁决，随后在新代际内恢复单调 `seq`，防止 Watcher 重启归零后吞掉新事件。
- **历史快照与实时流交错 Cutover 四项规则**：
  1. **原生时间锚点**：冷启动/轮询快照的 `occurred_at` 必须取原生数据源记录的状态最后更新时间（如 `statusUpdatedAt`、最新 transcript/turn 时间戳）；无法获取时取**本次扫描开始时刻**，严禁使用扫描完成/发送时刻。
  2. **状态与元数据分离合并**：若迟到的冷启动快照因时间早于高水位或源权威低于已到实时事件而被拒绝改写 `Primary State` / `State Reason` / **Pending Blocker**，**Monitor Core** 仍须从中执行**单调元数据与拓扑补齐**（补填缺失或更低置信度的 `parent_instance_id`、`group_id`、**Process Fingerprint**、`cwd`、`model` 等）。
  3. **Pending Blocker 可见性区分**：快照显式携带 `pending_blockers: [...]`（含空数组 `[]`）表示具备阻塞可见性、执行全量替换；**省略该字段**表示该快照源不可观测挂起阻塞，绝不清空已由高权威实时源建立的阻塞。
  4. **冷启动禁触分类器**：通过冷启动快照发现的存量 `idle` / `finished` 实例**绝不触发** **Turn-End Classifier**，仅凭 **Hard Signal** 直接落态（内存型 **Persistent Adapter** 重连快照本身已携带 `waiting_input (awaiting_reply)` 时直接采信）。
- **活体优先裁剪与拓扑缓冲联动**：
  - 纯磁盘冷启动扫描默认**仅加载当前存活（`alive`）的顶层 Session**，在其内部仅加载**存活（`alive`）子节点**及**当前活跃回合尚未被消化的 `ended (error)` 失败子节点**，跳过磁盘上已明确 `finished (exited | cancelled)` 或更早回合的已结束子代理（**Persistent Adapter** 重连时允许回放内存尚在归档窗口内的近期已结束实例）。
  - 批次内拓扑收敛直接复用 [ADR-0003](./0003-multi-agent-session-topology-and-aggregation-contract.md) 的 **`500ms` 合并缓冲**并叠加 **`adapter.sync_end` 提前冲刷**：已确认顶层 **Session** 保持 `0ms` 即时呈现，悬空子节点在父节点抵达或收到 `adapter.sync_end` 时立即冲刷收敛，慢扫描超 `500ms` 仍按原规则先外发再凭悬空父边索引原子重挂。
- **正交观测完整度与盲区收敛**：
  - 在 **State Snapshot** 及单实例读模型上引入可选字段 `confidence: "authoritative" | "inferred"`（默认 `"authoritative"`）与 `blind_spots?: string[]`（规范盲区枚举如 `approval_state`、`subagent_topology`、`transient_retry`、`turn_boundary`），不修改六态主枚举也不污染顶层 **Aggregated State** 主态。
  - 当实例收到后续实时 **Semantic Event** 或 `confidence: "authoritative"` 快照时，`confidence` 自动收敛为 `"authoritative"`；快照级临时盲区随高权威实时信号或离开模糊态（如进入 `finished` / `idle`）自动清除，若实例当前唯一活跃源本身持续存在某类观测盲区（如纯 Hook 模式 `agy`），允许该源在事件/快照中显式持续声明相关 `blind_spots`。
