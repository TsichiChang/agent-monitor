# 01 — 状态模型与单 Agent 归约器契约

本文档定义单个 **Agent Instance** 的六态二层状态模型、生命周期边界、**Turn-End Classifier** 同步判定契约、非人类等待分层、状态迁移表、**Pending Blocker** 并发保护、乱序高水位防御以及 **State Snapshot** 融合规则。

规范决策依据：[ADR-0001](../adr/0001-six-state-two-layer-agent-state-model.md)、[ADR-0002](../adr/0002-hybrid-event-snapshot-reducer-and-transition-contract.md)。

---

## 1. 六态二层状态模型

每个 **Agent Instance** 的可观测运行状态由一个规范 **Primary State**（必选）和一个规范 **State Reason**（可选，读模型中未指定或不可识别时统一规范化为 `"unknown"`）共同组成，并附带正交的生命周期标志 `lifecycle`（`"alive" | "ended"`）。

### 1.1 Primary State 与 State Reason 规范矩阵

| Primary State | 语义定位 | 规范 `State Reason` 枚举 | 允许的 `lifecycle` |
| :--- | :--- | :--- | :--- |
| **`idle`** | 存活、无活跃执行回合、未被人类阻塞且尚未进入本轮完成态 | `initialized`、`user_interrupted`、`waiting_subagent`、`waiting_peer`、`unknown` | 仅 `alive` |
| **`working`** | 正在自主推进工作，无需人类介入 | `running`、`retrying`、`compacting`、`waiting_subagent`、`waiting_background`、`classifying`、`unknown` | 仅 `alive` |
| **`waiting_input`** | 必须由人类操作或回复才能继续推进 | `permission_approval`、`user_question`、`auth_or_trust`、`awaiting_reply`、`unknown` | 仅 `alive` |
| **`finished`** | 当前回合工作已完成，或整个实例生命周期正常/主动结束（可重入 `working`） | `turn_completed`（`alive`）；`exited`、`cancelled`（`ended`）；`unknown`（`alive` 或 `ended`） | `alive` 或 `ended` |
| **`error`** | 遭遇明确可证实的执行失败、配额耗尽、系统错误或确凿崩溃（交互态可恢复） | `api_error`、`quota_exhausted`、`runtime_error`、`unknown` | `alive` 或 `ended` |
| **`stale`** | 非托管观测失联或无报错证据的进程异常失活 | `heartbeat_timeout`、`adapter_disconnected`、`process_lost`、`unknown` | 仅 `alive`（非终态，支持自愈复活或迟到证据原地收敛至 `ended`） |

#### 规范约束

- 遇到特定 **Harness** 的观测盲区时，**Adapter** `MUST` 保持 **Primary State** 稳定，并 `MAY` 省略 `reason` 或填写 `"unknown"`。
- 按 Tolerant Reader 原则，当 **Monitor Core** 收到当前版本不认识的 `reason` 字符串（满足小写 snake_case 格式）时，`MUST` 将其规范化为 `"unknown"`，不得拒收整帧。
- **失败与主动取消严格分离**：
  - 任何明确可证实的失败（API 报错、重试耗尽、配额耗尽、运行时崩溃、Subagent failed）`MUST` 进入 `error`，`MUST NOT` 静默折叠进 `finished`。
  - 任何用户主动中断（`Esc`/`Ctrl-C`）进入 `idle (user_interrupted)`；任何非失败主动结束或取消（`/exit`、任务取消、Swarm `kill`）进入 `finished (exited)` 或 `finished (cancelled)`，`MUST NOT` 归入 `error`。
  - 无报错证据的进程异常消失（如 `SIGKILL`、直接关闭终端）`MUST` 归入 `stale (process_lost)`，`MUST NOT` 误报 `error`。

### 1.2 生命周期边界（`alive` vs `ended`）

**Monitor Core** 为每个 **Agent Instance** 维护正交的 `lifecycle` 字段：

