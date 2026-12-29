# Agent Monitor

跨 Harness AI Agent 单向只读观测与状态机适配协议的统一领域词表，用于约束多端运行态翻译、状态归约与多 Agent 聚合的共同语言。

## Language

### Core Concepts

**Harness**:
被观测的 AI Agent 工具或运行形态（如 `claude`、`codex`、`agy`、`pi`、`dsh`、`dsh-desktop`、`openclaw` 和 `hermes` 等），本身独立运行且不由协议托管。
_Avoid_: CLI, runtime, backend, agent tool

**Agent Instance**:
在某个 **Harness** 内独立维护运行生命周期与状态机的单个 Agent 执行单元，可为主会话、子代理或同级协作团队成员。
_Avoid_: process, tab, worker, bot, thread

**Primary State**:
描述单个 **Agent Instance** 当前最高层运行语义的六态规范集合（**idle**、**working**、**waiting_input**、**finished**、**error**、**stale**），用于统一状态展示与多 Agent 聚合。
_Avoid_: status, phase, top-level state

**State Reason**:
附属于某个 **Primary State** 的二层规范子原因枚举，用于补充该状态的细分语义；当特定 **Harness** 存在观测盲区时允许省略或回落为 `unknown`。
_Avoid_: sub-state, detail, cause, subtype

**Hard Signal**:
来自 **Harness** 原生生命周期事件、本地持久化状态或进程存活探活的确定性观测事实，不依赖自然语言语义推断。
_Avoid_: raw event, native hook, direct signal

**Turn-End Classifier**:
在原生执行回合收束时同步判定该回合属于工作完成（**finished**）还是等待用户回复（**waiting_input**）的可选语义判定组件；协议本身保持模型无关。
_Avoid_: LLM judge, post-classifier, summary model

**Adapter**:
贴近特定 **Harness** 的轻量观测翻译组件，负责将原生信号转换为标准的 **Semantic Event** 与 **State Snapshot**，不各自维护完整规范状态机。
_Avoid_: collector, plugin, driver, bridge

**Monitor Core**:
接收来自各 **Adapter** 的观测消息，并为每个 **Agent Instance** 执行唯一规范状态归约的中心处理层。
_Avoid_: server, daemon, hub, controller

**Semantic Event**:
由 **Adapter** 上报的标准化单实例生命周期原语消息，作为驱动 **Monitor Core** 状态迁移的主要输入。
_Avoid_: raw event, hook payload, notification

**State Snapshot**:
描述某个 **Agent Instance** 在某一时刻已知运行态的全量观测快照，用于中途接入重建、失联恢复与跨主态纠偏。
_Avoid_: status dump, poll result, full state

**Pending Blocker**:
单个 **Agent Instance** 当前尚未解除的人类阻塞项（如待批权限或待答提问），用于在并发执行场景下界定 **waiting_input** 的持续边界。
_Avoid_: pending request, lock, prompt

### Multi-Agent Topology

**Session**:
顶层观测分组与状态聚合单元，对应单个独立交互会话、父子派生树或同级协作组；与目录级工作区及操作系统进程边界正交，分叉产生的新交互会话独立成为新的 **Session**。
_Avoid_: workspace, project, conversation, run, process group

**Root Instance**:
某个 **Session** 内作为会话入口或主导协调者的顶级 **Agent Instance**，负责锚定该 **Session** 并在全员静默收束时裁决 **finished** 与 **idle**；无主对等协作场景下可缺省。
_Avoid_: main agent, master, parent, lead, coordinator

**Collaboration Group**:
同一个 **Session** 内以同级对等或共享消息板方式协作的多个 **Agent Instance** 逻辑集合，用于归属无直接父子派生关系的团队成员。
_Avoid_: team, swarm, crew, cluster, room

**Auxiliary Instance**:
保留在 **Session** 拓扑中供展开检查、但默认不参与顶层状态聚合的编排辅助角色 **Agent Instance**（如摘要播报或巡检监控节点），仅在自身进入 **waiting_input** 时例外向上冒泡。
_Avoid_: system agent, helper, daemon agent, narrator, monitor

**Aggregated State**:
**Monitor Core** 基于某个 **Session** 内全部参与聚合的 **Agent Instance** 状态，按确定性优先级规则折算出的唯一顶层 **Primary State** 及其轻量健康摘要。
_Avoid_: session status, rolled-up state, summary state, overall status

### Local Transport

**Ingest Endpoint**:
本机同一用户下由 **Monitor Core** 独占监听的唯一单向接入端点，按 N-to-1 拓扑承接所有 **Adapter** 上报的观测消息。
_Avoid_: server port, socket URL, collector address, broker

