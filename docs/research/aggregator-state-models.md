# 聚合 Agent / Harness 框架对异步后台任务与父子等待态的状态建模调研

- **关联工单**：`TsichiChang/agent-monitor#14`（Map：`#1`，Blocking：`#13`）
- **调研范围**：主流跨 Harness / 多 Agent 聚合编排框架与开放协议在「异步非 Agent 后台任务」「父子异步等待态」「异常/失联/等待输入防遮蔽与防卡死」「跨 Harness 信号不对称拉平」四个问题上的一手状态模型设计与工程权衡
- **基准版本与一手依据**（全部核验自公开仓库一手源码与官方规范，Pin 至具体 Commit SHA）：
  - **T3 Code**（核心一手参考）：[`pingdotgg/t3code`](https://github.com/pingdotgg/t3code) @ `main`（`60199474f8390671c98f4cec8cf7224e9da7c31b`，2026-12-06）
  - **ACP v2（Agent Client Protocol）**：[`agentclientprotocol/agent-client-protocol`](https://github.com/agentclientprotocol/agent-client-protocol) @ `main`（`69b215b69a45d4fad91a767aefe0cd3cbda7b8bb`，2026-12-04）
  - **Zed Agent Panel**：[`zed-industries/zed`](https://github.com/zed-industries/zed) @ `main`（`344bcda06a42124147911e689684d48a8853ef6b`，2026-12-06）
  - **OpenCode**：[`anomalyco/opencode`](https://github.com/anomalyco/opencode) @ `dev`（`4e0645ac7ab36282e9bc0e122b140046f7e8bdeb`，2026-12-06）
  - **Vibe Kanban**：[`BloopAI/vibe-kanban`](https://github.com/BloopAI/vibe-kanban) @ `main`（`09576b3e6589abe3ee11d090fc1abd506bc39272`，2026-12-05）
  - **A2A Protocol（v1.0）**：[`a2aproject/A2A`](https://github.com/a2aproject/A2A) @ `main`（`33e0c1a62d5d660673b98b73e6ec81ddd73e287d`，2026-12-04）
  - **OpenHands V1 SDK**：[`OpenHands/software-agent-sdk`](https://github.com/OpenHands/software-agent-sdk) @ `main`（`f168c45ca764ef476b5ada7b5fd5a78b98574daf`，2026-12-06）

---

## 核心结论摘要

1. **所有成熟聚合框架都严格区分「会结束并回调的有限后台任务」与「常驻守护进程 / 周期 Cron / 内部维护任务」，绝不让后者锁死活跃态**。
   - **T3 Code** 在 `backgroundWorkHoldsCompletion()` 中以「是否 `awaited`」作为核心分界：`subagent` 与 `background_task`（含一次性 `ScheduleWakeup`）默认 hold 完成态，而 `command` 与 `monitor` **默认不 hold**（源码注释明确指出它们大概率是 dev server 或 watchdog），仅在显式标记 `awaited: true` 或 PR CI 仍在跑时才 hold；周期性 `ScheduledTask` 与项目 `scripts` 完全剥离在线程状态之外。
   - **Vibe Kanban** 在 SQL 查询层硬性排除 `ExecutionProcessRunReason::DevServer`（`run_reason != 'devserver'`），将常驻 dev server 降级为正交指示标。
   - **ACP v2** 将前台状态（`running | requires_action | idle | unknown`）与正交 `background[]` 快照分离，并显式排除 `ambient` 内部维护任务（如记忆整理）与跨会话持久 Cron。
2. **父 Agent 异步等待子 Agent 回调期间，业内普遍采用「父节点自身退回非执行态（`idle` / `parkAtIdle`）+ 顶层/委派层基于子节点拓扑判定未完成（`Waiting` / `waiting_for_children` / `family running`）」的双层分工**。
   - T3 Code 将委派结果模型拆为 `workState: "working" | "waiting_for_children" | "result_available"`，以强制落实 *“A finished turn with live child work is not done”*；同时线程自身在仅剩后台等待时停靠于 `runtime.status = "idle"`（`parkAtIdle`）并在侧边栏渲染为静默不闪烁的 **`Waiting`**（仍留在 Working 分区，不打扰 Inbox）。
   - OpenCode 保持单会话 `SessionStatus` 极简（`idle | busy | retry`），父会话回合结束即落回 `idle`，由顶层家族聚合函数 `running(family)` 扫描全部子孙会话驱动顶层显示 `running`。
   - **这一分工对 `agent-monitor` 至关重要**：在 `ADR-0003` 的 `working > error > stale` 优先级下，若异步等待子代理的父节点自身错误地标为 `working`，一旦子节点崩溃或失联而未唤醒父节点，父节点的伪 `working` 将**永久遮蔽**子节点的 `error`/`stale` 并导致整个 `Session` 永久卡死。
3. **防遮蔽与防卡死依赖三条硬性铁律**：
   - **铁律一（人类阻塞绝对抢占）**：T3 Code（`hasPendingApprovals || pendingSubagentRequest` 为第 1/2 优先级且踢出 `Working` 分区 + `DelegatedTaskQuestionReactor` 主动唤醒父线程）、OpenCode（家族级 `attention()` 抢占 `running()`）与 ACP v2（子会话自带独立 `sessionId` 发起 `session/request_permission`）均保证任何子节点审批/提问立即穿透父节点等待态。OpenHands `#6999` 亦提供了反面教训：缺失确认处理器时静默放行子代理会导致安全与状态双失控。
   - **铁律二（失败穿透后台等待）**：T3 Code 显式规定 `parkAtIdle` 必须满足 `thread.status !== "failed"`，且侧边栏中 `Failed`（优先级 8）高于后台等待 `Waiting`（优先级 9），保证失败回合即使后台仍有子任务/命令存活也立刻浮出。
   - **铁律三（超时兜底 + 重启/失联翻态 + 短期防抖窗口）**：T3 Code 为易丢信号的 ACP 后台命令设置 `postSettleCommandHold: 30 minutes`、为 PR Watch 设置 `15 min` 无检查超时与 `10` 次连续评论熔断、在进程/服务端重启丢失 awaited 后台任务时将 `completed` 翻转为 `interrupted`；同时用 `WORKING_EXIT_GRACE_MS = 2s`（T3 Code）与 quiet grace period（ACP v2）吸收“后台完成 → 父回合唤醒”之间的毫秒级空隙，避免状态闪烁。
4. **跨 Harness 信号不对称不可只靠单一层硬补，最佳实践是「Adapter 补齐确定性缺口 + Core 融合拓扑反推 + 协议显式区分『未知/未上报』与『确认为空』」**。
   - T3 Code 用 `AcpAdapterV2Flavor` 标志位、合成 `CLAUDE_SCHEDULED_WAKEUP_TASK` 与 `NativeChildWorkQuery` 填平 Claude/Codex/Antigravity 差异，再在 Core 用 `derivePendingBackgroundWork()` 合并 Adapter 上报与 TurnItem 观测；ACP v2 则强制要求 `background` 字段区分 `null/omitted`（未上报，不可清理未完成工具调用）与 `[]`（确认安静）。
5. **对 `agent-monitor`（`ADR-0001` & `ADR-0003`）的核心裁决建议**：
   - **`working (waiting_subagent)`**：**严格限定为同步阻塞工具调用等待**（父回合 RPC/工具栈仍打开），保持 `ADR-0001` 原意；
   - **`idle (waiting_subagent)`**（新增/明确）：父回合已收束、仅等待异步子 Agent 回调时的**父单实例状态**，由子 `Agent Instance` 驱动 `Session` 顶层聚合（`working` / `waiting_input` / `error` / `stale`），并配 **2s 续接宽限窗口（Continuation Grace Window）**防抖；
   - **`working (waiting_background)`（建议修订 `ADR-0001`）**：针对**无子 `Agent Instance` 代理的有限 awaited 非 Agent 后台任务**（如后台构建/测试回调、一次性定时器/`ScheduleWakeup`、CI 等待），在满足「显式排除 daemon/dev_server/周期 cron/ambient + 失败穿透 + 失联/超时退出」三条护栏时归入 `working (waiting_background)`，解决单实例场景下后台任务执行中顶层 `Session` 错显 `idle` 的盲区（文中同时给出 ACP v2 风格正交摘要备选方案供最终拍板）；
   - **`idle (waiting_peer)`**：完全维持 `ADR-0001` 与 `ADR-0003` 现状，同级协作休眠归单实例 `idle`，由存活队友驱动 `Session` 聚合。

---

## 横向对比总览矩阵

| 维度 | T3 Code (`pingdotgg/t3code`) | ACP v2 + Zed (`agent-client-protocol` / `zed`) | OpenCode (`anomalyco/opencode`) | Vibe Kanban (`BloopAI/vibe-kanban`) | A2A Protocol v1.0 (`a2aproject/A2A`) | OpenHands V1 SDK (`software-agent-sdk`) |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **核心状态分层** | 三层：① `RunStatus`（10 态）② `ThreadListStatus`（12 态，含 `waiting`）③ 委派 `workState`（`working \| waiting_for_children \| result_available`） | 两层正交：① 前台 `state_update`（`running \| requires_action \| idle \| unknown`）② `background?: BackgroundWork[]` 快照；Zed 折叠为 `ThreadStatus`（`Unconfirmed \| Idle \| Generating`） | 两层：① 单会话 `SessionStatus`（`idle \| busy \| retry`）② 侧边栏家族态 `SessionSidebarStatus`（`input \| failed \| unread \| running \| idle`） | 两层：① 进程态 `ExecutionProcessStatus`（`running \| completed \| failed \| killed`）× `RunReason`（5 类）② 看板态 `TaskStatus`（5 态） | 单任务不可变状态机 `TaskState`（9 态：含中断态 `INPUT_REQUIRED`/`AUTH_REQUIRED` 与 4 终态） | 单对话状态机 `ConversationExecutionStatus`（8 态：`IDLE`/`RUNNING`/`PAUSED`/`WAITING_FOR_CONFIRMATION`/`FINISHED`/`ERROR`/`STUCK`/`DELETING`） |
| **异步非 Agent 后台任务态** | Run 结束；若 `backgroundWorkHoldsCompletion` 为真，客户端 `parkAtIdle` -> 侧边栏 **`Waiting`**（不闪烁，留 Working 区） | 前台落回 **`idle`**，`background[]` 列举活跃 `terminal` / `tool_call`（状态 `pending \| in_progress \| paused`） | 会话落回 **`idle`**，由 `SessionBackground` / `Job` 表独立追踪；退出时注入 synthetic inbox 并 `wake()` | 仅 `CodingAgent` / `SetupScript` / `CleanupScript` 计入活跃执行进程；`DevServer` 独立隔离 | 归入长任务 `TASK_STATE_WORKING`（通过 SSE 或 Push Webhook 异步推送状态变更） | 终端工具在 `RUNNING` 步内管理 tmux/subprocess；无跨回合后台等待主态 |
| **常驻 Daemon / Cron 隔离策略** | `command`/`monitor` 默认不 hold（除非 `awaited: true`）；`persistent: true` 工具排除；PR Watch 检查完毕即释放 hold；`ScheduledTask` 与项目脚本完全解耦 | 显式排除 `ambient` 维护任务与跨会话持久 Cron；`background[]` 只含 `session/close` 会终止的会话自有工作 | `shell(background: true)` 落入后台 Job，**不拉起**会话 `busy`；仅在退出回调时唤醒 | SQL 硬过滤 `run_reason != 'devserver'`，`find_workspaces_with_running_dev_servers` 单独渲染 | 协议层面向有限任务（Task），不建模常驻进程 | 无常驻后台守护进程进入对话状态机 |
| **父子异步等待建模** | 父线程 `parkAtIdle` -> `Waiting`；委派接口暴露 `workState: "waiting_for_children"`；`t3_thread_wait(untilDelegatedWorkSettled)` 等待全子孙与 `completionDelivery` 结清 | 父会话可回 `idle`，`background[]` 列举 `{type:"subagent", sessionId}`（只要子非 `idle` 或子自身仍有 `background`）；`subagent_update.state` 镜像子状态 | 父会话回 `idle`；顶层 UI `running(root=true)` 扫描整个 `family` 任一 `busy` 即显示 `running`；子回合结束若子自身有未了后台则回报 `state="running"` | 看板任务通过 `parent_workspace_id` 关联，无多 Agent 父子等待态聚合 | `contextId` 分组并行子 Task，通过 `referenceTaskIds` 关联依赖；父 Agent 在等待远程子 Task 期间维持自身 `WORKING` | 同步阻塞式 `LocalConversation` 委派（`TaskToolSet`），父处于 `RUNNING` 直到子返回 `TaskObservation` |
| **子异常 / 阻塞防遮蔽与防卡死** | ① 子审批/提问 `pendingSubagentRequest` 占最高优先级 + `DelegatedTaskQuestionReactor` 唤醒父 ② `Failed` 高于 `Waiting` ③ `postSettleCommandHold: 30m`、PR 15m/10次熔断、`endOrphanedNativeSubagent`、`WORKING_EXIT_GRACE_MS = 2s` | ① 子会话直接以子 `sessionId` 发权限/表单请求，不被父覆盖 ② `session/cancel` 不误杀 `background[]` ③ `idle` 时清理不在 `background[]` 内的僵尸工具 ④ quiet 后建议短 grace period | ① 家族级 `attention()` 最高优先抢占 `running()` ② `InteractionSettlement.settle` 清理已删/迁移会话的挂起权限与表单 ③ Outbox 幂等投递防父删外键崩溃 | `ExecutorApprovalBridge` 统一阻塞审批并支持 `CancellationToken` 与超时取消；30s spawn 超时 | SSE 在 `INPUT_REQUIRED` / 终态即关闭流；支持 `SubscribeToTask` 断线重连与 `GetTask` 拉取兜底 | 子非 `FINISHED`（异常/超步/`STUCK`/`PAUSED`）强制返回错误观测；`#6999` 暴露缺失 `confirmation_handler` 时静默放行缺陷 |
| **跨 Harness 不对称拉平策略** | **Adapter 补齐 + Core 双源融合**：`AcpAdapterV2Flavor`、合成 `CLAUDE_SCHEDULED_WAKEUP_TASK`、`NativeChildWorkQuery` + Core `derivePendingBackgroundWork()` | **协议三态留白 + Adapter 适配**：`background: Option<Vec>` 区分未知与空；`claude-agent-acp` 读任务表/文件，`codex-acp` 轮询后台终端 | 面向自有运行时，ACP 侧通过 `cli-rs/crates/acp` 与 `cli/src/acp` 适配 | **Adapter Trait 归一化**：`StandardCodingAgentExecutor` + `ExecutorApprovalService` + `normalize_logs.rs` | 面向黑盒 Agent 互操作，仅要求统一上报 9 态 `TaskState` | Core 保持 8 态不变，`ACPAgent` 在 Adapter 层吸收断连重试、`-32603` 重试与冷启动鉴权错误 |

---

## 问题 1：异步非 Agent 后台任务的状态建模与常驻守护进程隔离

### 1.1 核心分水岭：Awaited 有限回调任务 vs 非等待常驻进程 / 周期 Cron

横向比对 6 个生产级框架后，一个高度一致的工程结论浮出水面：**决定后台非 Agent 任务是否“拉住”Agent/Thread 不进入完成态的，不是“进程是否还活着”，而是“Agent 是否在等待它结束后的回调（awaited）”以及“该工作是否为会话自有的有限任务”**。

#### 1. T3 Code：以 `backgroundWorkHoldsCompletion()` + `awaited` 标记作为精确闸门

在 [`packages/shared/src/orchestrationV2PendingBackgroundWork.ts:102-121`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/packages/shared/src/orchestrationV2PendingBackgroundWork.ts#L102-L121) 中，T3 Code 用非常直白的代码注释写明了为什么不能让所有后台 shell/monitor 锁住线程：

```ts
export function backgroundWorkHoldsCompletion(
  tasks: ReadonlyArray<Pick<PendingBackgroundWorkTask, "kind" | "awaited">>,
): boolean {
  return tasks.some(
    (task) => task.awaited === true || backgroundWorkKindHoldsCompletion(task.kind),
  );
}

// Commands and monitors are as often a dev server or its watchdog as a wait, so they hold
// only when the agent marks them awaited.
function backgroundWorkKindHoldsCompletion(kind: PendingBackgroundWorkTask["kind"]): boolean {
  switch (kind) {
    case "command":
    case "monitor":
      return false;
    case "subagent":
    case "background_task":
      return true;
  }
}
```

进一步核查其全部 5 类非 Agent 后台工作，规则极其严密：
- **后台 Shell（`command`）与流式监听器（`monitor`）**：默认 `backgroundWorkKindHoldsCompletion` 返回 `false`（不锁住完成态）；只有当 Agent 明确标记等待其结果（`awaited: true` 或 `completionWake === "always"`，见 [`RestartBackgroundNote.ts:70`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/apps/server/src/orchestration-v2/RestartBackgroundNote.ts#L70)、[`ClaudeAdapterV2.ts:4598-4605`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L4598-L4605)）时才 hold。同时，带有 `input.persistent === true` 的动态工具被 `pendingBackgroundTurnItems()` 直接过滤（[`orchestrationV2PendingBackgroundWork.ts:185-190,267`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/packages/shared/src/orchestrationV2PendingBackgroundWork.ts#L185-L190)）。
- **一次性定时唤醒（如 Claude `ScheduleWakeup`）**：归入 `kind: "background_task"`（[`ClaudeAdapterV2.ts:7114-7189`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L7114-L7189)），因此默认 hold 完成态，直到定时器触发唤醒或进程替换取消。
- **PR Watch（`pull-request-watch:*`）**：建模为 `kind: "monitor"`，但动态决定是否加 `awaited: true`（[`orchestrationV2PendingBackgroundWork.ts:404-427`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/packages/shared/src/orchestrationV2PendingBackgroundWork.ts#L404-L427)）：
  - 当 CI 检查仍在跑（`checksPending !== false`）、或 Agent 声明要一直盯到合入（`until === "merged"`）、或 PR 刚合入等待唤醒通知时，附加 `awaited: true`（hold 线程在 `Waiting`）；
  - **一旦所有 CI 检查结束且不是 `until: "merged"`**，源码注释明确写道：*“Once every check finished, a person moves the PR next: the watch stays on but holds nothing”*——监听器继续在后台静默运行，但**不再加 `awaited: true`**，线程立即释放回用户 Inbox，绝不无限挂起！
- **周期性定时任务 / Webhook（`ScheduledTaskService`）**：独立持久化与调度（[`apps/server/src/scheduledTasks/ScheduledTaskService.ts`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/apps/server/src/scheduledTasks/ScheduledTaskService.ts)），**完全不进入** `pendingBackgroundTasks`，两次触发之间线程完全处于正常空闲/完成态。
- **项目级脚本与 Dev Server（`scripts` / `PendingSettleScripts`）**：运行在独立终端槽位，仅用于 worktree 清理延后（[`PendingSettleScripts.ts:12-16`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/apps/server/src/orchestration-v2/PendingSettleScripts.ts#L12-L16)），绝不拉起线程的 `Working`/`Waiting` 状态。

#### 2. Vibe Kanban：在数据模型与 SQL 层硬隔离 `DevServer`

Vibe Kanban 在 [`crates/db/src/models/execution_process.rs:43-59`](https://github.com/BloopAI/vibe-kanban/blob/09576b3e6589abe3ee11d090fc1abd506bc39272/crates/db/src/models/execution_process.rs#L43-L59) 将进程运行态与运行原因正交拆分为两个枚举：
- `ExecutionProcessStatus`: `Running | Completed | Failed | Killed`
- `ExecutionProcessRunReason`: `SetupScript | CleanupScript | ArchiveScript | CodingAgent | DevServer`

在判断工作区是否处于执行中以及获取最新进程状态时，SQL 查询显式排除了 `DevServer`（[`execution_process.rs:293-309,613-681`](https://github.com/BloopAI/vibe-kanban/blob/09576b3e6589abe3ee11d090fc1abd506bc39272/crates/db/src/models/execution_process.rs#L293-L309)）：
- `has_running_non_dev_server_processes_for_workspace`：`WHERE ep.status = 'running' AND ep.run_reason != 'devserver'`
- `find_latest_for_workspaces`：`WHERE ep.run_reason IN ('codingagent', 'setupscript', 'cleanupscript')`
- `find_workspaces_with_running_dev_servers`：作为完全独立的辅助查询，单独返回运行了 dev server 的工作区集合用于次级 UI 标识。

#### 3. ACP v2 与 Zed：前台 `idle` + 正交 `background[]` 快照，剔除 `ambient` 与持久 Cron

ACP v2 在 [`docs/rfds/v2/background-work.mdx:11-38,52-86,171-226`](https://github.com/agentclientprotocol/agent-client-protocol/blob/69b215b69a45d4fad91a767aefe0cd3cbda7b8bb/docs/rfds/v2/background-work.mdx#L11-L38) 和 [`docs/protocol/v2/prompt-lifecycle.mdx:154-227`](https://github.com/agentclientprotocol/agent-client-protocol/blob/69b215b69a45d4fad91a767aefe0cd3cbda7b8bb/docs/protocol/v2/prompt-lifecycle.mdx#L154-L227) 采取了与 T3 Code 互补的协议级方案：
- **严格区分「前台忙（`running`）」与「会话安静（`quiet`）」**：当 Agent 主回合结束时，**即使后台进程/监听器仍在运行，会话前台状态仍必须上报 `state: "idle"`**；只有当 `state == "idle"` **且** `background == []` 时，客户端才判定会话真正 `quiet`。
- **后台实体复用与细粒度状态**：不发明新实体，直接复用 `terminal`（进程型，如后台 shell/dev server，以 `exitStatus` 终结）、`tool_call`（非进程型，如 monitor/workflow/wakeup，新增 `ToolCallStatus::Paused` 并扩展 `Pending` 涵盖已调度未触发）和 `subagent`（子会话）。
  - 一次性 `ScheduleWakeup` 在 `background[]` 中保持 `tool_call(status: "pending")`，触发时转为 `completed` 并开启新前台 `running`；
  - 会话内周期 `CronCreate` 保持 `tool_call(status: "pending")` 直到删除或会话关闭；客户端可据此向用户展示 `"idle · 1 running, 1 scheduled"`（[`background-work.mdx:237`](https://github.com/agentclientprotocol/agent-client-protocol/blob/69b215b69a45d4fad91a767aefe0cd3cbda7b8bb/docs/rfds/v2/background-work.mdx#L237)），而不将其误报为正在烧 Token 的 `running`。
- **两类显式排除项**：
  1. **`ambient` 内部维护任务**（如 Claude Code 自动发起的 memory consolidation、auto-mode scan、自动 WebSocket watcher）：规范明确要求 **SHOULD NOT** 列入 `background[]`（[`background-work.mdx:32,64`](https://github.com/agentclientprotocol/agent-client-protocol/blob/69b215b69a45d4fad91a767aefe0cd3cbda7b8bb/docs/rfds/v2/background-work.mdx#L32)），防止客户端出现无法解释的活跃提示或误发关闭警告。
  2. **跨会话持久任务**（如保存在项目中的 durable cron 或云端独立 Agent）：因为 `session/close` 不会终止它们，规范明确将其划在 `background[]` 范围之外（[`background-work.mdx:225,342-344`](https://github.com/agentclientprotocol/agent-client-protocol/blob/69b215b69a45d4fad91a767aefe0cd3cbda7b8bb/docs/rfds/v2/background-work.mdx#L225)）。
- **Zed 消费实现**：[`crates/acp_thread/src/acp_thread.rs:4557-4586`](https://github.com/zed-industries/zed/blob/344bcda06a42124147911e689684d48a8853ef6b/crates/acp_thread/src/acp_thread.rs#L4557-L4586) 中，`AcpThread::status()` 仅依据 `ForegroundActivity` 返回 `Unconfirmed | Idle | Generating`，而 `background_work(&self) -> Option<&[acp_v2::BackgroundWork]>` 作为正交方法供 UI 展示后台运行列表与关闭前警告。

#### 4. OpenCode：会话状态极简归 `idle`，后台 Job 通过事件驱动回唤

OpenCode 在 [`packages/core/src/tool/plugin/shell.ts:57-76`](https://github.com/anomalyco/opencode/blob/4e0645ac7ab36282e9bc0e122b140046f7e8bdeb/packages/core/src/tool/plugin/shell.ts#L57-L76) 中支持显式 `background: true` 及超时自动转后台（同时涵盖 dev server 与长构建）；后台进程由独立 `Job` 子系统托管（[`packages/core/src/session/background.ts:35-64`](https://github.com/anomalyco/opencode/blob/4e0645ac7ab36282e9bc0e122b140046f7e8bdeb/packages/core/src/session/background.ts#L35-L64) 支持 `shell | subagent | codemode | image | video` 五类后台 Job）。当会话当前执行帧在 [`SessionRunCoordinator`](https://github.com/anomalyco/opencode/blob/4e0645ac7ab36282e9bc0e122b140046f7e8bdeb/packages/core/src/session/run-coordinator.ts#L52-L62) 中 drain 完毕后，单会话 `SessionStatus` 立即落回 `idle`；后台 shell 退出时再向父会话投递通知并按响 `wake()` 门铃重新切回 `busy`。

### 1.2 后台任务运行期间的主状态归属对比

| 处理策略 | 代表框架 | 具体表现 | 优势 | 风险 / 局限 |
| :--- | :--- | :--- | :--- | :--- |
| **策略 A：停靠于独立静默 `Waiting` 态（仍属活跃区，非脉冲 `Working`）** | **T3 Code** | Run 结束，`shellRuntime` 设 `parkAtIdle` (`runtime.status = "idle"`) -> UI 渲染 muted **`Waiting`**，留在 Working 分区不进 Inbox | 兼顾「不打扰用户（未完成）」与「诚实反映模型未在主动输出」，且按 `awaited` 精准豁免 dev server | 需要准确区分 `awaited` 与非 awaited；若漏掉结束事件须有超时兜底 |
| **策略 B：前台落回 `idle` + 正交 `background[]` 清单** | **ACP v2 + Zed** | `state_update` 为 `idle`，携带 `background: [...]`；UI 叠显 `"1 running, 1 scheduled"` | 语义最纯粹，彻底避免 `idle` 与 `running` 语义污染，天然支持单任务取消 | 对只有单层主态槽位的监控看板而言，单看 `Primary State = idle` 无法一眼区分“已安静”和“在等构建回调” |
| **策略 C：会话落回 `idle`，后台 Job 完全解耦** | **OpenCode** | 单会话 `SessionStatus = idle`，`SessionBackground` 仅在子代理汇报或查询时展开 | 状态机极简（3 态），零常驻进程卡死风险 | 单会话运行后台构建时，顶层侧边栏无活跃提示，直到构建结束唤醒才变 `running` |
| **策略 D：进程原因白名单过滤** | **Vibe Kanban** | `CodingAgent`/`Setup`/`Cleanup` 驱动运行态，`DevServer` 硬排除 | 规则简单确定，对托管脚本零误判 | 无法覆盖 CodingAgent 内部自行派生后台命令的细粒度区分 |

---

## 问题 2：父 Agent 异步等待子 Agent / 委派任务期间的状态分层与聚合分工

### 2.1 T3 Code：Run 态、Thread 停靠态、Delegated `workState` 三层解耦

T3 Code 是目前公开源码中对父子异步等待建模最精细的编排框架，刻意区分了**三个层次的状态**而非强行揉成一个枚举：

1. **单次执行回合层（`OrchestrationV2RunStatus`）**：[`packages/contracts/src/orchestrationV2.ts:793-805`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/packages/contracts/src/orchestrationV2.ts#L793-L805) 定义了 10 个 Run 状态（`preparing | queued | starting | running | waiting | completed | interrupted | failed | cancelled | rolled_back`）。需特别注意：**Run 层的 `waiting` 并非等待子代理**，源码注释明确写明 *"waiting is completed work awaiting checkpoints"*（[`orchestrationV2PendingBackgroundWork.ts:38`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/packages/shared/src/orchestrationV2PendingBackgroundWork.ts#L38)）。
2. **线程展示与分区层（`shellRuntime` + `resolveThreadStatusPill` + `isThreadWorking`）**：
   - **同步阻塞等待（`delegate_task(mode: "wait")` / `t3_thread_wait`）**：虽然父 Run 仍为 `running`，但 [`deriveBlockedOnThreadWait()`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/packages/shared/src/orchestrationV2PendingBackgroundWork.ts#L57-L88) 检查若当前 Run 仅剩等待型工具调用处于活跃，则标记 `blockedOnThreadWait = true`，侧边栏将状态胶囊从脉冲蓝 **`Working`** 降为静默灰 **`Waiting`**（[`Sidebar.logic.ts:1072,1102`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/apps/web/src/components/Sidebar.logic.ts#L1072)）。
   - **异步派生后父回合收束**：父 Run 已 `completed`，此时 [`derivePendingBackgroundWork()`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/packages/shared/src/orchestrationV2PendingBackgroundWork.ts#L274-L344) 收集仍活跃的子代理（`kind: "subagent"`，自动按 `childThreadId` 去重计数）。客户端 [`shellRuntime()`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/packages/client-runtime/src/state/models.ts#L286-L309) 触发 **`parkAtIdle`**（条件：`backgroundWorkHoldsCompletion(...) && thread.status !== "failed"`），将 `runtime.status` 置为 `"idle"`，从而：
     - 在 [`resolveThreadListStatus()`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/packages/client-runtime/src/state/threadStatus.ts#L77-L79) 中映射为 **`"waiting"`**（静默灰 pill）；
     - 在 [`isThreadWorking()`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/packages/client-runtime/src/state/threadInbox.ts#L18-L33) 中保持 `true`（留在侧边栏 Working 区，不提前回 Inbox 报完成）。
3. **委派契约层（`workState` 与 `untilDelegatedWorkSettled`）**：
   - 在 [`packages/contracts/src/orchestratorMcp.ts:234`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/packages/contracts/src/orchestratorMcp.ts#L234) 与 [`packages/provider-core/src/server/subagentProjection.ts:397-471`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/packages/provider-core/src/server/subagentProjection.ts#L397-L471) 中，[`delegatedTaskProgress()`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/packages/provider-core/src/server/subagentProjection.ts#L415-L471) 计算三态 `workState`：
     - **`working`**：自身仍有未终止 Run（排除 held queue 与 monitor progress wake）或等待用户输入的 Run；
     - **`waiting_for_children`**：自身最新工作 Run 已进入终态，**但**仍存在任意子代理满足 `subagentHoldsCompletion(task)`（活跃态，或结果已产出但 `completionDelivery.state` 仍处于 `pending | claimed` 尚未唤醒父节点！）或存在 `backgroundWorkHoldsCompletion(...)`；
     - **`result_available`**：自身 Run 已终态且无未结清的子工作与后台任务，结果真正可交付。
   - 对应的 `t3_thread_wait` 选项 `untilDelegatedWorkSettled: true`（[`ThreadManagementService.ts:1188-1220`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/apps/server/src/orchestration-v2/ThreadManagementService.ts#L1188-L1220)）同时订阅 `run.updated`、`subagent.updated` 和 `provider-thread.updated`，严格践行 *“A finished turn with live child work is not done”*。
   - 当子任务终态后，[`ProviderContinuationService.ts:163-239`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/apps/server/src/orchestration-v2/ProviderContinuationService.ts#L163-L239) 以 `queue_after_active` 派发携带 `delegatedCompletion` 世代号（`generation`）与 `taskIds` 的服务端续接消息唤醒父线程。

### 2.2 OpenCode：单会话极简 + 家族树顶层聚合 + 递归未了工作传播

OpenCode 的设计哲学与 T3 Code 形成鲜明对照——**单节点不设 `waiting` 态，一切父子活跃度归口到「会话家族树（Session Family）」聚合与子汇报体**：
- **单会话层**：[`packages/schema/src/session-status-event.ts:9-33`](https://github.com/anomalyco/opencode/blob/4e0645ac7ab36282e9bc0e122b140046f7e8bdeb/packages/schema/src/session-status-event.ts#L9-L33) 只有 `idle | busy | retry`；Rust 客户端 [`sessions.rs:721-744`](https://github.com/anomalyco/opencode/blob/4e0645ac7ab36282e9bc0e122b140046f7e8bdeb/packages/cli-rs/crates/store/src/sessions.rs#L721-L744) 仅维护 `SessionStatus::Idle | Running`。父会话派发后台子代理后自身 drain 结束，**直接落回 `idle`**。
- **顶层家族聚合层**：[`packages/app/src/shell/layout/project-avatar-state.ts:97-105`](https://github.com/anomalyco/opencode/blob/4e0645ac7ab36282e9bc0e122b140046f7e8bdeb/packages/app/src/shell/layout/project-avatar-state.ts#L97-L105) 定义：
  ```ts
  // A root runs while any session in its family is busy.
  function running(data: ServerData, sessionId: string, root: boolean) {
    if (root)
      return data.session
        .list()
        .some((session) => data.session.root(session.id) === sessionId && sessionBusy(data, session.id))
    return sessionBusy(data, session.id)
  }
  ```
  只要家族内任一子孙会话处于 `running` 或存在非 synthetic 待处理 inbox 项（`sessionBusy`），顶层根会话卡片即保持 `running`。
- **多层嵌套的“假完成”防范**：当子代理自身回合结束准备向父会话汇报时，[`packages/core/src/session/execution/subagent-report.ts:170-216`](https://github.com/anomalyco/opencode/blob/4e0645ac7ab36282e9bc0e122b140046f7e8bdeb/packages/core/src/session/execution/subagent-report.ts#L170-L216) 调用 [`SessionBackground.outstanding()`](https://github.com/anomalyco/opencode/blob/4e0645ac7ab36282e9bc0e122b140046f7e8bdeb/packages/core/src/session/background.ts#L26-L84) 递归扫描该子代理及其后代是否仍有运行中的后台 shell 或孙代理；若有，[`subagent-completion.ts:82`](https://github.com/anomalyco/opencode/blob/4e0645ac7ab36282e9bc0e122b140046f7e8bdeb/packages/core/src/session/subagent-completion.ts#L82) 将汇报给父节点的标签强行设为 `state="running"` 并附上 `"Background work still running:"` 清单，防止父节点误以为子树已彻底结清。

### 2.3 ACP v2 + Zed：统一会话状态机 + 父侧镜像 + 递归 `background` 列举

ACP v2（[`docs/protocol/v2/subagents.mdx:312-350`](https://github.com/agentclientprotocol/agent-client-protocol/blob/69b215b69a45d4fad91a767aefe0cd3cbda7b8bb/docs/protocol/v2/subagents.mdx#L312-L350)）明确拒绝为子代理设计第二套生命周期：
- 子代理是一等 `sessionId`，使用完全相同的 `state_update`（`running | requires_action | idle | unknown`），并且 **Agent SHOULD 在父会话的 `subagent_update.state` 中镜像子会话的完整 `StateUpdate`（包含子会话自己的 `background[]`）**。
- 当父会话前台结束并进入 `idle` 时，子代理是否仍出现在父会话的 `background[]` 列表中遵循**递归存活规则**（[`docs/rfds/v2/background-work.mdx:200`](https://github.com/agentclientprotocol/agent-client-protocol/blob/69b215b69a45d4fad91a767aefe0cd3cbda7b8bb/docs/rfds/v2/background-work.mdx#L200)）：
  > *“A detached child is listed while its state is not `idle`, or while its own `background` list is non-empty or not reported. An `idle` child with no background work of its own is not listed, even though it remains associated.”*
- 这一规则简洁地解决了“可复用子代理（如 Codex/Claude 可再次 `SendMessage` 恢复）”不会永久污染父会话活跃态的问题：关联关系永久保留，但只有真正未 `idle` 或尚有后台工作的子会话才会把父会话挡在 `quiet` 之外。

### 2.4 OpenHands V1 SDK 与 A2A Protocol 的对照

- **OpenHands V1 SDK**（[`openhands-sdk/openhands/sdk/conversation/state.py:51-82`](https://github.com/OpenHands/software-agent-sdk/blob/f168c45ca764ef476b5ada7b5fd5a78b98574daf/openhands-sdk/openhands/sdk/conversation/state.py#L51-L82)、[`S11-subagents-delegation.md:3-35`](https://github.com/OpenHands/software-agent-sdk/blob/f168c45ca764ef476b5ada7b5fd5a78b98574daf/.agents/skills/verify-sdk/references/feature-map/S11-subagents-delegation.md#L3-L35)）：将 V1 的子代理委派收口为**同步阻塞型 `LocalConversation`**（`TaskToolSet`）。父对话在调用 `task` 工具期间保持 `RUNNING`，并支持 `Agent(tool_concurrency_limit=2)` 并发执行多个阻塞子对话；单对话模型中 `IDLE` 明确不属于 `is_terminal()`（仅 `FINISHED | ERROR | STUCK` 为终态），避免 WebSocket 初始连接时的 `IDLE` 被误判为完成。
- **A2A Protocol v1.0**（[`specification/a2a.proto:187-208`](https://github.com/a2aproject/A2A/blob/33e0c1a62d5d660673b98b73e6ec81ddd73e287d/specification/a2a.proto#L187-L208)、[`docs/topics/life-of-a-task.md:77-107`](https://github.com/a2aproject/A2A/blob/33e0c1a62d5d660673b98b73e6ec81ddd73e287d/docs/topics/life-of-a-task.md#L77-L107)）：采用**不可变 Task 语义**（`COMPLETED | FAILED | CANCELED | REJECTED` 一旦到达永不重启，后续追问/修正必须在同一 `contextId` 下创建新 Task 并用 `referenceTaskIds` 链接）。多 Agent 异步委派时，父 Task 对客户端暴露 `TASK_STATE_WORKING`，底层通过 `SendStreamingMessage`（SSE）或 `TaskPushNotificationConfig`（Webhook）接收远端 Agent 的状态变更。

---

## 问题 3：子节点异常、失联、等待输入时的防遮蔽与防卡死机制

### 3.1 人类阻塞（审批 / 提问）绝对抢占，绝不被父等待态遮蔽

当父节点处于 `Working` 或 `Waiting`（等待子回调）而子节点触发权限审批或用户提问时，三家多 Agent 编排框架采用了一致的**最高优先级冒泡 + 主动唤醒**组合拳：

1. **T3 Code — 双管齐下（UI 最高级冒泡 + 服务端 Reactor 唤醒父节点）**：
   - **UI 抢占**：在 [`Sidebar.logic.ts:1028-1044`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/apps/web/src/components/Sidebar.logic.ts#L1028-L1044) 与 [`threadStatus.ts:53-58`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/packages/client-runtime/src/state/threadStatus.ts#L53-L58) 中，`hasPendingApprovals || pendingSubagentRequest === "approval"`（优先级 1）与 `hasPendingUserInput || pendingSubagentRequest === "user_input"`（优先级 2）压倒 `Working`、`Connecting`、`Waiting` 一切执行态；同时 [`isThreadWorking()`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/packages/client-runtime/src/state/threadInbox.ts#L19-L20) 立刻返回 `false`，强行将父线程从 Working 区拉回用户 Inbox；甚至在用户手动 Snooze（静默）线程期间，[`threadRaisedHandWhileSnoozed()`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/packages/client-runtime/src/state/threadSettled.ts#L96-L118) 也会因 `pendingSubagentRequest != null` 提前打破静默！
   - **服务端 Reactor 唤醒父节点**：对于子线程的 `user_input` 提问，[`DelegatedTaskQuestionReactor.ts:35-62,177-219`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/apps/server/src/orchestration-v2/DelegatedTaskQuestionReactor.ts#L35-L62) 监听子线程的 `runtime-request.updated` 事件并自动向父线程派发唤醒消息（`queue_after_active`），让父 Agent 决定是自行代答还是转问人类；若子任务在父响应前就已终止或问题已被用户直接回答，[`cancelQueuedWakes()`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/apps/server/src/orchestration-v2/DelegatedTaskQuestionReactor.ts#L64-L93) 自动撤销排队中的过期唤醒。
   - **同步等待立即解除**：`delegate_task(mode: "wait")` 契约明确规定 *"A question or approval ends the wait"*（[`orchestratorMcp.ts:190,246-254`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/packages/contracts/src/orchestratorMcp.ts#L190)），直接返回 `hasPendingQuestion` 与 `pendingApproval`，避免父工具调用死等。
2. **OpenCode — 家族级 `attention()` 绝对压倒 `running()`**：
   - [`project-avatar-state.ts:53-95`](https://github.com/anomalyco/opencode/blob/4e0645ac7ab36282e9bc0e122b140046f7e8bdeb/packages/app/src/shell/layout/project-avatar-state.ts#L53-L95) 中，`sessionStatus()` 第一条判定即 `if (attention(ctx, sessionId, root, autoApprove)) return "input"`，扫描整个家族 `[sessionId, ...data.session.family(sessionId)]` 内所有待批权限（含自动审批放弃的项）与待答表单，严格排在 `running` 之前。
3. **ACP v2 — 独立 `sessionId` 权限直达客户端**：
   - 子会话发起 `session/request_permission` 与 `elicitation/create` 时携带子会话自己的 `sessionId`（[`subagents.mdx:165-195`](https://github.com/agentclientprotocol/agent-client-protocol/blob/69b215b69a45d4fad91a767aefe0cd3cbda7b8bb/docs/protocol/v2/subagents.mdx#L165-L195)），客户端直接向用户弹窗，且对父会话发 `session/cancel` 不会误取消后台子会话的待批请求（[`background-work.mdx:217`](https://github.com/agentclientprotocol/agent-client-protocol/blob/69b215b69a45d4fad91a767aefe0cd3cbda7b8bb/docs/rfds/v2/background-work.mdx#L217)）。
4. **OpenHands V1 SDK 的反面教训（Issue `#6999`）**：
   - [`S11-subagents-delegation.md:33,171-179`](https://github.com/OpenHands/software-agent-sdk/blob/f168c45ca764ef476b5ada7b5fd5a78b98574daf/.agents/skills/verify-sdk/references/feature-map/S11-subagents-delegation.md#L171-L179) 记录了一个真实生产回归：`TaskManager._run_until_finished` 在未配置 `confirmation_handler` 时，遇到子对话进入 `WAITING_FOR_CONFIRMATION` 竟直接再次调用 `run()` 视同批准（fail-open），且未向子对话传递父级 `security_analyzer`。这反向印证了**子节点的阻塞/审批信号绝不能在父层静默吞掉或默认放行**。

### 3.2 失败穿透与非预期失联翻态

- **失败穿透后台等待**：T3 Code 在两处硬性保证失败不被后台等待遮蔽：
  1. [`models.ts:287-289`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/packages/client-runtime/src/state/models.ts#L287-L289)：`parkAtIdle = backgroundWorkHoldsCompletion(...) && thread.status !== "failed"`，只要最新 Run 失败就绝不进入 `Waiting` 停靠态；
  2. [`Sidebar.logic.ts:1104-1114`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/apps/web/src/components/Sidebar.logic.ts#L1104-L1114)：注释明示 *"A failed run goes to the inbox even while background work holds the thread"*，`hasUnseenRunFailure` 排在 `backgroundWorkHoldsCompletion` 之前。
- **失联后台任务反向修正原回合结局**：当 T3 服务端重启或底层 Provider 进程意外退出（`BackgroundWorkLossCause = "server_restart" | "provider_exit"`）导致原已 `completed` 的父回合所依赖的 `awaited` 后台工作夭折时，[`RestartBackgroundNote.ts:276-287`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/apps/server/src/orchestration-v2/RestartBackgroundNote.ts#L276-L287) 的 `runOutcome()` 会将该 Run 的对外结局从 `completed` **翻转为 `interrupted`**，并自动注入重启续接提示（而非让线程静默停留在 `completed` 或永久挂在 `Waiting`）。
- **子异常不伪装为空成功**：OpenHands [`S11-subagents-delegation.md:26`](https://github.com/OpenHands/software-agent-sdk/blob/f168c45ca764ef476b5ada7b5fd5a78b98574daf/.agents/skills/verify-sdk/references/feature-map/S11-subagents-delegation.md#L26) 与 OpenCode [`subagent-report.ts:63-74`](https://github.com/anomalyco/opencode/blob/4e0645ac7ab36282e9bc0e122b140046f7e8bdeb/packages/core/src/session/execution/subagent-report.ts#L63-L74) 均保证：子代理任何非正常完成（异常、超步数、`STUCK`、`PAUSED`、中断、消息表损坏）都必须显式上报为错误/取消状态，绝不产出静默空成功。

### 3.3 防卡死（Stuck Prevention）与防闪烁（Anti-Flicker）工程护栏汇总

| 失控场景 | 框架护栏机制 | 一手源码定位 |
| :--- | :--- | :--- |
| **底层 Agent 丢失后台命令结束信号，导致永久卡在 `Working`/`Waiting`** | **静默超时强制释放**：T3 Code 对 Antigravity ACP 启用 `postSettleCommandHold: { timeout: "30 minutes" }`，明确注释：*"agy sometimes loses the terminal update or wake for a background command, which would hold the turn in Working forever."* | `t3code`: [`AntigravityAdapterV2.ts:308-312`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/apps/server/src/orchestration-v2/Adapters/AntigravityAdapterV2.ts#L308-L312)、[`packages/provider-acp/src/server/adapter.ts:774-782`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/packages/provider-acp/src/server/adapter.ts#L774-L782) |
| **PR 永远未配置 CI 或机器人无限刷评论导致永久监听** | **无信号超时 + 连续唤醒熔断**：`PULL_REQUEST_WATCH_NO_CHECKS_MS = 15 * 60_000`（15 分钟无 CI 上报即解除 `checksPending`）；`PULL_REQUEST_WATCH_WAKE_LIMIT = 10`（连续 10 次纯评论唤醒自动停止监听防死循环） | `t3code`: [`pullRequestWatch.ts:10-13,224-232,286-316`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/apps/server/src/orchestration-v2/pullRequestWatch.ts#L10-L13) |
| **原生子代理随父回合结束而未发终态事件（僵尸子代理）** | **孤儿子代理收割器**：`endOrphanedNativeSubagent()` 批量终结残留在活跃态的 `subagent` / `node` / `turnItem`；ACP v2 规定客户端在 `state == idle` 且收到显式 `background[]` 后，可将不在列表内的未完成 tool call/terminal 标为已废弃（abandoned） | `t3code`: [`subagentProjection.ts:480-556`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/packages/provider-core/src/server/subagentProjection.ts#L480-L556)；`ACP v2`: [`background-work.mdx:207`](https://github.com/agentclientprotocol/agent-client-protocol/blob/69b215b69a45d4fad91a767aefe0cd3cbda7b8bb/docs/rfds/v2/background-work.mdx#L207)；`Zed`: [`acp_thread.rs:8213-8242`](https://github.com/zed-industries/zed/blob/344bcda06a42124147911e689684d48a8853ef6b/crates/acp_thread/src/acp_thread.rs#L8213-L8242) |
| **会话删除或迁移后挂起的权限/表单永久无人可答** | **交互结算器**：`InteractionSettlement.settle()` 在会话删除/迁出时主动取消所有挂起 Form 并拒绝所有待批 Permission | `opencode`: [`interaction-settlement.ts:8-32`](https://github.com/anomalyco/opencode/blob/4e0645ac7ab36282e9bc0e122b140046f7e8bdeb/packages/core/src/session/interaction-settlement.ts#L8-L32) |
| **用户消息未被采纳（冷启动失败/旧壳残留）卡在 `queued`** | **排队启动宽限上限**：`QUEUED_TURN_START_GRACE_MS = 2 * 60_000`（双侧时钟偏移保护），超窗自动释放 | `t3code`: [`threadSettled.ts:41-70`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/packages/client-runtime/src/state/threadSettled.ts#L41-L70) |
| **子任务/后台任务刚结束、父续接 Run 尚未启动的毫秒空隙导致卡片闪烁** | **短期续接防抖宽限（Grace Window）**：T3 Code `WORKING_EXIT_GRACE_MS = 2_000`（仅延缓移出 Working 分区，遇审批/失败立即短路）与 `RELEASED_COMPLETION_GRACE_MS = 5_000`（延缓后台 wake 完成通知）；ACP v2 明确建议客户端在 `background` 清空后等待短 grace period 再判定 `quiet` | `t3code`: [`threadInbox.ts:131-143,235-261`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/packages/client-runtime/src/state/threadInbox.ts#L131-L143)、[`ThreadNotificationCoordinator.logic.ts:21-22,90-113`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/apps/web/src/components/ThreadNotificationCoordinator.logic.ts#L21-L22)；`ACP v2`: [`background-work.mdx:195,205`](https://github.com/agentclientprotocol/agent-client-protocol/blob/69b215b69a45d4fad91a767aefe0cd3cbda7b8bb/docs/rfds/v2/background-work.mdx#L195) |

---

## 问题 4：跨 Harness 信号不对称的拉平策略

底层 Harness（Claude Code、Codex、Antigravity/ACP、OpenCode、Pi）在后台任务与子代理信号上存在**结构性不对称**：
- **后台 Shell 语义分裂**：Claude Code 的 `Bash(run_in_background: true)` 立刻完成 tool call，把进程输出写入 `output_file`，且不报退出码；Codex 则保持 `commandExecution` item 为 `in_progress` 直到退出，但 `ThreadStatus` 无后台终端标记且后台终端不发退出事件（必须轮询 `thread/backgroundTerminals/list`）；Antigravity ACP 偶发丢失后台命令结束更新，且后台唤醒时会无 Open Prompt 直接流式回复。
- **子代理可见性分裂**：Codex 流式暴露真实子线程 ID 与完整生命周期；Claude Code SDK 报全量 `background_tasks_changed` 但原生 Hook 缺少部分字段且 `ScheduleWakeup` 不进入任务花名册；Antigravity ACP 不暴露子会话 ID。

面对这种不对称，成熟聚合框架形成了一套高度可复用的**三层吸收架构**：

### 4.1 T3 Code 的跨 Harness 适配实证

| Harness | 原生信号盲区 / 差异 | T3 Code 的具体吸收层与手段 | 一手源码 |
| :--- | :--- | :--- | :--- |
| **Claude Code** | `ScheduleWakeup` 不在 SDK 后台任务花名册中；花名册全量 `REPLACE` 会冲掉 Agent 标记的 `awaited` 位 | **Adapter 补齐**：维护独立 `awaitedBackgroundTasksByNativeThread` 跨越花名册重建，并在发布时合成 `CLAUDE_SCHEDULED_WAKEUP_TASK` 注入 `pendingBackgroundTasks` | [`ClaudeAdapterV2.ts:4598-4605,6953-6960,7114-7189`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L7114-L7189) |
| **Codex** | 子代理具备真实独立线程 ID 与生命周期 | **Adapter 直通 + Core 投影**：声明 `exposesSubagentThreadIds: true`、`emitsSubagentLifecycle: true`，直接投影为独立子线程与 `subagent` 行 | [`CodexAdapterV2.ts:429-432,1617-1642`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts#L429-L432) |
| **Antigravity (ACP)** | 不报子会话 ID；后台命令/定时器无 Prompt 触发唤醒；偶发丢命令结束更新 | **Adapter Flavor 声明 + Core 按需旁路读取**：在 `AcpAdapterV2Flavor` 开启 `deferFinalizeForBackgroundWork`、`toolOutlivesPrompt`、`subagentsIdleOnTurnCompletion`、`postSettleCommandHold: "30 minutes"`；并由 [`NativeChildWorkQuery.ts`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/apps/server/src/orchestration-v2/NativeChildWorkQuery.ts#L18-L114) 按需读取本机 profile 目录补全只读子工作记录 | [`AntigravityAdapterV2.ts:123-133,300-319`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/apps/server/src/orchestration-v2/Adapters/AntigravityAdapterV2.ts#L300-L319) |
| **Core 统一汇总** | 不同 Harness 有的报 `providerThread.pendingBackgroundTasks`，有的只报活跃 `turnItems`，PR Watch 归属服务端 | **Core 双源融合**：`derivePendingBackgroundWork()` 按 `taskId` 合并 `providerThreads.pendingBackgroundTasks`、`pendingBackgroundTurnItems(turnItems)` 与 `pullRequestWatchTasks(pullRequests)`，按 `childThreadId` 去重，向 UI 暴露唯一统一花名册 | [`orchestrationV2PendingBackgroundWork.ts:274-344`](https://github.com/pingdotgg/t3code/blob/60199474f8390671c98f4cec8cf7224e9da7c31b/packages/shared/src/orchestrationV2PendingBackgroundWork.ts#L274-L344) |

### 4.2 ACP v2 的“协议三态留白”原则

ACP v2 在 [`docs/rfds/v2/background-work.mdx:191-192,255-257,274-281`](https://github.com/agentclientprotocol/agent-client-protocol/blob/69b215b69a45d4fad91a767aefe0cd3cbda7b8bb/docs/rfds/v2/background-work.mdx#L191-L192) 中确立了一项极为关键的跨 Harness 契约原则：
- **`background: null / omitted` ≠ `background: []`**：缺省明确语义为“该 Adapter/Harness 不具备后台任务观测能力（unknown）”，客户端**禁止**据此把未完成工具调用清理为废弃或判定会话已安静；只有显式收到 `[]` 才代表确认无后台任务。
- **不强求工具调用生命周期一致**：正因为 Claude Code 在命令转后台时立刻将 Bash tool call 标为 `completed`、而 Codex 将命令 item 保持在 `in_progress`，ACP v2 放弃统一 tool call 状态，改为以进程实体 `terminal` 作为统一锚点（[`background-work.mdx:310-315`](https://github.com/agentclientprotocol/agent-client-protocol/blob/69b215b69a45d4fad91a767aefe0cd3cbda7b8bb/docs/rfds/v2/background-work.mdx#L310-L315)），让各 Adapter 忠实上报底层工具态。

---

## 对 `agent-monitor` 协议规范（`ADR-0001`、`ADR-0003` 与 `#13`）的设计启示与裁决建议

结合本项目的领域约束（单向只读非托管观测、六态二层 `Primary State + State Reason`、`Session` 顶层确定性聚合）以及上述 6 个框架的一手实证，现对 `working (waiting_background)`、`working (waiting_subagent)` 与 `idle (waiting_peer)` 的边界给出明确裁决建议。

### 1. 关键反例推演：为什么异步等待子代理的父节点绝不能标为 `working`？

先看一个直接关乎 `ADR-0003` 正确性的状态机推演：
- 根据 `ADR-0003` 已定稿的顶层聚合优先级：`waiting_input` > `working` > `error` > `stale` > `finished / idle`（即“只要仍有参与节点 `working`，局部子节点的 `error` 不抢占顶层，交由父节点消化”）。
- **假设**我们把「父回合已结束、正在等待异步子 Agent 回调」的父节点标为 **`working (waiting_subagent)`**：
  - 当子 Agent 正常工作时，顶层是 `working`（看似正常）；
  - **但一旦子 Agent 崩溃进入 `error`、或进程被强杀进入 `stale`（且未能自动唤醒父节点）**，因为父节点本身仍停在 `working (waiting_subagent)`，根据 `ADR-0003` 第 2 条，**整个 `Session` 的 `Aggregated State` 会被父节点的伪 `working` 死死压在 `working`，彻底遮蔽子节点的 `error` / `stale` 并永久卡死！**
- **相反**，若遵循 **T3 Code（`parkAtIdle`）+ OpenCode（父 `idle` + 家族 `running`）+ ACP v2（父 `idle` + 子驱动活跃）** 的一致架构——将异步等待子代理的父单实例标为 **`idle (waiting_subagent)`**：
  1. 子 Agent 在跑（`working`）→ `ADR-0003` 第 2 条自然将顶层 `Session` 聚合为 **`working`**；
  2. 子 Agent 需审批/提问（`waiting_input`）→ 第 1 条立即抢占冒泡为 **`waiting_input`**；
  3. 子 Agent 崩溃（`error`）或失联（`stale`）且无其他活跃子节点 → 全员不再 `working`，第 3 条**零延迟暴露顶层 `error` / `stale`**，零遮蔽、零卡死；
  4. 全部子 Agent 静默结束但未唤醒父节点 → 顶层安全回落至 `idle`（不会永远伪装 `working`）；
  5. 唯一残余边界（子刚结束、父在 100ms–1s 后被唤醒之间的抖动）→ 借鉴 T3 Code `WORKING_EXIT_GRACE_MS = 2_000` 与 ACP v2 quiet grace period，在 **Monitor Core** 或展示层增加极短（如 `2s`）的续接宽限窗口即可消除闪烁，且任何 `waiting_input` / `error` / `stale` 立即短路跳过宽限！

> **结论 1**：`working (waiting_subagent)` **必须严格限定为同步阻塞型子代理等待**（父回合自身执行栈仍打开，如同步工具调用未返回；此时父回合本身就在运行中，子崩溃也会同步返回工具错误或令父继续推进，不存在无唤醒卡死）。**异步派生后父回合暂歇等待子代理回调**，父单实例应归入 **`idle (waiting_subagent)`**，由子 `Agent Instance` 驱动 `Session` 聚合。

### 2. 核心裁决：异步非 Agent 后台任务（`waiting_background`）的两套方案对比与推荐

与子代理不同，**异步非 Agent 后台任务**（如后台 `cargo test` / `pytest`、Claude `ScheduleWakeup` 一次性定时唤醒、PR CI Check 等待、Antigravity 后台构建命令）**在拓扑中没有对应的子 `Agent Instance`**。如果父节点在等待它们期间单纯落回 `idle (waiting_background)`，在单 Agent 会话下整个 `Session` 的顶层 `Aggregated State` 就会变成 `idle`，导致用户在监控面板上把“正在等测试跑完自动回调的活跃任务”误判为“已经停工/空闲”。

基于一手调研，我们对比两套可行设计：

| 对比维度 | 方案 A（推荐）：有限 awaited 后台任务归 `working (waiting_background)`，常驻 Daemon/Cron 归 `idle`/`finished` | 方案 B（备选，ACP v2 风格）：单实例保持 `idle (waiting_background)`，新增正交后台摘要字段 |
| :--- | :--- | :--- |
| **与 `ADR-0001` 六态语义契合度** | **高度契合**：`working` 在 `GLOSSARY.md` 中定义为“正在自主推进工作而无需人类介入”，有限回调后台构建/测试完全符合该顶层判断；UI 可依据 `reason == waiting_background` 渲染为 T3 风格不脉冲的静默 `Waiting` 样式 | 需在 `Primary State` 之外再加一层 UI 必读字段（如 `awaited_background_count > 0`），削弱了“只看 6 个 `Primary State` 即可做顶层分栏”的极简契约 |
| **常驻 Dev Server / Cron 防卡死** | **强约束准入**：必须满足「有限 + 预期回调（awaited）」，显式排除 `daemon`/`dev_server`、周期 `cron`、`ambient` 维护任务与未确认 awaited 的普通后台 shell；并配静默超时退出护栏 | 天然不进入 `working`，但仍需区分哪些后台任务值得向用户展示“等待中” vs 忽略 `ambient` |
| **失败穿透防遮蔽** | 须明确规定：**`error` 永远优先于 `waiting_background`**（借鉴 T3 Code `parkAtIdle` 排除 `failed`），若最近回合已失败，即便仍有后台任务存活也必须暴露 `error` | 天然不遮蔽 `error` |
| **对既有 ADR 的改动量** | 仅需对 `ADR-0001` 末条做精准修订（将“异步后台任务”从一刀切 `idle` 细分为「有限 awaited 非 Agent 回调 → `working (waiting_background)`」与「常驻/非 awaited 后台 → 不拉起 `working`」） | 无需改 `ADR-0001` 主态归属，但需在 `#13` 协议信封与 `ADR-0003` 聚合摘要中新增一等正交字段 `background_work` |

**推荐采纳方案 A（修订 `ADR-0001` + 在 `#13` 补充轻量正交计数/三态能力声明）**，具体落地细则如下：

#### 推荐的完整状态与 `State Reason` 边界裁决表

| 等待场景 | 是否存在子 `Agent Instance` | 单实例规范态（`Primary State (State Reason)`） | `Session` 顶层 `Aggregated State` 归约结果 | 关键依据与护栏 |
| :--- | :--- | :--- | :--- | :--- |
| **同步等待子代理**（父工具调用/RPC 栈仍打开） | 是（或原生内联） | **`working (waiting_subagent)`** | `working`（若子阻塞则抢占为 `waiting_input`） | 维持 `ADR-0001`；对齐 OpenHands 同步委派与 T3 阻塞 wait |
| **异步等待子代理回调**（父回合已结束） | **是** | **`idle (waiting_subagent)`** | **由子 `Agent Instance` 驱动**（子跑→`working`；子阻塞→`waiting_input`；子崩/失联且无他活→`error`/`stale`） | 彻底杜绝伪 `working` 遮蔽子 `error`/`stale`；配 `2s` 续接防抖窗（借鉴 T3 Code + OpenCode + ACP v2） |
| **同级协作休眠**（Swarm / Team 等队友消息） | **是**（同 `Collaboration Group`） | **`idle (waiting_peer)`** | **由同组存活 `participant` 驱动**；全员静默则按 `ADR-0003` 落态 | 完全确认 `ADR-0001` & `ADR-0003` |
| **有限 awaited 非 Agent 后台任务**（显式回调构建/测试、一次性 `ScheduleWakeup`/Timer、CI 检查等待） | **否** | **`working (waiting_background)`** | `working`（UI 可按 `reason` 显示静默 `Waiting` 样式） | **三条硬护栏**：① 仅限有明确 awaited/有限回调证据（默认不把未知 shell 标为 awaited）② 回合 `error` 永远穿透，不被 `waiting_background` 覆写 ③ 设失联/静默超期上限（借鉴 T3 `postSettleCommandHold` 30m）回退至 `idle`/`stale` |
| **常驻 Daemon / Dev Server**（`npm run dev`、`IsDaemon=true`、未标 awaited 的后台 shell） | **否** | **不进入 `waiting_background`**；按回合真实结果落入 `finished (turn_completed)` 或 `idle` | `finished` / `idle`（可选在轻量摘要里附带只读 `background_processes_count` 供悬浮查看） | 对齐 T3 Code `backgroundWorkKindHoldsCompletion`、Vibe Kanban `run_reason != 'devserver'` |
| **周期性 Cron / Webhook**（跨回合持续触发） | **否** | **不进入 `waiting_background`**；触发间隙保持 `finished` / `idle`，触发当次新回合转 `working` | 触发间隙 `finished` / `idle`，执行当次 `working` | 对齐 T3 Code `ScheduledTaskService` 与 ACP v2 durable cron 排除规则 |
| **Harness 内部维护任务**（`ambient`：记忆整理、自动索引、内部 guardian/compact 后台扫） | **否** | **Adapter 层直接过滤，不改变主态** | 不影响聚合 | 对齐 ACP v2 `ambient` 排除规则与 `ADR-0003` 噪音过滤层 |

### 3. 对工单 `#13`（协议信封、轻量元数据与 JSON Schema）的直接落点建议

1. **采用 ACP v2 风格的「三态后台能力表达」**：在 `State Snapshot` 与 `Semantic Event` 轻量元数据中，若上报活跃后台非 Agent 任务列表/计数（如 `awaited_background_tasks`），必须显式区分 **`omitted / null`（Adapter 不支持观测，Core 视为未知，绝不借此强制清理）** 与 **`[] / 0`（Adapter 确认当前无待回调后台任务）**。
2. **明确 `State Reason` 枚举扩展**：在 `idle` 下补充 `waiting_subagent`（与 `waiting_peer` 并列，用于表达异步等待子代理回调但自身回合已结束的父节点）；将 `waiting_background` 归属调整至 `working`（或若团队最终选择方案 B，则保留在 `idle` 并在 `Session` 聚合摘要中新增 `awaited_background_count` 与 `has_awaited_background`）。
3. **在 `Monitor Core` 增设两项确定性状态机护栏**：
   - **失败穿透法则**：当实例收到明确回合失败事件进入 `error` 时，即便同期仍有 `waiting_background` 线索，主态保持 `error` 不被降级回 `working (waiting_background)`；
   - **短期续接防抖窗（建议 `2000ms`，可配置）**：当最后一个活跃子代理或 `awaited` 后台任务刚结束且尚未出现 `waiting_input` / `error` / `stale` 时，可选在顶层聚合输出提供防抖宽限，避免“子任务完成 → 父任务 200ms 后唤醒”造成监控卡片频繁闪烁；一旦出现 `waiting_input`、`error` 或用户显式 `turn.interrupted`，立刻零延迟短路退出宽限。
4. **跨 Harness 责任切分写入协议契约**：
   - **Adapter 层**：负责按 Harness 原生特性过滤 `ambient` 噪音与 `dev_server`/持久 `cron`，补齐已知确定性缺口（如 Claude `ScheduleWakeup` 合成信号、Codex 后台终端轮询/区分、Antigravity ACP 后台命令超时清理），但**不做猜测性推断**（无法确认是否 `awaited` 的后台 shell 一律默认 `awaited = false`）。
   - **Monitor Core 层**：统一消费各 Adapter 上报的 `Semantic Event` 与拓扑边，基于子 `Agent Instance` 拓扑自动驱动父子异步聚合，并为 `working (waiting_background)` 实施统一的最大静默/失联超期降级（防永久卡死）。