- **`alive`**：包括全部 `idle`、`working`、`waiting_input`、`stale`，以及存活待命的 `finished (turn_completed)` 与存活可恢复的交互态 `error`（`fatal: false`）。仅处于 `alive` 的非 `stale` 实例会受 **Liveness Lease** 或 **Process Fingerprint** 探活约束而衰减为 `stale`。
- **`ended`**：包括 `finished (exited)`、`finished (cancelled)` 以及确凿崩溃退出的 `error`（`instance.ended(crashed)` 或 `error.occurred(fatal: true)` 或 `state.snapshot(error, lifecycle: "ended")`）。
  - `ended` 实例 `MUST NOT` 衰减为 `stale`。
  - `ended` 实例并非绝对不可逆：收到显式新一轮执行信号（`turn.started`、`instance.started`、协作唤醒或高权威 `working`/`waiting_input` 快照）时，`MUST` 重返 `alive` 并推进至目标态（如 `working (running)`）。

---

## 2. 非人类等待分层契约

协议不为非人类等待单设顶层 **Primary State**，而是依据“是否有独立子 **Agent Instance** 在拓扑中撑起聚合活跃态”进行严格分层：

### 2.1 保留在 `working` 的内部与有限等待

- `working (retrying)`：429/529 限流重试或额度退避。
- `working (compacting)`：上下文压缩。
- `working (waiting_subagent)`：父实例在**同步阻塞型工具调用**期间等待子代理返回。
- `working (waiting_background)`：父实例等待**有限 `awaited` 非 Agent 后台任务**（如预期结束并回调的后台构建、测试、脚本）。因无子 **Agent Instance** 托底，必须由本实例维持 `working`，并强制遵守三条护栏：
  1. **排除常驻与非 awaited 任务**：常驻 `dev_server` / `daemon`、周期 `cron`、`ambient` 内部维护与非 awaited 后台 shell `MUST NOT` 触发 `working (waiting_background)`，回合结束应正常收束至 `finished` 或 `idle`。
  2. **`error` 永远穿透**：发生 `error.occurred` 时 `MUST` 立即进入 `error`，`MUST NOT` 被 `waiting_background` 掩盖或覆写。
  3. **取消默认硬超时，透传任务元数据**：**Monitor Core** `MUST NOT` 对 `working (waiting_background)` 施加默认硬性静默超时自动降级；协议通过 `background_task_count`、`background_tasks[{ id, label?, started_at? }]` 与 `state_since` 向上游透传数量与各任务运行时长，由具备任务句柄的 **Adapter** 按端主动探活并在任务异常消失且漏报收尾时发送 **State Snapshot** 纠偏。

### 2.2 归入单实例 `idle` 的异步协同等待

- `idle (waiting_subagent)`：父实例自身回合已收束、正等待**异步**子代理回调。单实例归入 `idle` 可确保子代理崩溃或失联时不被父节点伪 `working` 遮蔽，活跃期间由子 **Agent Instance** 通过多 Agent 聚合规则统一拉起顶层 `working`。
- `idle (waiting_peer)`：Swarm / Team 成员休眠等待队友消息唤醒。

---

## 3. 同步完成度判定（Turn-End Classifier）契约

**Turn-End Classifier** 是可选的、模型无关的同步语义判定组件，完全由 **Monitor Core** 统一调度与降级（**Adapter** `MUST NOT` 自行调用分类器）：

1. **启用条件**：仅当 **Monitor Core** 已启用 **Turn-End Classifier**、收到实时 `turn.ended` 且满足 `payload.skip_classifier != true` 且 `payload.last_assistant_excerpt` 非空时触发。
2. **同步判定窗口**：
   - 收到符合条件的 `turn.ended` 时，**Monitor Core** `MUST` 将实例转入 `working (classifying)`（不先落入 `finished`），并递增单调计数器 `turn_generation`，以当前 `turn_generation` 发起异步判定调用。
   - 若判定在超时窗口内正常返回，且实例当前的 `turn_generation` **严格等于**发起判定时的值：
     - 判定为「工作已完成」→ 一次性落入 `finished (turn_completed)`（`lifecycle: "alive"`）；
     - 判定为「等待用户回复」→ 一次性落入 `waiting_input (awaiting_reply)`（`lifecycle: "alive"`）。