**Ephemeral Adapter**:
随单次原生事件短暂启动、无握手即发即退的 **Adapter** 运行形态；传输失败时静默丢弃而不阻塞 **Harness**，其连接正常关闭不表达失联语义。
_Avoid_: hook script, one-shot sender, short-lived command

**Persistent Adapter**:
与观测周期共存、维持长连接持续上报的 **Adapter** 运行形态；断连重连后主动补发活跃 **Agent Instance** 的最新 **State Snapshot**，其非预期连接断开可作为即时失联线索。
_Avoid_: daemon adapter, long-lived watcher, background plugin, bridge process

### Liveness & Recovery

**Process Fingerprint**:
由 **Adapter** 随观测消息附带并绑定至具体 **Agent Instance** 的本机操作系统进程身份凭证（包含进程号、进程启动时间及是否多实例共享进程标记），用于 **Monitor Core** 执行防进程号复用的非破坏性存活核验。
_Avoid_: PID, process handle, proc info

**Adapter Heartbeat**:
由 **Persistent Adapter** 按连接周期发送的轻量保活消息，用于在合法业务静默期间续租该连接所观测的全部活跃 **Agent Instance**，取代按实例重复上报心跳。
_Avoid_: keepalive, ping, instance heartbeat

**Liveness Lease**:
**Monitor Core** 为观测链路维护的存活有效期，用于严格区分“观测通道或进程仍存活但合法业务静默”与“观测失联触发 **stale**”。
_Avoid_: inactivity timeout, idle timer, TTL

**Sync Batch**:
由 **Adapter** 在冷启动引导或断连重连期间显式界定起止的一组连续 **State Snapshot** 上报区间，用于声明全量或局部对账边界与冷启动拓扑收敛范围。
_Avoid_: snapshot dump, bootstrap stream, resync window

**Observability Blind Spot**:
受特定 **Harness** 原生能力或接入形态限制、当前 **Adapter** 无法直接观测的运行态维度声明，用于在维持统一 **Primary State** 稳定的前提下向消费方诚实传达观测完整度。
_Avoid_: missing feature, low confidence, partial mode

### Protocol Contract

**Protocol Envelope**:
每条上行观测消息共享的固定顶层结构，承载协议版本、去重标识、来源权威与作用域分流（以 `instance_id` 存在性区分连接级与实例级消息），并将业务语义隔离于 `payload` 对象中。
_Avoid_: wrapper, header, packet, outer object

**Canonical Read Model**:
由 **Monitor Core** 归约产出、与传输层无关的标准只读状态视图（含单 **Agent Instance** 视图与顶层 **Session** 聚合视图），供下游消费方直接展示并作为一致性断言基准。
_Avoid_: output DTO, UI state, view model, projection

**Conformance Vector**:
语言无关的声明式协议一致性测试用例，通过输入帧序列与虚拟时钟/探活激励验证 **Monitor Core** 状态归约、**Aggregated State** 计算及 JSON Schema 校验结果。
_Avoid_: fixture, mock test, golden file, unit test

### Primary States

**idle**:
**Agent Instance** 仍存活、当前无活跃执行回合、未被人类阻塞，且尚未进入本轮完成态的待命状态（涵盖初始空会话、用户主动中断、回合暂歇等待异步子代理回调或协作休眠等待队友唤醒）。
_Avoid_: ready, standing by, free

**working**:
**Agent Instance** 正在自主推进工作而无需人类介入的状态，涵盖常规推理与工具执行、限流重试、上下文压缩、同步等待子代理、等待有限的 `awaited` 非 Agent 后台任务（排除常驻守护进程与周期定时任务）以及 **Turn-End Classifier** 同步判定窗口期。
_Avoid_: busy, active, running, processing

**waiting_input**:
**Agent Instance** 必须由人类操作或回复才能继续推进的阻塞状态，涵盖权限审批、显式提问、登录或信任确认，以及经 **Turn-End Classifier** 识别出的自然语言等待用户响应。
_Avoid_: wait input, blocked, paused, needs attention

**finished**:
**Agent Instance** 当前工作回合已完成或整个实例生命周期已正常/主动结束的完成状态；该状态并非绝对不可逆，用户在交互会话发出新一轮指令或恢复会话时可重新转回 **working**。
_Avoid_: done, completed, exited, closed

**error**:
**Agent Instance** 遭遇明确可证实的执行失败、配额耗尽、系统错误或确凿崩溃的异常状态；对于仍存活的交互式会话，新一轮有效执行开始后可重新恢复至 **working**。
_Avoid_: failed, crashed, broken

**stale**:
在非托管观测前提下，监控侧失去对 **Agent Instance** 的可靠观测信号且缺乏确凿失败证据的状态（涵盖心跳超时、观测通道断开与无正常退出信号的进程异常消失）。
_Avoid_: dead, offline, zombie, lost, disconnected
