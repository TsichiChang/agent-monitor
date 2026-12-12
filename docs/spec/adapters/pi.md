# pi coding agent（`pi`）信号映射

用常驻的只读 Extension 观测 pi。**一次自动执行从首个 `agent_start` 持续到 `agent_settled`**，期间可能多次调用模型、执行工具、重试或处理排队消息。打开自定义界面时，等确认需要人操作再提醒。用户用 `!` 或 `!!` 手动执行命令时，Agent 保持原状态。

下文按 [pi 1.10.0 的 41 个扩展事件](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/extensions/types.ts#L1549-L1617)核对 [v1.0 的 25 类消息](../02-wire-protocol-and-metadata.md)。其他版本按实际暴露的事件和字段降级。协作形态另见[原生信号与多 Agent 生命周期调研](https://github.com/TsichiChang/agent-monitor/blob/c839fb2228134dcf48212f5c51d17f6ba9df1c39/docs/research/pi-agent-signals.md)。

## 选择观测来源

固定 `harness: "pi"`。默认在 `~/.pi/agent/extensions/` 安装[全局扩展](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/docs/extensions.md)。工厂函数只注册必要的处理器，`session_start` 后建立[本机单向长连接](../05-local-transport-uds-ndjson.md)。保持原有输入输出、工具调用、审批、信任决策和退出行为。观测失败时允许丢帧，禁止阻塞宿主、启动 pi 或接管终端。

| 来源 | `source_kind` | 适用范围 |
| --- | --- | --- |
| 进程内 Extension | `extension` | 已加载并绑定观察者的 TUI、RPC、JSON、print 和 SDK 会话。用 `ctx.mode` 和 `ctx.hasUI` 核对交互能力。 |
| 已有 SDK、JSON 或 RPC 宿主 | 进程内集成用 `extension`，独立常驻宿主用 `daemon` | 转发[会话事件](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/docs/json.md)中的重试、压缩、队列及逐项 RPC 交互。仅用宿主已有的会话、请求表和结果。 |
| 已支持 [OSC 7501](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/docs/terminal-setup.md#program-status) 的终端宿主 | 按上述宿主形态填写 | 仅在能定位到实例时补充当前 `blocked`、执行和收束状态。 |
| 可选的独立只读文件观察者 | `file_watcher` 或 `poller` | 在 pi 退出后核对崩溃记录。会话文件仅辅助关联。 |

同一事实只由一个来源发事件。默认由 Extension 报告回合边界，能逐项跟踪交互的宿主优先负责该实例的人工请求。其他来源补缺或用快照校准。`(adapter_id, event_id)` 只在同源内去重，重复报告 `turn.ended` 可能重复触发完成度判定。

## 识别实例与切换会话

用 pi 宿主的 `pid` 和 `ctx.sessionManager.getSessionId()` 构造 `instance_id: "pi:<pid>:<sessionId>"`。同一进程内不同 SDK 会话各用自己的 ID。`--no-session` 仍有内存 ID。独立宿主须核对实际 pi 进程和会话，文件路径、目录、窗格名仅作线索。

- `process` 携带操作系统核实的 `pid`、`started_at`。独占实例填 `shared: false`，同进程多实例的所有成员填 `shared: true`。无法核实启动时间时省略指纹。PID 复用时用启动时间隔离旧记录。若同一组合键确实冲突，用宿主提供的稳定标识区分运行实例，各来源复用同一映射。超出 256 字节时用稳定摘要保留区分度。
- [切换或分叉](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/agent-session-runtime.ts#L186-L274)以实际的 `session_shutdown` 和 `session_start` 为准。`session_before_switch`、`session_before_fork` 仍可取消。`new`、`resume`、`fork` 结束旧实例的本次运行，再按目标键建档或恢复。`/fork`、`/clone` 独立建 Session，`SessionHeader.parentSession` 只表示历史来源，能定位原 Session 时可填 `topology.forked_from`。`session_before_tree`、`session_tree` 在原会话内导航，保持实例身份。
- [`reload`](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/agent-session.ts#L3915-L3947) 只替换扩展。清理旧监听和计时器，重新绑定后沿用实例 ID，用当前快照接续。保留能核实的本轮结果，跳过退出、重新初始化和完成通知。
- [SDK 绑定](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/agent-session.ts#L3500-L3525)触发 `session_start`。仅创建 `AgentSession` 时要核对观察者是否已启动。宿主直接调用 [`session.dispose()`](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/agent-session.ts#L1504-L1534) 时可能缺少 `session_shutdown`，由能确认释放的宿主补报退出并停止为该实例续租。

## 翻译实例事件

| 消息 | 触发条件与载荷 |
| --- | --- |
| `instance.started` | `session_start` 确认新建或恢复，携带已知的 `process`、`topology`、`metadata` 和 `blind_spots`。中途接入已运行的会话用快照。 |
| `instance.ended` | 正常退出（`session_shutdown` 的 `reason` 为 `quit`）或切换时卸载旧实例用 `reason: "exited"`。明确取消整个实例用 `cancelled`，确凿崩溃用 `crashed`。一次性任务因执行失败退出时保留致命错误。 |
| `turn.started` | 首次 `agent_start` 开启本轮。可分配实例内唯一的 `turn_id`，贯穿后续自动重试、压缩恢复和续跑。 |
| `turn.activity` | 合并本轮 `turn_start`、`turn_end`、`message_start`、`message_update`、`message_end` 及工具进展。`tool_execution_start`、`tool_execution_update`、`tool_execution_end` 按 `toolCallId` 关联，可填 `tool_name`。 |
| `turn.ended` | `agent_settled` 后确认正常收束且没有待处理阻塞或等待时发一次。可带最后一条有效助手回复的 `last_assistant_excerpt`，无需判定时填 `skip_classifier: true`。 |
| `turn.interrupted` | `agent_settled.aborted=true` 或宿主确认用户中断当前回合，进入 `idle (user_interrupted)`。 |
| `retry.started` | 宿主看到 `auto_retry_start`，可将 `attempt`、`delayMs` 映射为 `attempt`、`backoff_ms`。 |
| `retry.ended` | `auto_retry_end` 结束同次重试，可带 `succeeded` 和 `attempt`。取消、失败和恢复按实际结果继续处理。 |
| `compact.started` | `session_before_compact` 或宿主 `compaction_start` 表示前台压缩开始。 |
| `compact.ended` | `session_compact`、`session_compact_failed` 或宿主 `compaction_end` 收束已经开始的压缩。核对 `aborted`、`errorMessage` 和后续执行。 |
| `subagent_wait.started` | 确认父实例同步等待子代理工具返回，已知时带 `child_instance_ids`。 |
| `subagent_wait.ended` | 最后一项同步等待结束，父回合恢复执行。子实例的结果另行处理。 |
| `idle.entered` | 父回合已停且明确只等异步子代理回调时填 `reason: "waiting_subagent"`，休眠等队友时填 `waiting_peer`。 |
| `background_wait.started` | 宿主确认正在等有限、会回传结果的非 Agent 任务时，全量上报 `background_task_count` 和可见的 `background_tasks`。 |
| `background_wait.ended` | 全量更新剩余任务，最后一项结束填 `0` 和 `[]`，再按实际进展或结果更新。 |
| `hitl.requested` | 确认人工阻塞后，按请求所属实例登记 `kind` 和稳定 `blocker_id`。 |
| `hitl.resolved` | 确认对应请求解除时带回同一 `blocker_id`。只知界面关闭时用 `resolution: "unknown"`。 |
| `error.occurred` | 确认执行失败，`kind` 按证据填 `api_error`、`quota_exhausted`、`runtime_error` 或 `unknown`。可继续交互用 `fatal: false`，因失败终止实例用 `true`。 |
| `topology.linked` | 补报迟到的 `parent_instance_id` 或 `group_id`，附 `link_confidence`。 |

## 判断一轮执行的结果

1. **等执行真正开始。** `input` 可被扩展处理或排队，`before_agent_start` 仍在准备阶段。首个 `agent_start` 后，pi 的 `turn_start` 到 `turn_end` 只覆盖一次模型回复及相关工具。`turnIndex` 在续跑时可重置。`tool_call` 和 `tool_result` 仅辅助关联，单次工具拒绝或 `isError=true` 仍允许 Agent 自行处理。
2. **合并自动续跑。** [`agent_end` 后仍可重试、压缩恢复或消费队列，`agent_before_settle` 也可要求续跑](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/agent-session.ts#L2110-L2173)。保留本轮 ID，重复的 `agent_start` 只计进展。仅有 Extension 时保留 `working`，声明 `transient_retry`。`agent_end.willRetry`、`auto_retry_start`、`auto_retry_end` 和 `queue_update` 由会话订阅流提供。摘要阶段的 `summarization_retry_scheduled`、`summarization_retry_attempt_start`、`summarization_retry_finished` 只细化当前操作，压缩期间保留 `compacting`。
3. **在 `agent_settled` 核对最终结果。** [`aborted: false` 同时覆盖成功和失败](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/modes/interactive/program-status-reporter.ts#L31-L78)。先核实中断，再检查最后一次有效回复和压缩结果。重试后成功会取代早先错误。最终 `stopReason: "error"`、确认耗尽的重试或导致本轮失败的压缩错误按失败处理。单次 429 仅说明本次请求受限。输出截断按实际执行结果判断，例如 [print 文本模式因 `length` 失败](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/modes/print-mode.ts#L141-L172)。一次性任务因失败退出时，用致命错误或 `error` 终态快照收束，避免后续清理回调把失败覆盖为正常退出。
4. **确认等待对象。** 仍有人工阻塞时保留 `waiting_input`。确认只等异步子代理、队友或有限后台任务时按表中对应事件处理，暂缓 `turn.ended`。常驻服务、定时器、无需等待结果的命令允许主回合正常结束。缺少 `agent_settled` 的来源优先用宿主最终结果。仅知已空闲时用 `idle (unknown)` 推断快照，声明 `turn_boundary`，遵守[快照保护规则](../01-state-model-and-reducer.md)。

**区分取消重试与重试耗尽。** [重试倒计时中的 Esc](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L4003-L4012) 调用 [`abortRetry()`](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/agent-session.ts#L3996-L4059)，仍可能收到 `agent_settled.aborted=false`。宿主确认用户取消并停止本轮时按中断处理。仅有 Extension、只见最终失败时保留可证实的错误，声明 `transient_retry`，省略无法确认的耗尽原因。

**压缩与回合分别收束。** 回合内压缩完成后继续等待实际结果。单独执行 `/compact` 时，成功或扩展取消后按当前快照恢复，明确失败按可恢复错误处理。即使准备阶段失败而缺少开始事件，也要核对失败结果。单独的压缩结束跳过回合完成通知。

**手动 Shell 保持原状态。** `!`、`!!` 触发的 [`user_bash`](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L7370-L7448) 是执行前通知，扩展可接管。结果可能直接写入或暂存为 [`bashExecution`](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/agent-session.ts#L4129-L4157)。手动命令的开始、输出和结束都保留当前 Agent 状态。Agent 自己调用的 `bash` 按工具活动上报。

## 识别并解除人工阻塞

**先判断是否需要人操作。** [Extension 的 `ui_prompt_start` 和 `ui_prompt_end`](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/extensions/runner.ts#L583-L628) 只提供一段交互的首个 `kind` 和可选标题。按实际来源选择以下处理方式。

| 看到的信号 | 处理方式 |
| --- | --- |
| 交互式 `confirm`、`select`、`input`、`editor` | 在确认界面等待用户时登记。按 [pi 默认语义](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/docs/extensions.md#L2924-L2930)，`confirm` 用 `permission_approval`，其余默认用 `user_question`。宿主明确提供的用途优先。 |
| 只有 `kind: "custom"` | 保留原状态。官方[提问工具](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/examples/extensions/question.ts#L48-L77)和[自动结束的进度界面](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/examples/extensions/handoff.ts#L114-L155)都会触发同样的事件。只有扩展或宿主确认具体请求后才提醒。仅见 `custom` 的真实提问可能漏报，声明相应的 `user_question` 或 `approval_state`。 |
| 内置 `/login`、启动信任检查 `project_trust` | [登录界面单独报告终端状态](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L6690-L6704)，[信任检查可能命中已有决定](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/project-trust.ts)。仅在已定位实例且确认界面正在等人时用 `auth_or_trust`。启动前缺少实例 ID 时跳过建档。 |
| 终端 `blocked` | 核实归属后，`permission`、`question`、`auth` 分别对应审批、提问、登录。只有当前界面状态时用 `waiting_input` 快照，类别不明用 `unknown`，省略 `pending_blockers`。后续终端状态只校准本来源。 |
| [RPC 对话框](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/docs/rpc-extension-ui.md) | 按 `extension_ui_request.id` 配对 `extension_ui_response`。`select`、`confirm`、`input`、`editor` 确认需人工响应时逐项登记。自动应答、单向通知、状态栏更新和 RPC 直接返回的 `custom()` 跳过。 |

- **Extension 按一次连续交互登记。** 重叠或嵌套界面只发首开、末关一对事件。用实例内唯一的交互序号与观察者代际合成 `blocker_id`，同一请求重连后复用。末次关闭只解除本段已登记的阻塞。`custom` 从未确认需要人处理时，关闭也保持原状态。`ui_prompt_end` 没有选择结果，关闭、取消、抛错都可触发。
- **宿主按请求 ID 登记。** 逐项可见时用稳定的请求标识，避免再为同一批弹窗创建外层阻塞。批准、拒绝、回答或取消按证据填 `approved`、`denied`、`answered`、`dismissed`。超时后核实宿主已解除请求。并行工具进展和其他请求结束均保留剩余阻塞。
- **最后一项解除后校准。** 回合内继续执行时恢复 `working`。若原本在回合外，紧接着用当前快照校准到待命或已有结果，避免 `hitl.resolved` 让空闲会话停在运行中。回合已中断、失败或实例已结束时忽略已清理请求的迟到关闭事件。

## 关联子代理与协作组

拓扑由掌握两端身份的 Adapter 或已有宿主建立。`parentToolCallId` 标识[同实例嵌套工具](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/nested-tool-calls.ts)，折叠为原实例的工具活动。独立的 `AgentSession` 才有自己的状态机。

- **子进程。** [官方 subagent 示例](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/examples/extensions/subagent/index.ts#L389-L407)用 `--mode json -p --no-session`。宿主确认创建者与子实例时用 `link_confidence: "explicit"`。只能推断时，须核对 `ppid` 对应的存活进程、已知的子代理工具执行区间和子实例启动时间，唯一匹配才用 `"heuristic"`。父工具返回只结束同步等待，子实例按自身信号收束。
- **同进程 SDK。** 优先用宿主明确提供的直接父边。同一进程内只有已登记的子代理调用、子会话身份和创建时机共同指向唯一父实例时才允许推断。共用 PID 或历史 `parentSession` 单独都不足以建边。只能看到父工具时仅记录父级活动或已确认的等待。
- **多窗格协作。** `pi-teams` 等扩展提供可核实的成员归属时，用稳定的 `group_id`、`member_name` 和 `role`。有主组保留原 Root Instance，无主组按 `(pi, group_id)` 归组。仅凭同目录、同终端或同一父进程时保留各自 Session。业务成员用 `participant`，确认只做编排辅助的成员用 `auxiliary`，人工等待仍提升到顶层。

初次上报把关系放在 `payload.topology`，后续 `topology.linked` 直接把关系字段放在 `payload`。多候选或缺少关联依据时声明 `subagent_topology`。按[拓扑与聚合规范](../03-multi-agent-topology-and-aggregation.md)处理显式关系优先、防环、500 ms 合并缓冲和延迟补挂。父实例失联或结束后，仍在工作的子实例留在原 Session。

## 限制观测范围

| 其他原生事件 | 处理方式 |
| --- | --- |
| `session_info_changed`、`model_select` | 只更新本地标题和模型，随下一条支持 `metadata` 的消息带出。 |
| `thinking_level_select`、`resources_discover`、`cache_warming_decision` | 配置、资源发现和缓存维护，跳过状态上报。 |
| `mcp_servers_change` | 观察者跳过订阅。pi 会[用处理器是否存在判断扩展是否负责连接 MCP 服务](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/extensions/runner.ts#L760-L775)，空处理器会掩盖诊断。 |
| `context`、`context_with_system`、`before_provider_request`、`before_provider_headers`、`after_provider_response`、`provider_stream_event` | 跳过请求、响应和上下文内容。单次 HTTP 状态码或流片段不足以判断本轮结果。 |

按[元数据白名单](../02-wire-protocol-and-metadata.md)转发。命令参数、完整对话、推理过程、工具输出、表单答案、鉴权信息、崩溃堆栈与用量留在来源。摘要先脱敏，短文本保留开头最多 512 字节，最终回复摘录保留末尾最多 4096 字节。按 UTF-8 字符边界截断，截断时置顶层 `truncated: true`。

## 同步当前快照

每个独立上报范围使用稳定的 `adapter_id`。例如同一进程统一管理所有 SDK 会话时用 `pi-ext:<pid>`。独立连接各自管理一个实例时，再加入会话标识。避免两个连接互相清除对方的实例。内存里只保留重建所需的身份、原生进展、等待项、最近结果和更新时间。状态归约、完成度判定和 Session 聚合交给 Monitor Core。

| 消息 | 触发条件与载荷 |
| --- | --- |
| `adapter.hello` | 每次建连的首帧，填 `connection_mode: "persistent"` 和 `adapter_epoch`。同一观察者重连保留代际，代内所有帧的 `seq` 严格递增。重启或重载后序号重新计数时换新代际。可用 `default_blind_spots` 声明持续缺口。 |
| `adapter.sync_start` | 填 `sync_id`、`reason`、`scope`。启动用 `bootstrap`，重连用 `reconnect`，重新核对用 `resync`。覆盖该来源全部实例时用 `full`，仅掌握部分时用 `partial`。 |
| `state.snapshot` | 为每个活跃实例上报 `primary_state`、`lifecycle`、已知 `reason` 和批次 `sync_id`，按能力补齐进程、拓扑和等待信息。`occurred_at` 用原生状态最后更新时间，缺失时用扫描开始时间。 |
| `adapter.sync_end` | 带回相同的三个批次字段，可附 `snapshot_count`。仅完整的 `full` 批次核对同源缺失实例，失败或中断的全量同步跳过结束帧。 |
| `adapter.heartbeat` | 默认每条连接 10 秒一次，租约默认 30 秒。共享连接及时移除已释放会话，离线期间漏掉退出时优先补报确切终态，否则用全量同步核对。 |
| `adapter.bye` | 连接正常关闭前尽力发送。`session_shutdown` 幂等清理所属资源，共享连接在最后一个成员离开时关闭。 |

- **中途接入。** 回放各实例最新快照，跳过过时事件和历史完成通知。结合内存记录、`ctx.isIdle()` 和 `ctx.hasPendingMessages()` 区分执行、压缩和等待。排队消息只表示还有输入待处理。已有 RPC 宿主可用 [`get_state` 结果](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/docs/rpc-commands.md#get_state)补齐 `sessionId`、`isStreaming` 和 `isCompacting`，另查宿主的待答请求表。
- **恢复阻塞。** 只在掌握全部挂起请求时带 `pending_blockers` 全量替换，确认全清才填 `[]`。只见部分请求时省略该字段。直接证据用 `confidence: "authoritative"`，推断用 `"inferred"`。迟到快照按[实时流衔接规则](../04-liveness-bootstrap-and-cutover.md)补齐缺失元数据与拓扑。
- **标明缺口。** `blind_spots` 按实际情况填。缺少审批、登录或信任提示时用 `approval_state`，缺提问用 `user_question`，缺瞬时重试或回合边界用 `transient_retry`、`turn_boundary`，缺协作关系、后台任务或可靠探活时分别用 `subagent_topology`、`background_tasks`、`process_liveness`。`pi --no-extensions` 或自定义 SDK 加载器完全缺少可归属的活体信号时跳过建档和聚合。仅凭会话 JSONL 末条记录无法恢复实时状态。
- **保持写入非阻塞。** 单帧含换行最多 64 KiB。内存队列默认最多 256 条或 1 MiB，满时优先丢弃旧进展，保留各实例最新快照。连续写阻塞超过 2 秒时断开，从 250 ms 起指数退避并加随机抖动，上限 5–10 秒，重连后全量同步。

## 区分失联与崩溃

连接意外关闭时，Monitor Core 核对进程指纹和其他活源。确认进程已消失且缺少退出结论时，绑定的活体立即进入 `stale (process_lost)`。共享进程存活只证明宿主仍在。失去全部保活依据时，断连默认宽限 5 秒再进入 `stale (adapter_disconnected)`，心跳租约到期按 `heartbeat_timeout` 处理。长时间运行工具或等待审批时，只要保活有效就保留当前状态。仅对缺少心跳和有效独占指纹的 `working` 使用默认 30 分钟兜底。

pi 退出后，由仍在运行的 Adapter 只读核对 [`crashes.json`](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/crash-log.ts#L125-L152)（默认在 `~/.pi/agent/`）。记录缺少 PID，`sessionFile` 可为空。用已知的会话文件、运行时间区间和进程消失证据唯一匹配本次运行。仅有相同目录、相近时间或多条候选时保留失联。能唯一归属的 `uncaught_exception` 或 `fatal_error` 才补发 `instance.ended(crashed)`，原地转为 `error (runtime_error)`、`lifecycle: "ended"`。

[`terminal_lost`](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L4652-L4672) 表示终端断开。收到正常清理退出证据时按 `exited` 处理，仅证实进程消失时保留 `process_lost`。强杀也可能没有任何记录。实例恢复时用最新活体信号重建当前阻塞，清除失联前的旧请求。

## 回放一次提问和重连

以下为合成帧。`p2` 后用户手动执行 `!pwd`，实例保持待命。`p3` 后出现自动关闭的 `custom` 进度界面，实例保持运行。`p4` 是 Agent 调用的工具。`p5` 确认用户需要回答 `select`，`p6` 的并行读操作保留等待。

```ndjson
{"protocol_version":"1.0","type":"adapter.hello","event_id":"p1","occurred_at":"2026-12-12T01:00:01.000Z","adapter_id":"pi-ext:4200","harness":"pi","source_kind":"extension","seq":1,"payload":{"connection_mode":"persistent","adapter_epoch":"e1","default_blind_spots":["transient_retry"]}}
{"protocol_version":"1.0","type":"instance.started","event_id":"p2","occurred_at":"2026-12-12T01:00:02.000Z","adapter_id":"pi-ext:4200","harness":"pi","source_kind":"extension","seq":2,"instance_id":"pi:4200:main","payload":{"process":{"pid":4200,"started_at":"2026-12-12T01:00:00.000Z","shared":true}}}
{"protocol_version":"1.0","type":"turn.started","event_id":"p3","occurred_at":"2026-12-12T01:00:03.000Z","adapter_id":"pi-ext:4200","harness":"pi","source_kind":"extension","seq":3,"instance_id":"pi:4200:main","payload":{"turn_id":"r1"}}
{"protocol_version":"1.0","type":"turn.activity","event_id":"p4","occurred_at":"2026-12-12T01:00:04.000Z","adapter_id":"pi-ext:4200","harness":"pi","source_kind":"extension","seq":4,"instance_id":"pi:4200:main","payload":{"turn_id":"r1","tool_name":"bash"}}
{"protocol_version":"1.0","type":"hitl.requested","event_id":"p5","occurred_at":"2026-12-12T01:00:05.000Z","adapter_id":"pi-ext:4200","harness":"pi","source_kind":"extension","seq":5,"instance_id":"pi:4200:main","payload":{"kind":"user_question","blocker_id":"e1-q1"}}
{"protocol_version":"1.0","type":"turn.activity","event_id":"p6","occurred_at":"2026-12-12T01:00:06.000Z","adapter_id":"pi-ext:4200","harness":"pi","source_kind":"extension","seq":6,"instance_id":"pi:4200:main","payload":{"turn_id":"r1","tool_name":"read"}}
```

随后连接断开，观察者在宽限内重连。此例已知全部阻塞，`p9` 用同一标识恢复提问，时间取最近一次观测更新。`p11` 只知道界面已关闭，回合继续执行。一次底层 `agent_end` 后 pi 自动重试并成功，直到 `agent_settled` 才发送 `p12`，落入 `finished (turn_completed)`。

```ndjson
{"protocol_version":"1.0","type":"adapter.hello","event_id":"p7","occurred_at":"2026-12-12T01:00:07.000Z","adapter_id":"pi-ext:4200","harness":"pi","source_kind":"extension","seq":7,"payload":{"connection_mode":"persistent","adapter_epoch":"e1","default_blind_spots":["transient_retry"]}}
{"protocol_version":"1.0","type":"adapter.sync_start","event_id":"p8","occurred_at":"2026-12-12T01:00:08.000Z","adapter_id":"pi-ext:4200","harness":"pi","source_kind":"extension","seq":8,"payload":{"sync_id":"b2","reason":"reconnect","scope":"full"}}
{"protocol_version":"1.0","type":"state.snapshot","event_id":"p9","occurred_at":"2026-12-12T01:00:06.000Z","adapter_id":"pi-ext:4200","harness":"pi","source_kind":"extension","seq":9,"instance_id":"pi:4200:main","payload":{"sync_id":"b2","primary_state":"waiting_input","reason":"user_question","lifecycle":"alive","pending_blockers":[{"kind":"user_question","blocker_id":"e1-q1"}],"process":{"pid":4200,"started_at":"2026-12-12T01:00:00.000Z","shared":true}}}
{"protocol_version":"1.0","type":"adapter.sync_end","event_id":"p10","occurred_at":"2026-12-12T01:00:10.000Z","adapter_id":"pi-ext:4200","harness":"pi","source_kind":"extension","seq":10,"payload":{"sync_id":"b2","reason":"reconnect","scope":"full","snapshot_count":1}}
{"protocol_version":"1.0","type":"hitl.resolved","event_id":"p11","occurred_at":"2026-12-12T01:00:11.000Z","adapter_id":"pi-ext:4200","harness":"pi","source_kind":"extension","seq":11,"instance_id":"pi:4200:main","payload":{"blocker_id":"e1-q1","resolution":"unknown"}}
{"protocol_version":"1.0","type":"turn.ended","event_id":"p12","occurred_at":"2026-12-12T01:00:12.000Z","adapter_id":"pi-ext:4200","harness":"pi","source_kind":"extension","seq":12,"instance_id":"pi:4200:main","payload":{"turn_id":"r1","skip_classifier":true}}
```

开发时用真实客户端核对扩展重载、共享进程释放、RPC 超时、跨来源去重和断连时最后一帧的送达情况。各版本的兼容方式与监听实现按实测确定。