3. **抢占保护（Preemption Guard）**：在 `working (classifying)` 等待判定返回期间，一旦收到任何新的有效事件或更高水位的活体快照（例如用户立刻发来下一轮 `turn.started`、出现 `hitl.requested`、`turn.interrupted`、`error.occurred` 或 `instance.ended`），**Monitor Core** `MUST` 立即按新事件推进状态并递增 `turn_generation`；随后迟到的旧代次分类结果 `MUST` 被静默丢弃。
4. **超时与失败降级**：若未启用 **Turn-End Classifier**、`skip_classifier: true`、缺少 `last_assistant_excerpt`、判定超时或判定器调用异常，**Monitor Core** `MUST` 直接沿纯 **Hard Signal** 默认路径落入 `finished (turn_completed)`，`MUST NOT` 阻塞状态机或误报 `error`。
5. **冷启动禁触**：通过 `state.snapshot`（特别是冷启动/中途接入）发现的存量 `idle` 或 `finished` 实例，`MUST NOT` 触发 **Turn-End Classifier**（见 [04-liveness-bootstrap-and-cutover.md](./04-liveness-bootstrap-and-cutover.md)）。

---

## 4. 单 Agent 状态机归约规则

### 4.1 职责与事件发射规则

- **Monitor Core** 为每个 `instance_id` 持有唯一状态机状态（对应 `Canonical Read Model` 中的 `InstanceState`）。
- 每当 `(primary_state, reason)` 二元组或 `lifecycle` 发生变化时，**Monitor Core** `MUST` 更新 `state_since` 为该事件有效时间戳（受单调性约束）并发射一次状态变更通知；纯心跳或未改变 `(primary_state, reason, lifecycle)` 的重复信号仅刷新 `last_seen_at` 与必要元数据。
- **单调 `turn_generation` 计数契约**：实例初始 `turn_generation = 0`；以下情形各严格递增 `1`（同一事件只计一次）：
  1. 收到 `turn.started`（开启新回合，含抢占正在进行的 `working (classifying)`）；
  2. 收到符合分类器触发条件的 `turn.ended` 并进入 `working (classifying)`（作为本次判定调用的唯一代次令牌）；
  3. 处于 `working (classifying)` 期间被任意其他有效事件或活体快照抢占（如 `turn.interrupted`、`hitl.requested`、`error.occurred`、`instance.ended`、`turn.activity`）。
  当匹配当前 `turn_generation` 的分类器结果正常返回或超时降级收束时，不再额外递增。

### 4.2 Semantic Event 规范迁移表

