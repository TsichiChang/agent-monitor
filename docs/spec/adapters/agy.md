# Google Antigravity（`agy`）信号映射

用 [Hooks](https://antigravity.google/docs/hooks.md) 观测执行回合，交互式 CLI 用 [`statusLine`](https://antigravity.google/docs/cli/statusline.md) 补审批弹窗，支持 [Agent Client Protocol（ACP）](https://antigravity.google/docs/ide/extensions/acp) 的宿主可转发逐项请求和结果。中途接入时，用本机会话索引和轨迹核对活跃实例。下文覆盖 [v1.0 的 25 类消息](../02-wire-protocol-and-metadata.md)，内部文件和 Swarm 状态参考[原生信号与多 Agent 生命周期调研](https://github.com/TsichiChang/agent-monitor/blob/f24abc4cd3954de491d596ae4e85fbef68c6f69d/docs/research/antigravity-signals.md)。各端按实际能看到的字段上报。

## 识别同一实例

- 固定 `harness: "agy"`，用完整会话 ID 构造 `instance_id: "agy:<conversationId>"`。Hook 取 `conversationId`，状态栏取 `conversation_id`（兼容字段 `session_id` 同值），数据库取 `conversation_id`。首轮前 ID 可能为空，等取得有效 ID 再建档。
- 恢复同一会话、子代理被唤醒时复用原 ID。交互式 [`/fork`](https://antigravity.google/docs/cli/conversations.md) 产生新 ID，独立建 Session，来源可记在 `topology.forked_from`。回退历史后步骤号可能重用，`stepIdx` 只在对应的执行上下文内辅助关联。
- ACP 的 `sessionId` 按宿主提供的会话映射或核实过的同值 ID 对齐。仅接入 ACP 且只见宿主局部标识时，可加稳定的宿主前缀区分会话，例如 `agy:acp:<scope>:<sessionId>`。后续来源须沿用已登记的 ID，无法对齐时跳过该补充信号。名称、时间接近、同目录和同 PID 都不足以合并实例。

## 选择观测来源

下表的 `adapter_id` 为示例。不同宿主和独立扫描范围各自保持稳定的 ID，按实际来源填写 `source_kind`。

| 来源 | `adapter_id` | `source_kind` | 观测范围 |
| --- | --- | --- | --- |
| 全局 `~/.gemini/config/hooks.json` 或已启用的工作区 Hook | `agy-hook` | `hook` | App、CLI、IDE 和 ACP 的 6 类同步事件。Hook 只提供当前会话 ID。 |
| CLI 状态栏脚本 | `agy-statusline` | `poller` | 按[快照保护用例](../../../conformance/v1/03-ordering-and-snapshot-guards.json)作为粗粒度快照。状态变化时触发，每 300 ms 最多一次，静默期间没有心跳保证。 |
| 已接入的 ACP 宿主 | `agy-acp` | `acp` | 原客户端转发实际收到的请求、响应和通知，保留原客户端的标准输入输出和审批权。 |
| 本机文件增量监听、只读扫描 | `agy-watcher`、`agy-scan` | `file_watcher`、`poller` | 核对回合结果、存活、父子关系与当前快照。历史记录只用于重建。 |

**保持宿主原有行为。** Hook 和状态栏走[本机短连接](../05-local-transport-uds-ndjson.md)，端到端最多 50 ms，其中连接最多 20 ms。热路径只读取本次输入所需字段，扫描、查库和进程核验放到独立观测路径。转发失败立即丢帧，返回宿主约定的中性结果并以 `exit 0` 退出。Hook 的标准输出留给原生 JSON，`PreToolUse` 用 `{"decision":"allow"}` 交给后续 Hook 和默认策略，`Stop` 允许正常停止，状态栏保留已有显示。观测方禁止自动批准、注入步骤、要求继续执行或主动加载会话。

**同一事实只报一次。** ACP 能看到完整回合时由它报告起止，Hook 补它看不到的事件。纯 Hook 按执行循环判断。状态栏和扫描用快照校准。Monitor Core 按 `(adapter_id, event_id)` 去重，跨源重复发送 `turn.ended` 可能重复触发完成度判定。并发和迟到帧遵循[事件排序规则](../01-state-model-and-reducer.md)。

**只转发必要字段。** 原始参数、工具输出、消息板内容、问答正文、授权链接、用量与费用留在原始来源。可选摘要按[元数据白名单](../02-wire-protocol-and-metadata.md)脱敏和截断。

## 翻译实时信号

| 消息 | 触发条件与载荷 |
| --- | --- |
| `instance.started` | `SessionStart` 或宿主确认新建、恢复实例。已运行的会话首次被观测时用快照。 |
| `instance.ended` | 确认正常退出、关闭或卸载用 `reason: "exited"`，明确取消整个实例用 `cancelled`，确凿崩溃用 `crashed`。Hook 缺少会话退出事件。 |
| `turn.started` | 实时 `session/prompt` 开始、新回合首次 `PreInvocation`，或已确认的回调、消息唤醒后重新开始执行。只在能确认新回合时发一次。 |
| `turn.activity` | 同轮后续 `PreInvocation`、`PostInvocation`、普通 `PreToolUse` / `PostToolUse`、ACP 模型进展或工具更新，可填 `tool_name`。`invocationNum` 计模型调用，单次工具失败仍可能由 Agent 自行处理。 |
| `turn.ended` | 正常收束的 `Stop` 或 ACP `session/prompt` 最终返回 `end_turn`。先按下节排除续跑、失败、中断和等待。可从经确认的最终回复取 `last_assistant_excerpt`，保留末尾最多 4096 个 UTF-8 字节，截断时置 `truncated: true`。 |
| `turn.interrupted` | `Stop.terminationReason=USER_CANCELED` 或原请求返回 `stopReason=cancelled` 且确认用户中断当前回合。发出 [`session/cancel`](https://agentclientprotocol.com/protocol/v1/prompt-turn) 后仍可能有在途更新，等结果确认。 |
| `retry.started` | 宿主明确报告本轮正在退避重试，可附 `attempt`、`backoff_ms`。单次限流或配额预警只作线索。 |
| `retry.ended` | 同次重试后恢复执行。重试耗尽转失败。 |
| `compact.started` | 宿主明确报告前台上下文压缩开始。 |
| `compact.ended` | 对应压缩完成。只有上下文用量变化时省略这对事件。 |
| `subagent_wait.started` | 父回合内确认正在同步等待子代理工具返回，已知时带 `child_instance_ids`。单独派生或发消息按普通工具活动处理。 |
| `subagent_wait.ended` | 对应调用返回或结束同步等待，父实例恢复执行。 |
| `idle.entered` | 父回合收束后仅等异步子代理回调时用 `waiting_subagent`，确认休眠等队友消息时用 `waiting_peer`。 |
| `background_wait.started` | 确认在等有限、会回传结果的非 Agent 任务时，全量上报当前等待的 `background_task_count` 和可取得的 `background_tasks`。 |
| `background_wait.ended` | 任务结束后全量更新剩余集合，最后一项结束填 `0` 和 `[]`，随后按实际进展或结果更新。 |
| `hitl.requested` | 确认具体人工阻塞时，向请求所属实例发送 `kind` 和 `blocker_id`。只有推断时用快照。 |
| `hitl.resolved` | 确认对应请求解除，带回同一 `blocker_id`。只知已处理时用 `resolution: "unknown"`。 |
| `error.occurred` | 确认回合失败时按原因填 `quota_exhausted`、`api_error`、`runtime_error` 或 `unknown`。可继续交互时 `fatal: false`，确认因失败终止实例才用 `true`。 |
| `topology.linked` | 迟到的直接父边或协作组归属，填 `parent_instance_id` 或 `group_id` 及 `link_confidence`。 |

## 判断回合是否完成

[`Stop`](https://antigravity.google/docs/hooks.md) 表示一次执行循环停止。`continuationActive` 表示本轮由先前的 Hook 续跑触发。其他 Hook 仍要求继续时，保留当前回合。按下列顺序判断结果。

1. **先处理失败和中断。** `ERROR` 或明确的回合失败立即报错，`USER_CANCELED` 按中断处理。`MAX_INVOCATIONS`、`MAX_FORCED_INVOCATIONS`、`MAX_TOKEN_BUDGET_EXCEEDED` 及 ACP 的 `max_tokens`、`max_turn_requests` 表示达到上限。确认因此执行失败时报告错误，保留原生错误码。只有上限信息时标记 `turn_boundary`，等待结果。执行预算上限与账户配额耗尽分别判断。
2. **再核对等待对象。** 只等异步子代理时，父实例进入 `idle (waiting_subagent)`，由活跃子实例带动 Session。确认在等后台构建、测试等有限任务时，进入 `working (waiting_background)`。这两种情况都跳过本次 `turn.ended`。常驻服务、周期定时器和无需等结果的后台命令允许主回合正常收束。
3. **后台活动类型未知时先待命。** 主循环已停且没有已确认的人工阻塞或失败，只见 `fullyIdle=false`，或活跃会话索引显示前台空闲且 `not_fully_idle=1`，发 `state.snapshot`，填 `idle (unknown)`、`lifecycle: "alive"`、`confidence: "inferred"`，在 `blind_spots` 声明 `background_tasks` 及其他实际缺口。跳过本次 `turn.ended`，暂缓完成通知。子实例继续独立参与聚合。只有 Hook 时，后台构建可能暂时显示为待命。确认等待对象、恢复执行或取得最终结果后再更新。
4. **确认正常结束才提示完成。** 例如 `NO_TOOL_CALL` 且 `fullyIdle=true`、没有续跑或阻塞。`TERMINAL_STEP_TYPE`、`TERMINAL_CUSTOM_HOOK`、`INJECTED_RESPONSE` 及 ACP `refusal` 结合实际结果判断。实时正常收束发一次 `turn.ended`，存量结果用 `finished (turn_completed)` 快照。单独的 `task_count` 变化只反映任务数。

[ACP 的回合可跨越多次后台唤醒](https://antigravity.google/docs/changelog.md)。同一 `session/prompt` 仍在等待结果时，中间的 `Stop` 按实际等待关系处理。仅凭请求仍打开，无法区分同步等待、异步子代理和普通后台任务。

## 识别需要人工处理的请求

**纯 Hook 先提示交互式提问。** 看到 `PreToolUse(ask_question)` 时，只发一条 `state.snapshot` 提示 `waiting_input (user_question)`，填 `confidence: "inferred"`，在 `blind_spots` 中加入 `user_question`，省略 `pending_blockers`。同一次回调跳过普通 `turn.activity`，避免它在 50 ms 并发窗口内压过快照。

后续策略仍可拦截提问。按会话和 `toolCall.id` 关联对应的 `PostToolUse` 或明确拒绝，只撤回该项推断。仍有其他提问或审批时保留等待。确认本轮继续执行时用 `turn.activity` 恢复 `working`。缺少回调时按后续明确的回合结果校准。普通命令即使长时间静默，也继续按工具活动处理，等看到审批弹窗或明确的人工请求再提醒。纯 Hook 可能漏报真实审批。

**状态栏只确认可见范围。** `tool_confirmation_pending=true` 表明有工具确认弹窗，用 `waiting_input (permission_approval)` 快照。仅知当前终端有提示、具体子实例归属未知时，在显示该提示的会话上标为推断，声明 `subagent_topology`。确认归属后用实际发起方的状态替代临时提示，避免重复登记。后续完整状态栏快照省略该标记时，撤回该来源的弹窗提示，按当前状态校准。`pending_input_count` 统计排队的用户消息。

**ACP 按请求登记和解除。**

- `session/request_permission` 确认等待人审批时用 `permission_approval`。[`elicitation/create`](https://agentclientprotocol.com/protocol/v1/elicitation) 的交互表单用 `user_question`，明确的登录或信任提示用 `auth_or_trust`。客户端只显示聊天文本时，沿用可选的回合结束判定。URL 模式的 `accept` 只表示同意打开链接，仍在等待外部操作时，凭匹配 `elicitationId` 的 `elicitation/complete` 或其他完成证据解除。
- 用连接代际、所属会话和有类型的 JSON-RPC 请求 ID 配对，在实例内形成稳定的 `blocker_id`。缺少原生 ID 时为同一阻塞合成稳定标识。ACP 与 Hook 的调用 ID 需核实对应关系。同一提问从推断变为明确请求时只登记一次。
- 具体请求的批准、拒绝、回答或关闭分别用 `approved`、`denied`、`answered`、`dismissed`。并行工具完成、其他请求解除时保留剩余具名阻塞。只有掌握全部阻塞的快照才能带 `pending_blockers` 全量替换，确认全部解除才填 `[]`。仅见部分请求、纯 Hook、状态栏和磁盘快照都省略该字段。

## 关联子代理、Workflow 和 Swarm

**按直接父节点逐层关联。** [原生子代理](https://antigravity.google/docs/subagents.md)最多嵌套 10 层，每个会话各有一个实例。用 `conversation_summaries.parent_conversation_id`、宿主明确的派生关系或可核实的 `invoke_subagent` 创建结果填 `topology.parent_instance_id`，用 `link_confidence: "explicit"`。Hook 的 `PostToolUse` 提供调用信息和错误，缺少原始返回值。状态栏的 `subagents[]` 缺少会话 ID。缺边时声明 `subagent_topology`，稍后用 `topology.linked` 补齐。按[拓扑规则](../03-multi-agent-topology-and-aggregation.md)处理 500 ms 合并缓冲、补挂和防环。明确的业务子代理用 `participant`。

子代理空闲后可被再次唤醒。核实该子会话的 `killed=1` 时按实例取消处理。父实例停止时逐项核对后代，仍在执行的实例留在原 Session。

ACP 缺少子代理事件时，[镜像可以结合宿主的只读索引](../../usage/agy.md#追踪独立-acp-目录里的子代理)。在 `session/prompt` 时记录该父会话的已有后代，只跟踪本轮新增或状态发生变化的后代，逐层保留直接父 ID。以实际观察到状态变化的时间上报，子代理首次响应前索引的修改时间可能为零。原生子会话状态、挂起的审批与提问优先。`invoke_subagent` 工具返回仅表示调用已返回，子代理的执行结果需单独核实。

- [ACP 子会话](https://agentclientprotocol.com/protocol/v1/subagents)是可选能力。收到 `subagent_update` 时，外层 `params.sessionId` 指向父会话，内层 `update.sessionId` 指向子会话。后续更新只修改提供的字段。子会话的 `running` 映射 `working`，`requires_action` 映射 `waiting_input`，缺少请求类别时用 `unknown`。`idle` 结合 `stopReason` 区分正常完成、中断和失败。仅知空闲时用 `idle` 快照。`unknown` 表示该源失去状态信息，核对其他来源，保留已登记请求。转发子代理的审批时，按实际所属实例上报，由 Monitor Core 提升到 Session。
- [Workflow](https://antigravity.google/docs/dynamic-workflows/) 中的 Agent 各有独立的隐藏会话。确认调用方与执行会话的归属后建立派生边。复用同一会话跨阶段执行时沿用 ID。脚本、阶段和并行分支名只作关联线索。只看到父级 `run_workflow` 时，按可证实的工具活动或等待关系处理，声明拓扑盲区。已有独立 Agent 承担工作时避免用同一工作流的任务计数重复拉起父实例。
- [Swarm](https://antigravity.google/docs/swarm.md) 由原会话担任协调者，保留原 Session，组内沿用同一 `group_id`，例如 `agy:swarm:<coordinatorConversationId>`。用已确认的成员名填 `member_name`，实际创建者另填直接父边。成员通过 `add` 继承上下文仍属于该组。数据库同名 `group_id`、消息提及和频道名单单独都不足以确认组归属。核实为编排辅助角色的 `narrator`、`monitor` 及其替补用 `auxiliary`，只有它们的人工等待提升到顶层。

按[成员自身的结果及可见的消息板状态](https://github.com/TsichiChang/agent-monitor/blob/f24abc4cd3954de491d596ae4e85fbef68c6f69d/docs/research/antigravity-signals.md#L306-L335)判断。仅见 `swarm` 工具调用时，等取得执行结果再更新成员。观测方保持只读。

| 板状态 | 实例处理 |
| --- | --- |
| `working` | 成员推进时用 `working`，保留已确认的人工阻塞和更精确的执行原因。 |
| `waiting` | 确认进入 `swarm_wait` 等队友时用 `idle.entered(waiting_peer)`。只见板状态时用 `idle` 推断快照。成员可能因配额耗尽停在这里，优先核对该成员最近一轮的失败。 |
| `stopped` | 当前未加载。确认正常卸载后按本次运行结束处理，发 `instance.ended(exited)`。保留关系，后续确认被唤醒时复用 ID。仅知宿主失联时按探活规则处理。 |
| `killed` | 确认永久移除时发 `instance.ended(cancelled)`，替补用新 ID。该成员添加的助手可继续工作，各自按独立信号更新。 |

低配额预警保留原状态。成员的 `Stop(ERROR)` 或本轮终止记录确认因配额耗尽失败时，发送 `error.occurred(kind=quota_exhausted, fatal=false)`。后续板上 `waiting`、空闲快照和配额刷新均保留该错误，等真实推进、中断或退出再更新。人工阻塞始终优先。其余情况下，其他业务成员还在工作时，顶层保持 `working` 并标记降级。全员停止推进时，未处理的失败会在顶层显示。

## 从当前状态接入

1. **核验活体。** 优先取现有宿主的当前会话和请求。CLI 和 App 可参考 [`agy conversations list --limit 0`](https://antigravity.google/docs/cli/conversations.md)。默认只列 20 条。`active` 说明会话正被进程打开，执行状态另查。列表缺项、单独的 `idle`、文件存在和修改时间都不足以判定实例退出。只加载活跃会话、活跃子实例和本轮尚未处理的已终止失败子实例。
2. **读取会话索引。** 按宿主数据目录或 `transcriptPath` 定位数据。App、CLI、独立 IDE 常见目录分别为 `~/.gemini/antigravity`、`~/.gemini/antigravity-cli`、`~/.gemini/antigravity-ide`，ACP 可有独立目录。用能读取 SQLite 预写日志（WAL）的只读连接打开 `conversation_summaries.db`，避免 `immutable=1` 漏掉近期写入。核对 `status`、`not_fully_idle`、`killed`、直接父 ID 和当前回合时间。
3. **核对最近步骤。** 只查 [`brain/<id>/.system_generated/logs/transcript.jsonl` 的相关记录](https://github.com/TsichiChang/agent-monitor/blob/f24abc4cd3954de491d596ae4e85fbef68c6f69d/docs/research/antigravity-signals.md#L148-L202)。后台命令完成时可能追加新的 `SYSTEM_MESSAGE`，早先的 `GENERIC` 行会一直保留 `RUNNING`。结合后续步骤、当前索引和实时信号判断。单条历史 `RUNNING` 或 `ERROR_MESSAGE` 都不足以决定当前状态。
4. **按来源填写快照。** 直接确认用 `confidence: "authoritative"`，推断用 `"inferred"`。下表按实际缺口填写 `blind_spots`，常驻来源可在 `adapter.hello` 用 `default_blind_spots` 声明持续缺口。完全缺少可归属的活体信号时跳过建档。

| 可见来源 | 状态与盲区 |
| --- | --- |
| 纯 Hook，含仅启用 Hook 的 App / IDE | 从下一条有效事件开始。在 `instance.started` 声明 `approval_state`、`user_question`、`subagent_topology` 等实际缺口。缺失回合边界时加 `turn_boundary`。 |
| CLI 状态栏 | `working` / `tool_use` / `thinking` 映射 `working`，`idle` 走[粗快照保护](../01-state-model-and-reducer.md)，`initializing` 且确认新建时用 `idle (initialized)`。`reviewing` / `authenticating` 在确认需人处理时用 `waiting_input`，其余保留原状态。`error` 确认是当前实例失败时用 `error`。按需保留 `user_question`、`subagent_topology`、`turn_boundary`。 |
| IDE / ACP 宿主协作 | 用当前回合、挂起请求和子会话校准。回放的历史消息只补快照。宿主缺审批、表单或子会话信息时，分别加 `approval_state`、`user_question`、`subagent_topology`。 |
| 只有 WAL 和轨迹 | 已核实活体后，`CASCADE_RUN_STATUS_RUNNING` 暂记 `working`，`CASCADE_RUN_STATUS_IDLE` 结合后台标志与回合结果区分待命、完成或失败。进行中通常声明 `approval_state`、`user_question`、`transient_retry`，边界模糊时加 `turn_boundary`。 |
| 其他来源缺口 | 缺少重试、后台任务或可靠探活信息时，分别加 `transient_retry`、`background_tasks`、`process_liveness`。 |

已有宿主转发 [Headless `stream-json`](https://antigravity.google/docs/cli/headless.md) 时，可从 `init`、`step_update` 和 `subagent_info` 补身份、进展与子 ID。`result.status` 的 `SUCCESS` 按正常完成处理，`ERROR` / `INVALID` 核实失败，`CANCELED` / `INTERRUPTED` 区分实例取消与回合中断。`WAITING` / `RUNNING` 需另核实是否仍有活体在等待或推进。策略拒绝与进程退出码都不足以证明有人在等审批。

## 同步快照和处理失联

| 消息 | 触发条件与载荷 |
| --- | --- |
| `adapter.hello` | 常驻连接首帧，`connection_mode: "persistent"`。同一进程重连沿用 `adapter_epoch`，重启换新值，代内 `seq` 严格递增。 |
| `adapter.sync_start` | 声明 `sync_id`、`reason`、`scope`。冷启动用 `bootstrap`，局部核对用 `resync` 和 `partial`，常驻重连用 `reconnect` 和 `full` 回放该源全部活跃实例。 |
| `state.snapshot` | 填 `primary_state` 和 `lifecycle`，批内可带 `sync_id`。`occurred_at` 取原生状态更新时间，缺失时取扫描开始时刻。迟到的旧快照仅补元数据和拓扑。冷启动跳过完成度判定。 |
| `adapter.sync_end` | 原样带回三个批次字段。只有完整的 `full` 批次才对同一 `adapter_id` 核对缺失实例。扫描中断、读取失败或遗漏数据目录时跳过全量结束帧。 |
| `adapter.heartbeat` | 常驻连接默认每 10 秒一次，租约默认 30 秒。来源失去实例覆盖时及时核对，避免持续为已消失的会话续租。 |
| `adapter.bye` | 常驻连接正常关闭前尽力发送。实例生命周期另按各自证据判断。 |

`process` 填核实过的宿主 PID 和操作系统启动时间 `started_at`。独占实例用 `shared: false`，共享语言服务、ACP 宿主或同进程多实例用 `shared: true`。排除短命脚本自己的 PID。缺少可靠绑定时省略指纹。共享进程存活仅能证明宿主仍在运行。

按[探活与中途接入规范](../04-liveness-bootstrap-and-cutover.md)合并多个来源。确认宿主死亡且缺少退出或崩溃证据时，所绑定的活体进入 `stale (process_lost)`。常驻连接意外断开时先核验进程和其他活源，默认重连宽限 5 秒。长编译、审批、等队友和状态栏静默都允许长时间没有更新。仅对缺少心跳且缺少有效独占指纹的 `working` 使用默认 30 分钟兜底。

## 回放两条日常路径

以下为合成实例帧，省略连接消息。纯 Hook 看到交互式 `ask_question` 后，`h2` 先提示等用户回答。对应调用被拦下，`h3` 确认本轮继续。随后收到 `Stop(fullyIdle=false)`，等待对象未知，`h4` 先显示待命。回调唤醒后取得正常结束结果，只有 `h6` 提示完成。

```ndjson
{"protocol_version":"1.0","type":"turn.started","event_id":"h1","occurred_at":"2026-12-12T01:00:01.000Z","adapter_id":"agy-hook","harness":"agy","source_kind":"hook","instance_id":"agy:main","payload":{}}
{"protocol_version":"1.0","type":"state.snapshot","event_id":"h2","occurred_at":"2026-12-12T01:00:02.000Z","adapter_id":"agy-hook","harness":"agy","source_kind":"hook","instance_id":"agy:main","payload":{"primary_state":"waiting_input","reason":"user_question","lifecycle":"alive","confidence":"inferred","blind_spots":["user_question","approval_state"]}}
{"protocol_version":"1.0","type":"turn.activity","event_id":"h3","occurred_at":"2026-12-12T01:00:03.000Z","adapter_id":"agy-hook","harness":"agy","source_kind":"hook","instance_id":"agy:main","payload":{"tool_name":"ask_question"}}
{"protocol_version":"1.0","type":"state.snapshot","event_id":"h4","occurred_at":"2026-12-12T01:00:04.000Z","adapter_id":"agy-hook","harness":"agy","source_kind":"hook","instance_id":"agy:main","payload":{"primary_state":"idle","reason":"unknown","lifecycle":"alive","confidence":"inferred","blind_spots":["background_tasks","subagent_topology","approval_state"]}}
{"protocol_version":"1.0","type":"turn.started","event_id":"h5","occurred_at":"2026-12-12T01:00:10.000Z","adapter_id":"agy-hook","harness":"agy","source_kind":"hook","instance_id":"agy:main","payload":{}}
{"protocol_version":"1.0","type":"turn.ended","event_id":"h6","occurred_at":"2026-12-12T01:00:12.000Z","adapter_id":"agy-hook","harness":"agy","source_kind":"hook","instance_id":"agy:main","payload":{"skip_classifier":true}}
```

另一组中，主实例同样暂时待命。`s2` 确认成员仍在推进，Session 显示 `working`。`s3` 确认成员配额耗尽，即使 `s4` 又看到板上 `waiting`，成员与 Session 仍显示 `error`。仅有配额刷新时保持原状，直到 `s5` 出现实际推进。

```ndjson
{"protocol_version":"1.0","type":"state.snapshot","event_id":"s1","occurred_at":"2026-12-12T02:00:01.000Z","adapter_id":"agy-hook","harness":"agy","source_kind":"hook","instance_id":"agy:coord","payload":{"primary_state":"idle","reason":"unknown","lifecycle":"alive","confidence":"inferred","blind_spots":["background_tasks"],"topology":{"group_id":"agy:swarm:coord","role":"coordinator"}}}
{"protocol_version":"1.0","type":"state.snapshot","event_id":"s2","occurred_at":"2026-12-12T02:00:02.000Z","adapter_id":"agy-scan","harness":"agy","source_kind":"poller","instance_id":"agy:worker","payload":{"primary_state":"working","lifecycle":"alive","confidence":"inferred","blind_spots":["approval_state","user_question","transient_retry"],"topology":{"parent_instance_id":"agy:coord","group_id":"agy:swarm:coord","link_confidence":"explicit"}}}
{"protocol_version":"1.0","type":"error.occurred","event_id":"s3","occurred_at":"2026-12-12T02:00:03.000Z","adapter_id":"agy-hook","harness":"agy","source_kind":"hook","instance_id":"agy:worker","payload":{"kind":"quota_exhausted","fatal":false}}
{"protocol_version":"1.0","type":"state.snapshot","event_id":"s4","occurred_at":"2026-12-12T02:00:04.000Z","adapter_id":"agy-scan","harness":"agy","source_kind":"poller","instance_id":"agy:worker","payload":{"primary_state":"idle","lifecycle":"alive","confidence":"inferred"}}
{"protocol_version":"1.0","type":"turn.started","event_id":"s5","occurred_at":"2026-12-12T02:00:10.000Z","adapter_id":"agy-hook","harness":"agy","source_kind":"hook","instance_id":"agy:worker","payload":{}}
```

开发时再用实际客户端核验 Hook 耗时、提问拦截后的回调、跨源请求关联、Workflow 隐藏会话和重连时的重复事件。监听方式与内部文件的版本兼容策略按实测确定。
