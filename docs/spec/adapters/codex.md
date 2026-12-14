# OpenAI Codex CLI（`codex`）信号映射

共享 `app-server` 提供线程状态，[Hooks](https://developers.openai.com/codex/hooks/) 补充实时事件，磁盘记录和写锁用于中途接入与探活。按每个线程实际可见的信号选择来源。下文覆盖 [v1.0 的 25 类消息](../02-wire-protocol-and-metadata.md)，依据 [Codex CLI 0.172.0 调研](https://github.com/TsichiChang/agent-monitor/blob/ce29da372aa3e8c3843741d4e9e8be9d5b8b66a9/docs/research/codex-cli-signals.md)和 0.177.3 的协议类型与源码。

## 识别同一实例和直接父节点

- 固定 `harness: "codex"`。各来源统一使用 `instance_id: "codex:<thread_id>"`，取完整的 `Thread.id`、通知的 `threadId`、数据库的 `threads.id` 或 Rollout 的 `SessionMeta.id`。恢复同一线程沿用 ID。交互式分叉独立建 Session，`forkedFromId` 仅用于可选的 `topology.forked_from`。
- Hook 优先取明确的 `thread_id` 或子代理 `agent_id`，确认根线程时用 `session_id`。[子代理与根共享会话 ID](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/core/src/hook_runtime.rs#L1195-L1226)。已知子代理和根的 ID、尚未查到直接父节点时，可填 `topology.session_hint`，省略直接父边，声明 `subagent_topology`。实例身份也不明确时跳过该信号。
- 以 `parentThreadId`、`source.subagent.thread_spawn.parent_thread_id`、成功的 `spawnAgent` 调用双方或 `state_5.sqlite` 的 `thread_spawn_edges` 确认直接父节点。子实例的 `topology.parent_instance_id` 采用同一 ID 格式。普通消息、等待调用和共用 PID 都不足以证明派生关系。延迟关联按[拓扑规则](../03-multi-agent-topology-and-aggregation.md)处理。
- 在 `multi_agent_v2` 下，调用方[成功创建子代理](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/core/src/tools/handlers/multi_agents_v2/spawn.rs#L130-L181)后发出 `subAgentActivity(kind=started)`。用外层 `threadId` 和 `agentThreadId` 关联直接父子线程。[同一活动的两个事件阶段](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/core/src/tools/handlers/multi_agents_v2.rs#L41-L49)共享一次关联。`interacted`、`completed`、`interrupted` 仅记录活动，子线程按自身信号收束。
- `thread_spawn` 和有独立线程的业务子代理用 `participant`。按原生来源过滤内部 `guardian`、`review`、`compact`、`memory_consolidation`，保留用户创建的同名业务角色。能归属到父线程的前台压缩用父实例的压缩事件表达。

## 选择只读观测来源

下表的 `adapter_id` 为示例。独立进程或观测范围使用各自稳定的 ID，重连沿用。按帧的实际来源填写 `source_kind`。

| 来源 | `adapter_id` | `source_kind` | 可用信息 |
| --- | --- | --- | --- |
| 宿主镜像或已运行的共享 Daemon | `codex-daemon` | `daemon` | 优先消费已有宿主转发的 `app-server` JSON-RPC 消息副本（含逐条请求、回合和工具事件）；仅在开放共享端点且不干扰审批时通过 `$CODEX_HOME/app-server-control/app-server-control.sock` 读取线程状态。 |
| 受信任的命令 Hook | `codex-hook` | `hook` | 可覆盖启用 Hook 的 `--no-daemon`、本地 `exec` 和 Desktop。用 `async: true` 短连接转发，失败时静默退出，保留宿主的原有决定。 |
| Rollout 增量监听 | `codex-rollout` | `file_watcher` | 用新增记录核对回合起止、中断和失败，历史记录仅用于快照。 |
| SQLite 与写锁扫描 | `codex-scan` | `poller` | 只读核验当前写入者、直接父边和最近回合。 |

**保持原客户端对请求的处理权。** 优先使用已有客户端可转发的观测信号。[线程状态变化会广播](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/app-server/src/thread_status.rs#L223-L249)，[逐条请求、解除和回合通知取决于订阅](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/app-server/src/outgoing_message.rs#L228-L308)。独立连接仅查询已运行的服务，禁止为观测调用 `thread/resume`、启动回合或回复服务端请求。

独立连接声明 `requiredHumanApproval: false` [仅排除 `humanCommand`](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/app-server/src/outgoing_message.rs#L1204-L1207)。收到其他请求时保持静默，关闭 JSON-RPC 自动错误回复，避免[提前结束等待中的请求](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/app-server/src/outgoing_message.rs#L745-L765)。[新线程可能自动附加监听](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/app-server/src/lib.rs#L1297-L1324)，影响空闲卸载。接入会干扰审批或线程回收时，退回 Hook 和磁盘观测。

同一回合的起止按线程、`turn_id` 和事件阶段关联。Monitor Core 按 [`(adapter_id, event_id)` 去重](../01-state-model-and-reducer.md)，不同来源重复发送 `turn.ended` 可能触发两次完成判定。对同一线程优先由能看到 `turn/completed` 的来源报告收束，缺失时由 Hook 补报，磁盘扫描用快照校准。

## 翻译实时信号

| 消息 | 触发条件与载荷 |
| --- | --- |
| `instance.started` | `thread/started`、根 `SessionStart`、`SubagentStart` 确认实例启动或恢复。压缩后的 `SessionStart(source=compact)` 沿用当前实例。 |
| `instance.ended` | 根 `SessionEnd`、确认子代理正常关闭或运行实例正常卸载时用 `exited`。明确主动取消用 `cancelled`，确凿崩溃用 `crashed`。 |
| `turn.started` | `turn/started`，或 `UserPromptSubmit`、子代理首次执行、邮箱唤醒确认新回合。已在执行的同一回合保持原 `turn_id`。 |
| `turn.activity` | 普通 `item/started`、`item/completed`、`PreToolUse`、`PostToolUse` 和模型采样进展，可带 `tool_name`。`PreModelRequest`、`PostModelRequest` 按[单次尝试](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/hooks/src/events/model_request.rs#L120-L142)解释。单次采样的 `failed` 或 `cancelled` 需结合回合结果判断失败或中断。 |
| `turn.ended` | `turn/completed` 的 `turn.status=completed`。Hook 路径用已收束的 `Stop` 或 `SubagentStop`，其他 Hook 要求续跑时保留当前回合。旧版 `notify(agent-turn-complete)` 只补正常完成。子代理完成本轮后仍可被唤醒。 |
| `turn.interrupted` | 根 `Interrupt`，或 `turn/completed(interrupted)`、`TurnAborted` 确认主动中断。子代理缺少 `Interrupt`。只有历史中断状态、来源不明时用 `idle (unknown)` 活体快照。 |
| `retry.started` | `error(willRetry=true)` 表示正在重试，可带 `error_code`。单次采样失败、额度更新或长时间静默均不足以判定重试。 |
| `retry.ended` | 同一回合确认恢复执行。重试耗尽直接报告失败。 |
| `compact.started` | 前台 `contextCompaction` 条目开始或 `PreCompact`。后台维护采样单独过滤。 |
| `compact.ended` | 对应条目完成、`thread/compacted` 或 `PostCompact`。 |
| `subagent_wait.started` | 父实例开始同步阻塞的 `collabAgentToolCall(tool=wait)`，可填 `child_instance_ids`。派生或投递消息本身按工具活动处理。 |
| `subagent_wait.ended` | 对应等待调用返回或超时，父实例恢复执行。子实例按各自信号更新。 |
| `idle.entered` | 父回合收束后确认仅等待异步子代理回调，用 `waiting_subagent`。明确休眠等待队友时用 `waiting_peer`。仅知子代理还在运行时按父回合实际结果收束。 |
| `background_wait.started` | 仅在确认等待有限、可追踪的非 Agent 后台任务时发送，全量上报 `background_task_count` 和可用的 `background_tasks`。普通后台 shell、常驻服务、定时任务和工具返回的进程句柄均不足以证明正在等待。 |
| `background_wait.ended` | 任务结束后上报剩余集合，最后一项结束填 `0` 和 `[]`。缺少等待证据时省略这对事件，声明 `background_tasks` 盲区。 |
| `hitl.requested` | 确认具体人工阻塞时按下节上报 `kind` 和 `blocker_id`。 |
| `hitl.resolved` | `serverRequest/resolved` 的 `threadId`、`requestId` 匹配已登记请求时，解除对应 `blocker_id`。仅知请求已处理时用 `resolution: "unknown"`。 |
| `error.occurred` | `turn/completed(failed)`、带失败的 `TurnComplete` 或明确影响执行的 `error(willRetry=false)`。确认额度耗尽用 `quota_exhausted`，API 失败用 `api_error`，运行时故障用 `runtime_error`，其余用 `unknown`。可继续交互时 `fatal: false`，确认实例因失败终止时才用 `true`。 |
| `topology.linked` | 迟到的直接父边填 `parent_instance_id` 与 `link_confidence: "explicit"`。 |

确认转入异步协作等待或有限后台任务等待时，发送对应等待事件，跳过本次 `turn.ended`。明确失败优先上报。可从最终回复或 `last_assistant_message` 提取 `last_assistant_excerpt` 供 Monitor Core 判定，按[元数据预算](../02-wire-protocol-and-metadata.md)脱敏，保留末尾最多 4096 个 UTF-8 字节，截断时置 `truncated: true`。排除 `preview`、提问及回答正文、工具参数和输出、流式增量与用量数据。

## 判断何时需要人介入

**只有 Hook 时，等确认需要人工审批再提示。** Codex [先触发 `PermissionRequest`](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/core/src/tools/approvals.rs#L602-L630)，后续可能由其他 Hook 或 Guardian 自动处理。单独收到它时保留原状态，省略 `hitl.requested`。纯 Hook 在 `instance.started` 的 `payload.blind_spots` 声明 `approval_state`。这条路径可能漏报真实审批。

**看到具体请求时，按请求所属线程登记。**

- 命令、文件和权限的 `item/commandExecution/requestApproval`、`item/fileChange/requestApproval`、`item/permissions/requestApproval` 确认等待人工处理时用 `permission_approval`。`mcpServer/elicitation/request` 按实际用途区分工具审批、表单提问 `user_question` 和登录或信任确认 `auth_or_trust`。
- `item/tool/requestUserInput` 的 `isBlocking: true` 用 `user_question`，`false` 只表示可选提问。用 Daemon 启动标识、线程 ID 和 JSON-RPC 请求 `id` 关联同一笔阻塞，区分数字和字符串 ID。确认阻塞且缺少原生 ID 时合成稳定的 `blocker_id`。并行工具活动保留具名阻塞，解除其中一项后仍有其他阻塞就继续等待。
- 父线程看到 `agentsStates[childId].status = "running"` 时，子代理仍可能在等审批。将审批记到实际发起请求的子实例，由 Monitor Core 将它的 `waiting_input` 提升为整个 Session 的状态。

**中途接入只有标记时，用快照表示当前判断。** [`activeFlags` 按类别合并并发请求](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/app-server/src/thread_status.rs#L441-L462)，同一标记可能对应多笔请求。

| 可见证据 | `state.snapshot` 的处理 |
| --- | --- |
| 仅有 `waitingOnUserInput`，阻塞性未知 | 先提示 `waiting_input (user_question)`，填 `confidence: "inferred"`、`blind_spots: ["user_question"]`。该标记[也覆盖可选提问](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/app-server/src/bespoke_event_handling.rs#L821-L857)。 |
| 看到了对应的 `isBlocking: false` | 撤回该提问产生的推断。确认剩余请求均可选、回合仍在执行时，发 `working` 快照，填 `confidence: "authoritative"`、`pending_blockers: []`。同一条可选提问的标记再次出现时保持此判断。 |
| `waitingOnApproval` | 上报 `waiting_input`。确认权限审批时用 `permission_approval`，仅知类别且无法区分 MCP 表单等用途时用 `unknown`。两个标记共存时保留明确阻塞，逐项明细优先。 |
| 明细缺失或仅见部分请求 | 省略 `pending_blockers`，保留既有具名阻塞。完整掌握当前集合时才全量填写，确认全部解除才填 `[]`。一条非阻塞提问或一次工具完成仅能说明该项的情况。 |

## 从当前状态接入

**路径 A · 共享 Daemon 可见。** 分页读取 `thread/loaded/list`，对驻留线程用 [`thread/read(includeTurns=false)`](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/app-server/src/request_processors/thread_processor.rs#L3301-L3371) 获取 `Thread.status` 和拓扑。需要区分最近一轮的结果时，可用 `thread/turns/list` 查询 `limit: 1, sortDirection: "desc", itemsView: "notLoaded"`，核对回合 ID。实时变化用 `thread/status/changed` 校准。

| `ThreadStatus` | 映射 |
| --- | --- |
| `active` | 有等待标记时按上节处理。无等待标记时用 `working`，缺少细节时省略 `reason`，保留已有的重试或压缩原因。确认当前线程的所有阻塞均已解除时填 `pending_blockers: []`。 |
| `idle` | 仅知空闲时用 `idle`。同回合已有完成、等待回复或失败结论时保留该结论。核实最近回合结果后按下表细分。 |
| `systemError` | 用 `error`，仍可交互时保持 `lifecycle: "alive"`。有具体失败信息时细分原因。 |
| `notLoaded` | 表示当前未驻留。结合其他来源核对存活情况。[`thread/closed` 也可能由空闲卸载触发](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/app-server/src/request_processors/thread_lifecycle.rs#L926-L983)。确认正常卸载后按本次实例结束处理，保留拓扑，唤醒时复用原 ID。 |

**路径 B · 共享 Daemon 看不到该线程。** 先确认写入者仍持有 `thread-writer-locks/<thread_id>.lock` 的[系统独占写锁](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/rollout/src/writer_lock.rs#L46-L99)，再只读查 `state_5.sqlite` 中的 `threads` 与 `thread_spawn_edges`。跳过 `.coordination.lock`，探测过程避免抢锁。文件存在、打开的文件描述符或 `status=open` 的父边都不足以单独证明实例存活。

分页历史可读 `thread_history_1.sqlite` 中最近的 `thread_turns`。投影滞后或使用旧版历史时，按当前 Rollout 的 `TurnStarted`、`TurnComplete` 和 `TurnAborted` 核对。只加载活跃会话、活跃子节点和本轮尚待处理的已终止失败子节点。[Rollout 省略瞬态请求和重试](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/rollout/src/policy.rs#L177-L221)，缺少工具返回值也可能只是落盘延迟。

| 活体最近回合 | 快照状态 |
| --- | --- |
| `inProgress` | `working`。磁盘推断用 `confidence: "inferred"`，省略 `pending_blockers`。 |
| `completed` | `finished (turn_completed)`，保持 `alive`。 |
| `interrupted` | `idle`，确认用户主动中断才用 `user_interrupted`。 |
| `failed` | `error`，按已知错误细分原因。 |
| 已确认新建空线程 | `idle (initialized)`。回合记录暂时不可读时保留已有判断，声明 `turn_boundary`。 |

直接确认的快照用 `confidence: "authoritative"`，推断用 `"inferred"`。按下表在 `blind_spots` 声明实际缺口，常驻来源可在 `adapter.hello` 的 `default_blind_spots` 声明持续缺口。

| 观测条件 | 缺少的信号与处理 |
| --- | --- |
| 只有 Daemon 状态 | 缺少回合结果时加 `turn_boundary`，缺少重试通知时加 `transient_retry`。等待标记按上节细分。 |
| 只有 Hook | 审批结果、`RequestUserInput` 和 MCP `ElicitationRequest` 存在盲区，声明 `approval_state`、`user_question`。缺少子代理中断或回合失败信号时加 `turn_boundary`，缺少重试信号时加 `transient_retry`。 |
| 只有磁盘和写锁 | 进行中的回合声明 `approval_state`、`user_question`、`transient_retry`。磁盘快照省略 `pending_blockers`，保留实时源已确认的阻塞。 |
| 任一来源 | 缺少派生关系、后台任务或可靠探活时分别加 `subagent_topology`、`background_tasks`、`process_liveness`。 |
| `codex exec --ephemeral` | 完全无插桩且无活体信号时跳过建档和聚合，有可靠 Hook 时只映射实际观测到的事件。 |

## 上报快照和处理失联

| 消息 | 触发条件与载荷 |
| --- | --- |
| `adapter.hello` | 常驻连接首帧，`connection_mode: "persistent"`。同进程重连沿用 `adapter_epoch`，重启换新值，代内 `seq` 单调递增。 |
| `adapter.sync_start` | 声明 `sync_id`、`reason` 和 `scope`。首次扫描用 `bootstrap`，局部核对用 `resync` 和 `partial`，重连按[传输规范](../05-local-transport-uds-ndjson.md)用 `reconnect` 和 `full` 回放该源全部活跃实例。 |
| `state.snapshot` | 每个实例填 `primary_state` 和 `lifecycle`，批内可带 `sync_id`。`occurred_at` 取原生状态更新时间，缺失时取扫描开始时刻。过期快照只补缺失的元数据和拓扑。冷启动跳过完成度判定。 |
| `adapter.sync_end` | 原样带回三个批次字段。仅完整的 `full` 批次对同一 `adapter_id` 做缺失对账。扫描中断或分页失败时保留已发快照，跳过全量结束帧。 |
| `adapter.heartbeat` | 常驻连接默认每 10 秒一次，租约默认 30 秒。失去某个线程的观测能力时及时核对该源覆盖范围，避免为消失的线程持续续租。 |
| `adapter.bye` | 常驻 Adapter 正常退出前尽力发送。连接结束与被观测实例退出分别处理。 |

`process` 填核实过的宿主 PID 和操作系统启动时间 `started_at`，共享 Daemon 与同进程多实例填 `shared: true`，只有独占进程才填 `false`。共享宿主存活仅证明宿主仍在运行。宿主确认死亡时，绑定的 `alive` 实例立即进入 `stale (process_lost)`。

写锁释放时核对 Daemon 和其他活源。仅剩失联证据时，可通过完整的全量 **Sync Batch** 缺失对账（从本批快照中省略已消失的写入者）或直接发 `state.snapshot` 收口为 `stale (process_lost)`、`lifecycle: "alive"`，允许后续退出或崩溃证据修正。上游 Daemon 断开时先检查路径 B。Adapter 到 Monitor Core 的连接意外断开时按[探活与中途接入规范](../04-liveness-bootstrap-and-cutover.md)处理，默认重连宽限 5 秒。保活有效期间，即使长时间没有业务事件也保持原状态。

## 开发时回放验证

下列为合成实例帧，省略连接消息。先验证纯 Hook 路径。在 `h2` 后单独触发 `PermissionRequest`，预期无新增阻塞帧，实例保持 `working`。随后接入 Daemon，只见 `waitingOnUserInput` 时，`d1` 提示推断的等待。确认唯一提问为 `isBlocking: false` 且回合还在推进时，`d2` 恢复 `working`。

```ndjson
{"protocol_version":"1.0","type":"instance.started","event_id":"h1","occurred_at":"2026-12-12T01:00:00.000Z","adapter_id":"codex-hook","harness":"codex","source_kind":"hook","instance_id":"codex:root","payload":{"blind_spots":["approval_state","user_question","transient_retry","background_tasks","process_liveness"]}}
{"protocol_version":"1.0","type":"turn.started","event_id":"h2","occurred_at":"2026-12-12T01:00:01.000Z","adapter_id":"codex-hook","harness":"codex","source_kind":"hook","instance_id":"codex:root","payload":{"turn_id":"t1"}}
{"protocol_version":"1.0","type":"state.snapshot","event_id":"d1","occurred_at":"2026-12-12T01:00:02.000Z","adapter_id":"codex-daemon","harness":"codex","source_kind":"daemon","seq":3,"instance_id":"codex:root","payload":{"primary_state":"waiting_input","reason":"user_question","lifecycle":"alive","confidence":"inferred","blind_spots":["user_question"]}}
{"protocol_version":"1.0","type":"state.snapshot","event_id":"d2","occurred_at":"2026-12-12T01:00:03.000Z","adapter_id":"codex-daemon","harness":"codex","source_kind":"daemon","seq":5,"instance_id":"codex:root","payload":{"primary_state":"working","lifecycle":"alive","confidence":"authoritative","pending_blockers":[]}}
```

接着让子代理同时等待两笔人工审批。`d6` 解除第一笔，`d7` 并行读取文件，整个 Session 仍显示 `waiting_input`。直到 `d8` 解除最后一笔，才恢复 `working`。

```ndjson
{"protocol_version":"1.0","type":"state.snapshot","event_id":"d3","occurred_at":"2026-12-12T01:00:04.000Z","adapter_id":"codex-daemon","harness":"codex","source_kind":"daemon","seq":6,"instance_id":"codex:child","payload":{"primary_state":"working","lifecycle":"alive","topology":{"parent_instance_id":"codex:root","link_confidence":"explicit"}}}
{"protocol_version":"1.0","type":"hitl.requested","event_id":"d4","occurred_at":"2026-12-12T01:00:05.000Z","adapter_id":"codex-daemon","harness":"codex","source_kind":"daemon","seq":7,"instance_id":"codex:child","payload":{"kind":"permission_approval","blocker_id":"p1"}}
{"protocol_version":"1.0","type":"hitl.requested","event_id":"d5","occurred_at":"2026-12-12T01:00:06.000Z","adapter_id":"codex-daemon","harness":"codex","source_kind":"daemon","seq":8,"instance_id":"codex:child","payload":{"kind":"permission_approval","blocker_id":"p2"}}
{"protocol_version":"1.0","type":"hitl.resolved","event_id":"d6","occurred_at":"2026-12-12T01:00:07.000Z","adapter_id":"codex-daemon","harness":"codex","source_kind":"daemon","seq":9,"instance_id":"codex:child","payload":{"blocker_id":"p1","resolution":"unknown"}}
{"protocol_version":"1.0","type":"turn.activity","event_id":"d7","occurred_at":"2026-12-12T01:00:08.000Z","adapter_id":"codex-daemon","harness":"codex","source_kind":"daemon","seq":10,"instance_id":"codex:child","payload":{"tool_name":"Read"}}
{"protocol_version":"1.0","type":"hitl.resolved","event_id":"d8","occurred_at":"2026-12-12T01:00:09.000Z","adapter_id":"codex-daemon","harness":"codex","source_kind":"daemon","seq":11,"instance_id":"codex:child","payload":{"blocker_id":"p2","resolution":"unknown"}}
```

开发时再用真实客户端核对审批路由、空闲线程回收、Hook 迟到和重连时的事件重复。监听方式、轮询周期与各版本的存储路径按实测确定。
