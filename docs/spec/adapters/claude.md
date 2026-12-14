# Claude Code（`claude`）信号映射

先用 [Settings Hooks](https://code.claude.com/docs/en/hooks) 观测实时回合。中途接入时，用 [`claude agents --json --all`](https://code.claude.com/docs/en/agent-view#read-session-state-from-a-script) 补当前快照。以下映射覆盖[主规范](../README.md)的 25 类消息。各来源只发送有证据支持的消息，缺失能力用 `blind_spots` 声明。

## 识别同一实例

Hook 和快照必须对同一实例给出相同的 `instance_id`。以下拼接格式是开发起点，Monitor Core 将标识作为整体使用。

- 固定 `harness: "claude"`。Hook 的 `session_id` 与 CLI 的 `sessionId` 取同一个完整值。主会话、后台会话和有独立会话的分屏队友用 `claude:<session_id>`。后台短 `id` 只供查询，等完整 ID 出现再建档。交互式 `/fork` 单独建会话。
- 同进程子代理和队友用 `claude:<session_id>:<agent_id>`。已确认的父子关系填 `parent_instance_id`。可用 `PostToolUse(Agent)` 的 `tool_response.agentId` 关联调用方，或用子代理 `meta.json` 的 `toolUseId` 对应调用方的 `tool_use_id`。
- 扫描嵌套子代理时，`parentAgentId` 须指向本轮已恢复的活跃父代理，`toolUseId` 须匹配该父代理启动后的 `Agent` 调用。各层实例共用根会话 ID，`parent_instance_id` 指向直接调用方。根日志的 `pendingBackgroundAgentCount` 只与活跃的直接子节点数核对。
- Agent Teams 成员共享 `group_id`，建议使用 `claude:team:<lead_session_id>`，取队长的完整会话 ID。用 `teams/<team>/config.json` 核对成员关系。队长保持原会话，派生关系另凭创建证据填写。证据不足时省略关系，后续按[拓扑规则](../03-multi-agent-topology-and-aggregation.md)补齐。
- `process` 使用 Claude 宿主 PID 和操作系统记录的进程启动时间 `started_at`。可用 `sessions/<pid>.json` 的 `procStart` 交叉核对。独立进程的主会话和分屏队友用 `shared: false`，同进程子代理和队友用 `shared: true`。宿主存活仅能为独占实例续租。缺少可靠指纹时省略 `process`。

## 翻译实时信号

命令 Hook 用 `adapter_id: "claude-hook"`、`source_kind: "hook"`，通过[本机短连接](../05-local-transport-uds-ndjson.md)单向发送实例帧。转发失败时静默退出，保持 Claude 原有行为。下表中的原生字段用来判断事件，协议载荷放进 `payload`。

| 消息 | 触发条件与载荷 |
| --- | --- |
| `instance.started` | `SessionStart` 新建或恢复实例、`SubagentStart` 注册子代理。压缩后的 `SessionStart(source=compact)` 沿用当前实例和回合。 |
| `instance.ended` | `SessionEnd` 或一次性子代理正常 `SubagentStop` 发 `reason: "exited"`。明确取消用 `cancelled`，确凿崩溃用 `crashed`。进程失踪交给[探活规则](../04-liveness-bootstrap-and-cutover.md)。 |
| `turn.started` | `UserPromptSubmit`、子代理开始执行或队友被唤醒。后台回调触发的执行也算新回合，保留原实例 ID。 |
| `turn.activity` | 普通 `PreToolUse`、`PostToolUse`、可恢复的 `PostToolUseFailure` 等进展，可带 `tool_name`。 |
| `turn.ended` | 正常 `Stop` 且本轮已收束。可从 `last_assistant_message` 提取 `last_assistant_excerpt`，由 Monitor Core 负责判定是否等待回复。 |
| `turn.interrupted` | 主会话收到 [`Interrupt`](https://code.claude.com/docs/en/hooks#interrupt)（v2.1.335 起）且确认用户中断，如 `source=user, reason=stop`。终端 `via=terminal` 与 SDK `via=client` 都按本轮中断处理。只观察到 `busy → idle` 时按粗快照处理。 |
| `hitl.requested` | 交互式 `PermissionRequest`、待批准的 `ExitPlanMode` 或确认的沙盒审批用 `kind: "permission_approval"`。`PreToolUse(AskUserQuestion)`、MCP `Elicitation` 需要人回答时用 `user_question`。明确的登录或信任提示用 `auth_or_trust`。 |
| `hitl.resolved` | 从 `PostToolUse`、`PostToolUseFailure`、拒绝记录或 `ElicitationResult` 确认请求已处理，带回相同的 `blocker_id`。 |
| `compact.started` | `PreCompact`。 |
| `compact.ended` | `PostCompact`。 |
| `retry.started` | 可选读取当前会话日志中的 `system(api_error)`，确认正在退避重试时发送，可带 `attempt`、`backoff_ms`。 |
| `retry.ended` | 同次重试后确认恢复执行。重试耗尽直接报告失败。 |
| `subagent_wait.started` | 父实例确认同步等待前台 `Agent` 调用。 |
| `subagent_wait.ended` | 对应同步调用返回，父实例恢复执行。 |
| `idle.entered` | 父回合收束后仅等待异步子代理回调时，发 `reason: "waiting_subagent"`，由子实例驱动聚合。队友触发 `TeammateIdle` 时用 `waiting_peer`，保持 `alive`。 |
| `background_wait.started` | 确认当前实例正在等待有限、可追踪的非 Agent 后台任务。上报当前全部等待任务的 `background_task_count` 和可用的 `background_tasks`。 |
| `background_wait.ended` | 任务结束时上报所有剩余任务，最后一项结束填 `0` 和 `[]`。后续按实际信号恢复执行或收束。 |
| `error.occurred` | `StopFailure` 用 `kind: "api_error"`，确认配额耗尽用 `quota_exhausted`。交互实例仍可继续时 `fatal: false`。确认子代理失败并终止时向该子实例发 `fatal: true`，原因不明时用 `kind: "unknown"`。 |
| `topology.linked` | 异步发现归属时补 `parent_instance_id` 或 `group_id`，直接证据用 `link_confidence: "explicit"`。 |

**并发审批优先用原生 ID。** 请求可用 `tool_use_id` 或 `elicitation_id` 关联。[`PermissionRequest`](https://code.claude.com/docs/en/hooks#permissionrequest-input) 缺少调用 ID 时，在实例内为同一请求合成稳定的 `blocker_id`，具体算法留给实现。只解除能唯一匹配的请求。手动拒绝可能缺少对应 Hook，此时按[阻塞清理规则](../01-state-model-and-reducer.md)等待回合结束、中断或完整阻塞快照等信号。普通工具活动、整批工具返回和粗粒度 `busy` 都不足以清空全部审批。

**按实际等待关系处理后台任务。** [`Stop.background_tasks`](https://code.claude.com/docs/en/hooks#stop-input) 只说明任务存在。普通后台 shell、常驻服务和 `session_crons` 定时唤醒允许回合正常收束。确认等待异步子代理或有限任务时，按表中对应等待消息处理，跳过本次 `turn.ended`。有任务句柄时核验其存活，漏掉结束信号时用快照校准。失败立即上报。详细语义见[非人类等待分层](../01-state-model-and-reducer.md)。

**只转发必要字段。** 过滤可识别的提示建议、`/btw`、内置 `web-fetch` 等内部工作。帧中排除工具参数、回复正文流、命令及日志原文。可选摘录按[白名单和预算](../02-wire-protocol-and-metadata.md)尽力脱敏，保留末尾最多 4096 个 UTF-8 字节，截断时设顶层 `truncated: true`。

## 从当前状态接入

扫描或常驻观测使用独立的 `adapter_id`（如 `claude-watcher`），按实际来源选 `poller` 或 `file_watcher`。默认只加载活跃会话与活跃子实例，按[中途接入规则](../04-liveness-bootstrap-and-cutover.md)保留本轮需处理的失败子节点。`--all` 返回的已结束历史记录仅用于核对已知实例。

| 消息 | 触发条件与载荷 |
| --- | --- |
| `adapter.hello` | 常驻连接首帧，`connection_mode: "persistent"`。同一进程重连沿用 `adapter_epoch`，重启换新值。 |
| `adapter.sync_start` | 开始批次，声明 `sync_id`、`reason`、`scope`。冷启动用 `reason: "bootstrap"`，局部扫描用 `scope: "partial"`，常驻重连按[重连规则](../05-local-transport-uds-ndjson.md)用 `reconnect` 和 `full` 全量回放。 |
| `state.snapshot` | 每个实例发送 `primary_state`、`lifecycle`，批内可带 `sync_id`。顶层 `occurred_at` 取原始状态更新时间，缺失时取扫描开始时间。 |
| `adapter.sync_end` | 批次完成后原样带回三个批次字段。仅完整的 `full` 批次触发同一来源的缺失对账。 |
| `adapter.heartbeat` | 常驻连接按[租约规则](../04-liveness-bootstrap-and-cutover.md)保活，每条连接默认每 10 秒一次。 |
| `adapter.bye` | 常驻进程正常退出前尽力发送。 |

- `status=waiting` 或 `state=blocked` 映射 `waiting_input`。`waitingFor` 为 `permission prompt`、`sandbox request` 时填 `permission_approval`，`input needed` 填 `user_question`，原因不明填 `unknown`。看不到完整阻塞集合就省略 `pending_blockers`，确认全部解除才填 `[]`。
- 活体 `busy` 通常映射 `working`，`idle` 映射 `idle`。已确认仅子代理推进时，父实例保持 `idle (waiting_subagent)`。后台 `state=working` 可能包含定时任务间隔，结合 `status` 和实际等待证据判断。
- 后台 `done` 表示回合完成，实例仍存活时发 `finished (turn_completed)`。`failed` 映射 `error`，`stopped` 且确认主动停止时用 `finished (cancelled)`。实例明确终止才写 `lifecycle: "ended"`。冷启动用快照重建当前状态，跳过历史回合的完成度判定。

| 观测条件 | 如何声明盲区 |
| --- | --- |
| 只有 Hook | 在 `instance.started` 的 `payload.blind_spots` 声明实际缺失项，如 `transient_retry`、`background_tasks`、`process_liveness`。缺中断或提问信号时加 `turn_boundary` 或 `user_question`。中途接入从下一条可用事件开始。 |
| Hook 加快照 | 直接确认的状态用 `confidence: "authoritative"`，推断快照用 `"inferred"`。按实际缺口在快照 `blind_spots` 中标记 `approval_state`、`subagent_topology` 等。常驻来源可在 `adapter.hello` 中用 `default_blind_spots` 声明持续存在的盲区。 |
| 缺少会话日志或内部文件 | 保留可用 Hook 和 CLI 观测，按缺口降级。[`sessions/<pid>.json`、Transcript、子代理和团队文件](https://github.com/TsichiChang/agent-monitor/blob/6ccd20c7df2cfc1577216a62f593a72fdaa03a29/docs/research/claude-code-signals.md)仅作可选补充。 |
| `claude --bare` 等完全无插桩场景 | 跳过该实例，排除在聚合之外。 |

## 开发时回放验证

先测正常完成、审批与并发工具、中断、后台子代理和中途接入。比如收到审批后，并行读取文件应保持 `waiting_input`，随后用户中断应进入 `idle (user_interrupted)` 并清空阻塞。以下为合成输入，`perm:p1` 仅作示例。

```ndjson
{"protocol_version":"1.0","type":"hitl.requested","event_id":"e1","occurred_at":"2026-12-12T01:00:00.000Z","adapter_id":"claude-hook","harness":"claude","source_kind":"hook","instance_id":"claude:s1","payload":{"kind":"permission_approval","blocker_id":"perm:p1"}}
{"protocol_version":"1.0","type":"turn.activity","event_id":"e2","occurred_at":"2026-12-12T01:00:01.000Z","adapter_id":"claude-hook","harness":"claude","source_kind":"hook","instance_id":"claude:s1","payload":{"tool_name":"Read"}}
{"protocol_version":"1.0","type":"turn.interrupted","event_id":"e3","occurred_at":"2026-12-12T01:00:02.000Z","adapter_id":"claude-hook","harness":"claude","source_kind":"hook","instance_id":"claude:s1","payload":{}}
```

按实测结果决定是否常驻监听、怎样关联无 ID 审批、哪些版本需要额外校准。优先处理漏报审批、长期误报忙碌或错误合并会话等影响日常使用的问题。