| Semantic Event | 典型前置态（规范主路径） | 目标 `(primary_state, reason)` | `lifecycle` | 附加副作用 |
| :--- | :--- | :--- | :--- | :--- |
| `instance.started` | 不存在 / `ended` / `stale` | `idle (initial_reason ?? initialized)` | `alive` | 初始化/刷新 `process`、`topology`、`metadata`、`blind_spots`；清空旧 `pending_blockers` |
| `turn.started` | `idle` / `finished` / `error` / `waiting_input` / `stale` | `working (running)` | `alive` | `turn_generation += 1`；清空 `awaiting_reply` 及匿名阻塞（若曾由人类回复驱动）；刷新 `error` 消化水位（见文档 03） |
| `turn.activity` | `working` / `waiting_input`（仅无具名阻塞时） / `stale` / `error (alive)` | `working (running)`（若当前处于 `retrying`/`compacting`/`waiting_subagent`/`waiting_background` 且未显式结束，见下方说明） | `alive` | 刷新 `activity_summary`/`tool_name`；**若 `pending_blockers` 中存在具名阻塞（含 `blocker_id`），`MUST NOT` 清空具名阻塞，保持 `waiting_input`**；若仅有匿名阻塞且无具名阻塞，则清空匿名阻塞并迁入 `working (running)` |
| `retry.started` | `working` | `working (retrying)` | `alive` | 刷新 `activity_summary` / `error_code` |
| `retry.ended` | `working (retrying)` | `working (running)` | `alive` | 若当前仍为 `working (retrying)` 则回到 `working (running)` |
| `compact.started` | `working` / `idle` / `finished (turn_completed)` | `working (compacting)` | `alive` | 刷新 `activity_summary` |
| `compact.ended` | `working (compacting)` | `working (running)`（若在回合内）或回到前态 | `alive` | 无活跃回合时若未收到新活动可由后续事件/快照收束 |
| `subagent_wait.started` | `working` | `working (waiting_subagent)` | `alive` | 同步阻塞等待子代理工具返回 |
| `subagent_wait.ended` | `working (waiting_subagent)` | `working (running)` | `alive` | 同步等待解除，恢复常规执行 |
| `background_wait.started` | `working` / `idle` / `finished (turn_completed)` | `working (waiting_background)`（**若当前为 `error` 则保持 `error` 不覆写**） | `alive` | 以载荷中的 `background_tasks` / `background_task_count` 全量幂等覆盖当前后台任务列表 |
| `background_wait.ended` | `working (waiting_background)` | 若剩余计数 `> 0` 保持 `working (waiting_background)`；否则迁至 `working (running)` 或由紧随事件收束 | `alive` | 以载荷中的剩余列表覆盖（未给出则置空且计数归 `0`） |
| `hitl.requested` | `working` / `idle` / `waiting_input` / `error (alive)` | `waiting_input (payload.kind)` | `alive` | 将阻塞项写入 `pending_blockers`（具名按 `blocker_id` 幂等覆盖，匿名写入单一匿名槽位） |
| `hitl.resolved` | `waiting_input` | 若 `pending_blockers` 移出后仍非空，保持 `waiting_input`（`reason` 取剩余首项 `kind`）；若已清空，转 `working (running)` | `alive` | 指定 `blocker_id` 时仅移除对应项；`clear_all: true` 清空全部；省略 `blocker_id` 时移除匿名槽位（若无匿名槽位但有匹配 `kind` 则移除最早一项） |
| `turn.ended` | `working` | 满足分类器触发条件 → `working (classifying)`；否则 → `finished (turn_completed)` | `alive` | 回合已明确结束，清空本轮 `pending_blockers`；满足分类器触发条件时 `turn_generation += 1`；最终落入 `finished (turn_completed)` 时同步更新 **Root Instance** 错误消化水位 |
| `turn.interrupted` | `working` / `waiting_input` / `error (alive)` | `idle (user_interrupted)` | `alive` | 清空 `pending_blockers`；若正处于 `working (classifying)` 则 `turn_generation += 1`；同步更新 **Root Instance** 错误消化水位 |
| `idle.entered` | `working` / `finished (turn_completed)` / `idle` | `idle (payload.reason)`（`waiting_subagent` 或 `waiting_peer`） | `alive` | 明确进入异步子代理等待或协作休眠；若当前为 `error (alive)` 则**不得**洗白，须保留 `error` |
| `error.occurred` | 任意 | `error (payload.kind)` | `fatal == true` → `ended`；否则 `alive` | 清空 `pending_blockers`；若正处于 `working (classifying)` 则 `turn_generation += 1`；记录 `error_code` / `error_message`；永远穿透 `working (waiting_background)` |
| `instance.ended` | 任意 | `exited` → `finished (exited)`；`cancelled` → `finished (cancelled)`；`crashed` → `error (runtime_error)` | `ended` | 清空 `pending_blockers` 与 `background_tasks`；若正处于 `working (classifying)` 则 `turn_generation += 1`；可原地收敛 `stale` 实例 |
| `topology.linked` | 任意 | 不改变 `(primary_state, reason, lifecycle)` | 不变 | 按 `explicit > heuristic` 与无环校验更新拓扑边与 **Session** 归属（见文档 03） |

#### `turn.activity` 在细分子态下的行为约定

- 当实例当前处于 `working (retrying)`、`working (compacting)`、`working (waiting_subagent)` 或 `working (waiting_background)` 时，普通的轻量心跳型 `turn.activity`（未指明恢复常规执行）可刷新 `activity_summary`/`last_seen_at`；若 `tool_name` 变化或明确进入常规工具执行，推荐由 **Adapter** 先发对应的 `*.ended` 事件，避免隐式提前清除细分子原因。

### 4.3 宽容跃迁与诊断标记（Permissive Transitions）

在非托管多源观测下，中途接入或 Hook 丢失导致跳过前置事件（例如未见 `turn.started` 即直接收到 `hitl.requested`、`turn.ended` 或 `instance.ended`）属于正常边界：

