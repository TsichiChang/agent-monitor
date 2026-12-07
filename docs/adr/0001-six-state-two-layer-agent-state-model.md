# 采用六态二层模型与同步完成度判定表达 Agent 运行状态

为解决跨 `claude`、`codex`、`agy`、`pi` 四端可观测粒度不对称以及初始四态（`idle / working / wait input / finished`）无法区分失败、非托管失联和自然语言追问的问题，我们决定采用「6 个规范 **Primary State**（`idle` / `working` / `waiting_input` / `finished` / `error` / `stale`）+ 可选规范 **State Reason**」的二层状态模型，其中 `finished` 覆盖本轮工作完成与实例结束且允许重入 `working`，并允许通过可选的同步 **Turn-End Classifier**（目标实现选用 `jev` 模型）在回合收束时精确区分 `finished` 与 `waiting_input`。

## Considered Options

- **维持初始四态扁平模型（`idle / working / wait input / finished`）**：放弃。四端调研证实执行失败（`StopFailure`、`systemError`、配额耗尽）与非托管失联（`SIGKILL`、通道断连）不可静默折叠进 `idle` 或 `finished`，否则会直接误导用户判断。
- **单层大枚举平铺全部细分态**：放弃。四端观测盲区差异显著（如纯 Hook 模式缺工具审批、Pi Extension 缺自动重试事件），单层细枚举会导致跨端状态机抖动且放大多 Agent 聚合复杂度。
- **将 `finished` 严格限定为不可逆实例终态、交互回合完成归入 `idle`**：放弃。日常多终端协作中交互式 TUI 回合结束后通常保持打开，监控面板需要一眼区分「刚完成待验收（`finished`）」与「未开工/被中断/等后台（`idle`）」，且多轮对话与会话 `--resume` 均要求 `finished` 能自然回到 `working`。
- **回合结束先落态再异步修正（异步 Classifier）**：放弃。先落入 `finished` 再由异步模型拉回 `waiting_input` 会制造明显的状态抖动与误报通知；改为在 `working (classifying)` 窗口内同步判定，可保证单次确定性落态。
- **将无报错证据的进程异常消失（`SIGKILL` / 直接关闭终端）归入 `error`**：放弃。OS 层无法可靠区分用户随手关闭终端窗口与 OOM 强杀，归入 `stale (process_lost)` 更忠实于非托管观测事实，仅在拿到确凿失败/崩溃证据时进入 `error`。
- **将等待异步子代理回调的父节点自身标为 `working`**：放弃（经聚合框架一手调研 `#14` 验证）。在 `working > error > stale` 聚合优先级下，父节点伪 `working` 会在子代理崩溃/失联未唤醒父节点时遮蔽告警并卡死活跃态，且 `codex`/`pi` 父实例原生不暴露异步回调依赖；改为单实例落入 `idle (waiting_subagent)`，由活跃子 `Agent Instance` 驱动顶层聚合为 `working`。
- **对 `working (waiting_background)` 施加默认硬性静默超时自动降级**：放弃（经 `#11` 复核修订）。全量测试等合法后台命令运行超过 1 小时属常见场景，硬超时会误杀正常执行态；改为由协议透传后台任务数量及各自启动时间供下游提示时长，并由暴露任务句柄的 **Adapter** 按端主动探活纠偏。

## Consequences

- **六态与规范 `reason` 契约**：所有规范状态与子原因均以本模型为基线；遇到某端观测盲区时，`Primary State` 保持稳定，`State Reason` 允许省略或回落为 `unknown`。
- **`finished` 可重入与存活区分**：`finished` 同时承载「本轮工作已完成（`turn_completed`）」与「实例退出/主动取消（`exited` / `cancelled`）」，并允许通过下一轮指令、`resume` 或协作唤醒回到 `working`；下游 UI 与多 Agent 聚合需结合 `State Reason` 区分「仍存活待下一轮」与「已退出」。
- **同步完成度判定与降级路径**：启用 **Turn-End Classifier** 时，原生回合结束先停留在 `working (classifying)`，判定返回后一次性落入 `finished (turn_completed)` 或 `waiting_input (awaiting_reply)`；未启用判定器、判定超时或判定异常时，直接沿默认纯 **Hard Signal** 路径落入 `finished (turn_completed)`，绝不阻塞状态机或误报 `error`。
- **非人类等待分层契约（经 `#14` 调研修订）**：
  - **保留在 `working`**：限流重试（`retrying`）、上下文压缩（`compacting`）、**同步阻塞型**子代理工具等待（`waiting_subagent`），以及**有限 `awaited` 非 Agent 后台任务**（`waiting_background`，如预期结束并回调的后台构建/测试/脚本）——因无子 **Agent Instance** 托底，必须由本实例撑起 `working`，但强制附加三条护栏：① 显式排除常驻 `dev_server/daemon`、周期 `cron`、`ambient` 内部维护与非 awaited 后台 shell（一律正常收束至 `finished`/`idle`）；② `error` 永远穿透不被 `waiting_background` 覆写；③（经 `#11` 修订）**不设默认硬性静默超时自动降级**，改为透传后台任务计数与各自启动时间（`background_task_count`、`background_tasks[{id, label?, started_at?}]`）及 `state_since` 供下游 UI 展示时长，同时允许暴露任务句柄/子进程的 **Adapter**（如 `claude`）按端主动探活并在后台任务异常消失且漏报收尾时发 **State Snapshot** 纠偏。
  - **归入单实例 `idle`**：父回合已收束、等待**异步**子代理回调（`waiting_subagent`）或 Swarm/Team 协作休眠等队友唤醒（`waiting_peer`），由活跃子 **Agent Instance** 通过多 Agent 聚合规则统一拉起顶层 `working`。
