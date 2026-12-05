# Agent Monitor

跨 Harness AI Coding Agent 单向只读观测与状态机适配协议的统一领域词表，用于约束多端运行态翻译、状态归约与多 Agent 聚合的共同语言。

## Language

### Core Concepts

**Harness**:
被观测的 AI Coding Agent 运行时宿主或工具形态（v1 覆盖 `claude`、`codex`、`agy`、`pi`），本身独立运行且不由协议托管。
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

### Primary States

**idle**:
**Agent Instance** 仍存活、当前无活跃执行回合、未被人类阻塞，且尚未进入本轮完成态的待命状态（涵盖初始空会话、用户主动中断、暂歇等待异步后台任务或等待队友唤醒）。
_Avoid_: ready, standing by, free

**working**:
**Agent Instance** 正在自主推进工作而无需人类介入的状态，涵盖常规推理与工具执行、限流重试、上下文压缩、同步等待子代理以及 **Turn-End Classifier** 同步判定窗口期。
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