- **Monitor Core** `MUST NOT` 因前置态不在规范主路径中而拒绝合法事件或将实例卡死在旧态。
- 收到缺失前置事件的合法 **Semantic Event** 时，Reducer `MUST` 直接确定性跃迁至目标状态，并在 `InstanceState.diagnostics.skipped_intermediate` 中标记 `true`（在收到下一条沿规范主路径到达的迁移后可重置为 `false`）。

---

## 5. Pending Blocker 并发保护规则

单个 **Agent Instance** 往往并发执行多个工具（如并行读文件与一个待批写命令），因此 `waiting_input` 的持续边界由 `pending_blockers` 集合精确界定：

1. **具名阻塞（带 `blocker_id`）**：
   - `hitl.requested` 携带 `blocker_id` 时，以 `blocker_id` 为键幂等写入 `pending_blockers`。
   - 只要 `pending_blockers` 中仍存在至少一个具名阻塞，**并行工具发出的 `turn.activity` `MUST NOT` 清空具名阻塞，也 `MUST NOT` 将状态拉回 `working`**。
   - 具名阻塞仅可由以下路径移除：匹配 `blocker_id` 的 `hitl.resolved`、`hitl.resolved(clear_all: true)`、`turn.ended`、`turn.interrupted`、`error.occurred`、`instance.ended`、从 `stale` 复活重置，或显式携带 `pending_blockers` 数组的高权威 `state.snapshot`。
2. **匿名阻塞（省略 `blocker_id`）**：
   - 当某 **Harness** 无法提供唯一阻塞 ID 且未在 **Adapter** 层合成稳定伪 ID 时，写入单一匿名槽位。
   - 后续的 `hitl.resolved`、`turn.activity`、`turn.started` 或活跃 `state.snapshot` 可解除匿名槽位。
   - **Adapter 映射要求**：当原生阻塞事件缺少唯一标识（如 `claude` `PermissionRequest` 不带 `tool_use_id`）但并发工具易产生 `turn.activity` 时，对应 **Adapter** `SHOULD` 在映射层合成稳定伪 `blocker_id` 以获得具名阻塞保护。
3. **`awaiting_reply` 的解除**：由 **Turn-End Classifier** 产生的 `waiting_input (awaiting_reply)` 不写入 `pending_blockers` 集合；收到新一轮 `turn.started`、`turn.activity`、`turn.interrupted`、`instance.ended` 或活跃快照时直接解除。
4. **Hook 推断提问提示（按 `adapter_id` 独立撤回）**：当短命 Hook 来源发送省略 `pending_blockers` 且 `confidence == "inferred"` 的 `state.snapshot(waiting_input, reason: "user_question")` 时（用于并发交互式提问在缺失原生阻塞流时的轻量提示），**Monitor Core** 按 `adapter_id` 独立记录该推断提示；已确认的 `pending_blockers` 优先级始终高于推断提示。收到同一 `adapter_id` 的 `turn.activity` 仅撤回该来源的推断提示（若仍有其他来源的推断提示或已确认阻塞则继续保持 `waiting_input`）；进入新一轮 `turn.started`、收到显式携带 `pending_blockers` 的快照或离开 `waiting_input` 时清空全部推断提示。

---

## 6. 幂等去重与乱序高水位裁决

多源异步信号（如长连接 Daemon + 异步 Hook + 磁盘轮询）可能以乱序或重复形式抵达 **Monitor Core**，Reducer `MUST` 按以下顺序执行防乱序裁决：

1. **幂等去重**：**Monitor Core** `MUST` 按 `(adapter_id, event_id)` 维护有界滑动去重窗口（推荐每 `adapter_id` 至少保留最近 `10,000` 条或 `5 分钟`）；命中重复时直接丢弃且不产生任何状态副作用。
2. **同源单调 `seq` 校验（按 `adapter_epoch` 隔离）**：
   - **Persistent Adapter** 在单个 `adapter_epoch` 内发出的帧携带严格单调递增的 `seq`（`>= 1`）。
   - 对于同一 `(adapter_id, adapter_epoch)`，若新帧 `seq <= last_seq_for_epoch`，`MUST` 判定为过期帧拒绝状态变更。
   - 当同一 `adapter_id` 通过新的 `adapter.hello` 声明**新的 `adapter_epoch`** 时，**Monitor Core** `MUST` 重置该 `adapter_id` 的 `seq` 水位，首帧快照按跨源 `occurred_at` 参与裁决，随后在新代际内恢复单调 `seq` 校验。
