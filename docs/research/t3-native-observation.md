# 从 T3 的原生接入改进四端观测

**已修复 Codex V2 子代理归组、Claude 嵌套代理恢复和 SDK 中断，以及 agy 的 ACP 子代理追踪。** Codex 直接使用创建事件，Claude 结合原生 Hook 和子代理日志，agy 结合宿主镜像和 SQLite 的直接父 ID。pi 官方扩展的并行进度仍缺少子会话 ID。下文保留修复前的实验结果，便于复现。

四端都沿用[单向观测协议](../spec/05-local-transport-uds-ndjson.md)。原客户端处理提问和审批，Adapter 记录请求、归属和解除。借鉴 T3 的原生事件映射即可。T3 跨客户端委派由工作台维护，[原生子代理和委派任务](https://t3.codes/docs/subagents)分开讨论，本次只研究前者。

## 核对范围

2026-12-14，Adapter 基线 `759c800`。本机版本为 Codex 0.177.3、Claude Code 2.1.346、pi 1.10.0、agy 1.5.25。T3 Code Beta 0.1.16 的本机证据来自 `/Applications/T3 Code (Beta).app/Contents/Resources/app.asar` 内的 `apps/server/dist/`。下文 S 指 `server-CEv32-zf.mjs`，R 指 `runtimeLayer-BeCQm5lQ.mjs`，数字为行号。其他构建可按函数名和事件名查找。

| 客户端 | T3 作为宿主使用的接口 | 保留原客户端时可用的信号 |
| --- | --- | --- |
| Codex | App Server 双向请求 | [Hook、写锁与磁盘](../usage/codex.md)，宿主镜像可补每笔请求 |
| agy | ACP | [Hook 和状态栏](../usage/agy.md)，ACP 宿主可补请求和父子关系 |
| Claude Code | Agent SDK | [Settings Hooks 与活跃会话扫描](../usage/claude.md)，SDK 回调由宿主掌握 |
| pi | RPC | [只读扩展](../usage/pi.md)，宿主可补逐项响应和子会话 ID |

四端均运行本机客户端。前期实验用本地模拟模型控制 Codex、Claude 和 pi 的事件时序，agy 用真实模型对照提问与审批。修复后四端均用真实模型验收，另用本地 HTTP 服务复现指定故障。以下实验使用临时工作目录和独立会话。

## 核对四端常见场景

2026-12-14，在 macOS 上启动 `serve`，按下表接入真实客户端。每端都完成了一轮普通对话，分别允许和拒绝了一次操作，中断后在同一会话继续对话。允许和拒绝两条路径都恢复了工作状态，回合结束时待处理请求数为 0。Codex 执行 `pwd`，Claude Code 和 agy 执行 `printf AM_PROBE`，pi 的测试扩展调用原生选项框和确认框。

| 客户端与接入方式 | 提问与中断 | 等待期间重启 Monitor | 强制结束测试进程 |
| --- | --- | --- | --- |
| Codex App Server + `mirror codex` | 可选问题保持 `working`，通过 `turn/steer` 回答。用 `turn/interrupt` 中断 | 子代理命令审批恢复，保留原请求 ID 和父子关系 | 工作中结束 App Server，关闭镜像输入，进入 `stale/adapter_disconnected` |
| Claude Code Hook + `scan claude` | 回答 `AskUserQuestion`。终端按 Esc 后为 `idle/user_interrupted` | 扫描恢复 `waiting_input/user_question`，缺少原请求 ID，回答后正常完成 | 扫描确认进程后，在工作中结束客户端，进入 `stale/process_lost` |
| agy ACP + `mirror agy` | 表单选择 Amber，用 `session/cancel` 中断 | 表单恢复，保留原请求 ID | 等待表单时结束 agy，关闭镜像输入，进入 `stale/adapter_disconnected` |
| pi RPC + 只读扩展 | 选项框选择 Amber，用 `abort` 中断 | 选项框恢复，保留原请求 ID | 确认框打开时结束 pi，进入 `stale/process_lost` |

上述重启只重启 `serve`。镜像和 pi 扩展仍在运行，可重新发送当前快照。Claude 的短命 Hook 依靠宿主事件和扫描恢复。失联时 `stale` 保留最后一次观测的等待信息，见[状态模型](../spec/01-state-model-and-reducer.md)。

- **Codex** 的真实模型两次发出可选异步问题。强制回答的 `item/tool/requestUserInput` 由本地模拟模型验证，真实审批另有独立证据。
- **Claude Code** 终端的 `Interrupt` 带 `source=user, via=terminal, reason=stop`。SDK 中断的区别是 `via=client`。修复前 Hook 跳过了这类中断，执行中和等待审批时分别残留 `working` 和 `waiting_input`。修复后两种路径都能直接恢复。同步 Hook 偶尔在模块加载后就耗尽预算，持续观测优先使用异步 Hook，并可同时运行 `watch claude`。
- **agy** 的 `invoke_subagent` 调用成功，独立 ACP 目录的 SQLite 索引中存在直接父子关系。分别省略和提供 `clientCapabilities.subagents`，两种情况下都只收到主会话事件。核对后一轮的工具调用与结果，均未包含索引里的子会话 ID。修复后[镜像按父会话核对本轮的索引变化](../usage/agy.md#追踪独立-acp-目录里的子代理)。
- **pi** 使用本机配置的 `codex/gpt-6.3-astra` 和官方 subagent 示例，两项并行任务均完成。结果缺少子会话 ID、代理 ID 和 PID，独立追踪仍需宿主提供身份。

### 区分本地故障模拟与自动化测试

真实客户端连接本地临时 HTTP 服务，使用隔离配置。下表记录注入的故障和实际输出，未触发线上限流。

| 客户端 | 本地服务响应 | Monitor 结果 |
| --- | --- | --- |
| Codex | HTTP 400，App Server 返回 `codexErrorInfo: other` | 回合 `failed`，实例 `error/unknown` |
| Claude Code | HTTP 400，触发 `StopFailure` | 会话存活时为 `error/api_error`，关闭输入后为 `finished/exited` |
| pi | 连续两次 HTTP 429，允许重试一次 | 重试耗尽后为 `error/api_error` |
| pi 同一会话下一轮 | HTTP 503 后返回 200 | 重试成功，恢复 `finished/turn_completed` |

Node.js 24.19.0 和 26.7.0 各通过 268 项全量测试，其中包含 39 项一致性测试。并发审批、旧事件晚到、同步中断、写入阻塞、超大帧和分类超时有自动化用例。agy 的上游 HTTP 故障、四端线上配额耗尽及 Linux 实机运行仍待验收。

## 修复后的真实会话验收

2026-12-14，使用仓库中的 `bin/agent-monitor.js` 和独立 Unix socket。验收程序启动真实客户端，转发宿主消息并核对 `serve` 输出。子代理由模型通过客户端原生工具调度。

| 客户端 | 操作 | 实测结果 |
| --- | --- | --- |
| agy 1.5.25，`gemini-4-neon-low` | 用独立数据目录启动 ACP，设置 `AGENT_MONITOR_AGY_DATA_DIR`，要求 `invoke_subagent` 创建一个回复 READY 的子代理。分别在子代理执行中和结束后重启 `serve`。 | 两轮均未收到 `subagent_update`。镜像均恢复 1 个会话、2 个实例，直接父 ID 与索引相符。子代理先完成，父会话随后完成。重启后两个实例关系和状态均恢复。 |
| agy 1.5.25 | 子代理执行中发送 `session/cancel`，再提交一轮普通对话。 | 父会话先进入 `idle/user_interrupted`。子代理仍运行时整组保持工作中，索引确认子代理空闲后整组转为空闲。下一轮正常完成。 |
| Claude Code 2.1.346，客户端报告 `codex/gpt-6.3-astra` | 用双向流式 JSON 协议依次中断生成和 Bash 审批，随后提交新提示。另开交互终端测试 Esc。全程只启用 Hook。 | 异步 Hook 下三次中断均进入 `idle/user_interrupted`，待处理请求清零，下一轮正常完成。同步 Hook 另跑通一次生成中断和续聊，其他试次有启动或审批事件超时丢失。 |
| Codex 0.177.3，`gpt-6.3-astra` | 启用 `multi_agent_v2`，通过 `mirror codex` 转发 App Server 消息。父回合先结束，子代理申请执行 `pwd`。保持请求挂起，重启 `serve`，再由宿主拒绝。 | 重启前后均为 1 个会话、2 个实例。主实例为 `finished`，整组为 `waiting_input`，只有子代理待审批，阻塞 ID 保持一致。拒绝后两个回合完成，整组为 `finished`，待关注列表清空。全程未补发 `thread/read`。 |
| Claude Code 2.1.346，客户端报告 `codex/gpt-6.3-astra` | 通过 `--agents` 定义 branch 和 leaf，主会话调用 branch，branch 再调用 leaf。确认两层子代理在运行后才启动 `serve`，执行一次 `scan claude`。第二轮同时配置结束相关 Hook。 | 两轮均一次恢复 3 个实例。父子关系逐项与原生元数据一致，整组为 `working`。第二轮两个子任务和主会话退出后，3 个实例均为 `finished / ended`，待关注列表为空。 |

Claude Code 使用本机现有模型路由。独立登录尝试遇到 OAuth 过期，用户配置中的自动审批服务返回 HTTP 404。嵌套子代理的两轮测试均在测试进程中指定 `manual` 模式，工具范围限于 `Agent`，只预先允许调用 branch 和 leaf。验收覆盖 Claude Code 的调度、日志、Hook 和扫描行为，未验证 Anthropic 直连模型。

## Codex 补齐子代理活动

- **T3** 作为 [App Server](https://developers.openai.com/codex/app-server/) 客户端处理命令、文件、权限三类审批，以及 `item/tool/requestUserInput` 和 MCP 表单。除 `collabAgentToolCall.spawnAgent` 的接收线程列表，还按 `subAgentActivity.agentThreadId` 跟踪开始、再次交互、完成和中断（S660–661，搜索 `handleServerRequest`、`agentThreadId`）。[0.177.3 的 ThreadItem](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/app-server-protocol/schema/typescript/v2/ThreadItem.ts#L138-L150) 已声明该字段。
- **基线覆盖**。[mirror codex](../usage/codex.md) 需已有宿主复制消息。[请求解析](../../src/adapters/codex/daemon.js#L4-L26)区分阻塞和可选提问，结合状态标志及 `serverRequest/resolved` 收束。[工具解析](../../src/adapters/codex/daemon.js#L206-L241)识别派生、等待和关闭，基线版本将 `subAgentActivity` 记为普通活动。[磁盘扫描](../../src/adapters/codex/scan.js#L136-L166)可恢复父边，逐项人工请求仍需实时证据。

### 比较宿主和旁路连接

1. 将 `HOME`、`CODEX_HOME` 和工作目录设到临时目录。启动 `codex app-server --listen unix://<临时目录>/s`，模型指向回环地址的 Responses API 模拟服务，按场景发出工具调用和结束消息。回合由测试宿主发起，问题由它回答，命令审批一律拒绝，观察者从未应答。默认模式提问需打开 `features.default_mode_request_user_input`。
2. 分别在创建主线程前、主线程已创建且回合尚未启动时、请求已挂起时加入三个观察者。初始化均带 `experimentalApi: true`、`requiredHumanApproval: false`。首个观察者仅监听，后两个调用 `thread/loaded/list` 和 `thread/read(includeTurns:false)`。全程未调用 `thread/resume`。
3. 将宿主消息副本交给 `createDaemonObserver()`，最后加入的连接用 `createDaemonObserver({ complete: false })`。通过独立 Unix socket 将后者的快照送入 [MonitorCore](../../src/core.js)，核对会话状态和 `attention_instances`。

| 模拟模型触发的动作 | 宿主镜像的判定 | 请求挂起时新连接的判定 |
| --- | --- | --- |
| 主线程请求命令审批 | `waiting_input / permission_approval`，一笔阻塞 | `waitingOnApproval`，等待原因 `unknown` |
| Plan 模式提问 | `isBlocking: true`，一笔 `user_question` | `waitingOnUserInput`，推断等待 |
| Default 模式可选提问 | `isBlocking: false`，`working`，零笔阻塞 | 同样为 `waitingOnUserInput`，推断等待 |
| 子代理请求命令审批 | 主回合已完成，子代理等待审批 | 主线程 `idle`，读子线程后整组 `waiting_input`，待关注 ID 为子线程 |

**状态标记的精度有限。** 前三组只有宿主收到逐条请求。两种问题在该时点调用 `thread/turns/list(limit:1, itemsView:"full")` 都只读到 `userMessage`。因此保留[现有推断规则](../spec/adapters/codex.md#从当前状态接入)，提示用户时区分可能需要输入和确认阻塞。[T3 的异步提问说明](https://t3.codes/docs/providers-codex)也明确用户可以稍后作答。

**独立连接可能进入请求通道。** 新建子代理时，宿主和前两个观察者都收到了同一子线程的命令审批。最后接入的观察者只读到状态。主动断开前两个观察者后，审批仍在等待，宿主拒绝后收到 `serverRequest/resolved`。本实验只验证这条断开路径，空闲卸载和其他版本仍需验证。结合 [App Server 请求分发](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/app-server/src/outgoing_message.rs)和[接入约束](../spec/adapters/codex.md)，建议继续优先使用宿主镜像。独立连接只适用于已开放共享端点的场景，必须禁止自动回复，包括 JSON-RPC 方法未知错误。

**空闲卸载对照**。每组用独立 Unix socket 启动 App Server，设置 `thread_unload_delay_secs=1`。宿主用 `thread/start` 建普通线程并确认已载入。分别测试只有宿主、提前连接观察者、创建线程后连接观察者。后两组观察者调用一次列表和读取并保持连接。关闭宿主后等 4.2 秒再查列表，三组中线程均已卸载。重复两轮结果相同。这个结果只覆盖未开始回合的普通线程，子代理自动订阅和持续轮询对卸载的影响仍待验证。

### 复现两种子代理事件

模拟父任务调用 `spawn_agent`，子任务请求执行 `pwd` 并要求审批，宿主拒绝。两次都通过 `thread/read` 独立核对直接父线程。

- **默认配置**。宿主收到 `collabAgentToolCall.spawnAgent`，镜像从 `receiverThreadIds` 建立明确父边。
- **开启 `features.multi_agent_v2`**。使用 `collaboration.spawn_agent`，传入 `task_name`、`message` 和 `fork_turns: "none"`。宿主收到 `subAgentActivity`，`kind: started` 和 `kind: completed` 各有一对 `item/started`、`item/completed`。基线镜像对这组实时消息生成的子实例快照缺少父边。中途接入读取 `parentThreadId` 后，Core 正确聚合两个实例。本次只验证一层派生，深层调用的直接父边仍需单独核实。

**真实模型复核**。通过 `codex app-server --stdio` 运行 `gpt-6.3-astra`，启用 V2。要求只创建一个回复 READY 的子代理并等待结束。将双向消息传给 `createDaemonObserver()`。启动和完成各出现一对 `subAgentActivity`，等待仍使用 `collabAgentToolCall.wait`。两条线程均已完成时，镜像缓存内子实例仍缺少父 ID。宿主补发 `thread/read(includeTurns:false)` 后，`parentThreadId` 和 `source.subAgent.thread_spawn.parent_thread_id` 均指向主线程，缓存建立 `explicit` 关联。读取由实验宿主执行，日常被动镜像只消费已有消息副本。

**修复后复测**。Codex 0.177.3 的[创建逻辑](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/core/src/tools/handlers/multi_agents_v2/spawn.rs#L130-L181)在成功派生后由调用线程报告 `kind: started`，其中的 `agentThreadId` 就是新建线程。镜像据此直接关联父子线程，并对同一次派生去重。隔离运行 App Server 和本地模拟模型，让父回合先结束、子代理等待审批。全程只收到一条 `topology.linked`。实时事件和重连快照分别经 Unix socket 送入两个 Monitor Core，均得到一个会话、两个实例，待关注列表只有子代理。宿主拒绝后，会话恢复为 `finished`。参见[回归用例](../../test/codex.test.js#L297)。

## agy 先核对宿主是否支持表单

- **T3** 用 `acp --gemini-dir … --app-data-dir antigravity-acp` 启动独立进程，接管标准输入输出上的 JSON-RPC。见 S432 `buildAntigravityAcpSpawnInput`、S644 和本机 `agy acp --help`。除 [表单提问](https://agentclientprotocol.com/protocol/v1/elicitation)，T3 还检查 [session/request_permission](https://agentclientprotocol.com/protocol/v1/tool-calls) 的 `toolCall.toolCallId`。前缀为 `interaction_`、选项非空且每个 `optionId` 非空且唯一时，显示单选题并回传选项 ID（S419–420、R5465）。这是 T3 针对 agy 的判据。
- **现有覆盖**。[ACP 镜像](../../src/adapters/agy/acp.js#L84-L110)将权限请求统一记为审批，另处理表单、URL 和 [subagent_update](../../src/adapters/agy/acp.js#L133-L173)。普通 CLI 可配置 [Hook 和状态栏](../../src/adapters/agy.js#L51-L96)，`ask_question` 提供推断，[tool_confirmation_pending](https://antigravity.google/docs/cli/statusline.md) 提供审批状态。[只读扫描](../../src/adapters/agy/scan.js#L81-L84)从 `parent_conversation_id` 建父子关系。T3 还读取自己目录的 `swarm/members.json` 和 `logs/transcript.jsonl`（S426–430），普通 CLI 的默认目录为 `antigravity-cli`。
- **合成回放**。给 `createAcpObserver()` 输入 `session/request_permission`，选项依次为 `allow_once` 和 `reject_once`，再用原 RPC ID 选第一项。`interaction_1` 和普通 `call_2` 在两个选项 ID 各异时都得到 `permission_approval → approved`。使用重复 ID 的 `interaction_3` 得到 `permission_approval → denied`，后一个选项覆盖了前一个。重复 ID 样本只用于确认判断边界。

### 用真实 ACP 会话对照四种结果

用 `agy acp` 和临时 `--gemini-dir` 启动，选择 `gemini-4-neon-low`。每次新建独立会话，初始化时切换 `clientCapabilities.elicitation.form`，将请求和响应原样送进 `createAcpObserver()`。单选题要求模型用 `ask_question` 询问颜色，选项固定为 Amber 和 Blue。审批要求执行 `printf AM_PROBE`，宿主一律拒绝。

| 宿主行为 | 客户端实际发送的事件 | 当前 Adapter 的结果 |
| --- | --- | --- |
| 声明表单能力，选择 Amber | `elicitation/create`，`mode=form`，`oneOf` 两个选项。回传选项值，模型回复 Amber | `user_question → answered`，解除同一笔阻塞，剩余 0 |
| 声明表单能力，取消 | 表单响应 `action=cancel` | `user_question → dismissed` |
| 省略表单能力 | 工具状态到 `pending` 后输出带两个选项的聊天文本，回合结束 | 未收到逐项请求，未登记人工阻塞 |
| 拒绝普通命令 | `session/request_permission`，类型 `execute`，选项 `allow_once` 和 `reject_once` | `permission_approval → denied`，解除同一笔阻塞，剩余 0 |

选择和拒绝两组额外指定了 T3 使用的 `--app-data-dir antigravity-acp`。本次单选题均未触发 `interaction_`。**先保留当前分类**，宿主优先声明表单能力。将来拿到真正以权限请求发送单选题的样本后，再考虑增加前缀判断。

## Claude Code 用工具调用 ID 校验父子关系

- **T3** 通过 Claude Agent SDK 的 `query` 启动 Claude，使用 [canUseTool](https://code.claude.com/docs/en/agent-sdk/user-input) 分流 `AskUserQuestion` 和审批，另接 `onElicitation`（R7908–7909、7927–7928）。用 [task_started / task_notification](https://code.claude.com/docs/en/agent-sdk/typescript) 的 `task_id` 配对并过滤其他后台任务，再用 `getSubagentMessages` 首条消息的 `parent_tool_use_id` 找发起调用（R7908、7925–7927）。
- **现有覆盖与验证**。[Hooks](https://code.claude.com/docs/en/hooks) 已接入 [PermissionRequest、AskUserQuestion、SubagentStart/Stop 和 Agent 返回的 agentId](../../src/adapters/claude.js#L47-L135)。[只读扫描](../../src/adapters/claude/scan.js#L9-L18)用 `waitingFor` 判等待类别，[子代理扫描](../../src/adapters/claude/scan.js#L129-L203)匹配元数据 `toolUseId` 和根会话调用。SDK 的逐项决策需原宿主提供。
- **三层调用实测**。用 `claude -p --output-format stream-json --verbose` 注册 branch、leaf 两个本地代理。模拟模型依次发出两次前台 `Agent` 调用，形成主线程 → branch → leaf。两次 `SubagentStart` 均缺直接父 ID。在 leaf 模型请求仍挂起时，两份 `agent-*.meta.json` 已落盘，leaf 的 `parentAgentId` 精确指向 branch。基线版本此时运行 `scan()` 仅恢复主线程和 branch。调用返回后，两次 `PostToolUse(Agent)` 由现有 Hook 正确补齐两条父子关系。
- **修复后复测**。在相同的挂起位置调用 `scan()`，现在可同时恢复主会话、branch 和 leaf。leaf 保留原生实例 ID，直接父节点指向 branch。子代理日志没有根会话的 `turnOrigin`，因此扫描以派生该父代理的调用时间为起点，按 `parentAgentId` 和 `toolUseId` 核对归属。[回归用例](../../test/claude.test.js#L577)还验证了旧调用和父代理未知的记录会被跳过。

## pi 区分界面请求和实际人工等待

- **T3** 启动 `pi --mode rpc`，可附加 `--extension`（R6969）。按 [RPC 界面协议](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/docs/rpc-extension-ui.md)配对请求和响应。缓存命中的部分请求自动回答，其余 `confirm` 默认按审批，`select/input/editor` 按提问（S770、772）。T3 从 `subagent` 工具的 `details.results[]` 读取任务与进度，也处理 `subagent-async` 组件（S768、770）。[官方扩展示例](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/examples/extensions/subagent/index.ts)展示了此类工具返回结构。
- **现有覆盖与验证**。[Extension](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/extensions/runner.ts#L555-L595) 可观察外层弹窗开闭。[Prompts](../../src/adapters/pi/prompts.js#L60-L105) 已接受宿主标记的 `human: true` 和完整待答表，[observer](../../src/adapters/pi/observer.js#L350-L387) 接收明确父边。逐项自动应答需宿主甄别，磁盘回放缺少当前待答表。只有任务序号时仅展示进度，拿到[独立实例身份](../usage/pi.md)再关联。
- **并行实测**。以 `pi --mode json -p --no-session` 加载官方 subagent 示例。模型返回一个包含两项任务的工具调用，二者使用同一代理名。两个独立 pi 子进程各自请求了一次本地模型。工具输出依次出现 `running/pending`、`running/running`、单项完成、两项完成。检查 `details.results[]` 的每项顶层字段均缺少 PID、会话 ID 和代理实例 ID。按任务槽位可以统计进度，无法据此唯一关联已观测到的进程。此结论只覆盖该示例的并行模式。