3. **跨源高水位与 `50ms` 并发窗口**：
   - 设实例当前高水位时间戳为 `high_water_occurred_at`，新到达帧时间戳为 `T`：
   - 若 `T < high_water_occurred_at - 50ms`：判定为**过期帧**，**拒绝改写 `primary_state` / `reason` / `lifecycle` / `pending_blockers`**（若是 `state.snapshot`，仍执行文档 04 规定的单调元数据与拓扑补齐）。
   - 若 `T > high_water_occurred_at + 50ms`：正常采纳并推进 `high_water_occurred_at = T`。
   - 若 `|T - high_water_occurred_at| <= 50ms`（并发抖动容忍窗口）：按以下二级确定性规则裁决：
     1. **源权威优先级（Source Authority）**：
        `daemon == extension == acp (tier 3) > hook (tier 2) > file_watcher == poller (tier 1)`
        较高权威源可覆写并发窗口内较低权威源的状态；较低权威源不得回滚较高权威源。
     2. **语义阶段序（Phase Order，同权威层内）**：
        同一回合内并发到达时，较晚生命周期阶段胜出：
        `instance.ended` / `error.occurred` > `turn.ended` / `turn.interrupted` / `idle.entered` > `hitl.requested` / `hitl.resolved` > `turn.activity` / `retry.*` / `compact.*` / `subagent_wait.*` / `background_wait.*` > `turn.started` > `instance.started` > `state.snapshot`。

---

## 7. State Snapshot 融合与四条保护规则

`state.snapshot` 用于冷启动/中途接入建态、从 `stale` 复活以及跨主态纠偏，但 `MUST NOT` 无条件覆盖当前状态。除遵守第 6 节高水位规则与文档 04 的元数据分离合并外，**Monitor Core** `MUST` 严格强制执行以下四条快照保护规则：

1. **规则 1（防粗快照 `idle` 回冲本轮完成态/追问态）**：
   当实例当前处于 `finished (turn_completed)` 或 `waiting_input (awaiting_reply)`（且 `lifecycle == "alive"`）时，来自粗粒度快照源（如 `file_watcher` / `poller` / `hook` 状态栏）的 `state.snapshot(primary_state: "idle")` `MUST NOT` 将其回冲为 `idle`（除非快照来自高权威源且明确指示了新的用户中断 `reason: "user_interrupted"`、等待异步子代理 `waiting_subagent` 或协作休眠 `waiting_peer`）。
2. **规则 2（防静止快照洗白活跃 `error`）**：
   当实例当前处于 `error` 且 `lifecycle == "alive"` 时，**任何来源**的活体 `state.snapshot(primary_state: "idle" | "finished", lifecycle: "alive")` `MUST NOT` 将其覆盖回 `idle` 或 `finished`（典型场景：`agy` Swarm 成员配额耗尽后状态表仍报 `waiting`）。离开 `error (alive)` `MUST` 凭真实推进信号（`turn.started`、`turn.activity`、`hitl.requested`、`state.snapshot(working | waiting_input)`）或显式中断/退出（`turn.interrupted`、`instance.ended`）。
3. **规则 3（同主态不降级精细 `State Reason`）**：
   当快照与当前状态具有相同的 `primary_state`（且同为 `alive`），若实例已持有非 `"unknown"` 的明确 `reason`（如 `working (retrying)`、`waiting_input (permission_approval)`），而快照省略 `reason` 或仅提供 `"unknown"`，**Monitor Core** `MUST` 保留原有精细 `reason`，不得降级为 `"unknown"`。
4. **规则 4（已终止态防残留文件 `idle` 快照诈尸）**：
   当实例当前处于 `lifecycle == "ended"`（如 `finished (exited | cancelled)` 或确凿崩溃的 `error`）时，低权威源（`file_watcher` / `poller`）因磁盘残留会话文件上报的 `state.snapshot(primary_state: "idle")` `MUST` 被拒绝改写状态；复活 `ended` 实例须凭显式新一轮信号（`turn.started`、`instance.started`）或高权威活跃态快照（`working` / `waiting_input`）。
