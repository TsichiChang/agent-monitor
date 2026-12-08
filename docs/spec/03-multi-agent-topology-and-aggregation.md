# 03 — 多 Agent 拓扑模型与顶层会话聚合契约

本文档定义 **Session** 顶层分组边界、双维拓扑（派生边 + **Collaboration Group**）、三层节点参与度过滤、确定性 **Aggregated State** 优先级与历史错误消化退场规则、动态拓扑合并缓冲以及孤儿节点保留策略。

规范决策依据：[ADR-0003](../adr/0003-multi-agent-session-topology-and-aggregation-contract.md)。

---

## 1. Session 边界与锚定契约

- **与目录及进程边界正交**：**Session** 是顶层观测分组与状态聚合的唯一边界。`cwd` / `workspace_root` 仅作 UI 展示分组元数据，**Monitor Core** `MUST NOT` 凭相同目录或相同 OS PID 自动合并不同会话。
- **有主会话（Root-Anchored Session）**：存在 **Root Instance** 时，由该实例锚定 **Session**（`root_instance_id` 非空）。会话中途启动团队协作或 Swarm 时，`MUST` 在原 **Session** 上原地挂载 `group_id`，`MUST NOT` 更换 `session_id`。
- **无主对等协作组（Peer-Anchored Session）**：当多个同级成员属于同一 **Collaboration Group** 且无主导根节点（如无主 `pi-teams`）时，允许 `root_instance_id = null`，以 `(harness, group_id)` 锚定唯一 **Session**。
- **会话分叉独立建组**：通过 `/fork`、`/clone` 等操作派生出的新交互会话 `MUST` 独立成为新的 **Session**，仅在 `topology.forked_from` 中保留可选血缘引用，不并入原 **Session** 聚合。
- **跨 Harness 边界**：协议数据结构允许 `parent_instance_id` 引用任意规范 `instance_id`，但 v1 各端 **Adapter** `SHOULD` 仅上报本 **Harness** 内的可证实拓扑关系，不做跨 **Harness** 启发式猜测。

---

## 2. 双维拓扑与三层参与度分类

### 2.1 双维拓扑归属

每个 **Agent Instance** 可同时或分别携带两条正交拓扑维度：

1. **派生边（`parent_instance_id`）**：表达树状创建/委派关系（Subagent、嵌套 Workflow、Coordinator→Worker）。
2. **Collaboration Group（`group_id` + 可选 `member_name`、`role`）**：表达平级协作或共享消息板归属（`claude` Agent Teams、`agy` Swarm、`pi-teams`）。

### 2.2 三层节点过滤与参与度

| 层级 | 对应 `participation` | 归属处理 | 聚合参与度 |
| :--- | :--- | :--- | :--- |
| **系统内部噪音**（如 `codex` `guardian` / `compact` / `memory_consolidation`、`pi` `parentToolCallId` 嵌套工具） | （由 **Adapter** 过滤，不上报为独立实例） | 过滤或折叠为父实例 **State Reason** | 不进入拓扑，不参与聚合 |
| **业务执行节点（默认）** | `"participant"` | 正常进入 **Session** 拓扑 | 完整参与顶层 **Aggregated State** 聚合 |
| **编排辅助节点（Auxiliary Instance）**（如 `agy` Swarm `narrator` / `monitor`） | `"auxiliary"` | 保留在 **Session** 拓扑中供展开检查 | **默认不参与顶层聚合**；仅当自身处于 `alive` 且 `primary_state == "waiting_input"` 时**例外向上冒泡** |

---

## 3. 确定性顶层 Aggregated State 归约规则

设某个 **Session** 的参与聚合集合 `P` 为全部 `participation == "participant"` 的成员，辅助冒泡集合 `A_hitl` 为全部 `participation == "auxiliary"` 且 `lifecycle == "alive"` 且 `primary_state == "waiting_input"` 的成员。**Monitor Core** `MUST` 严格按以下确定性优先级计算 `aggregated_state`：

### 3.1 五级优先级裁决

1. **Priority 1 — `waiting_input`**：
   若 `P` 中存在任一 `lifecycle == "alive"` 且 `primary_state == "waiting_input"` 的节点，**或** `A_hitl` 非空 → `aggregated_state = "waiting_input"`。
2. **Priority 2 — `working`**：
   否则，若 `P` 中存在任一 `lifecycle == "alive"` 且 `primary_state == "working"` 的节点 → `aggregated_state = "working"`（即使 **Root Instance** 已处于 `error`、`stale` 或 `ended`，顶层仍保持 `working`，并通过摘要中的 `root_state` 与 `has_degraded_nodes` 暴露降级）。
3. **Priority 3 — 未消化 `error`**（此时已无任何 `waiting_input` 或 `working` 节点）：
   满足以下任一条件 → `aggregated_state = "error"`：
   - **Root Instance** 自身 `primary_state == "error"`（无论 `alive` 或 `ended`）；
   - `P` 中存在任一 `lifecycle == "alive"` 且 `primary_state == "error"` 的节点；
   - `P` 中存在**未消化（undigested）**的 `lifecycle == "ended"` 且 `primary_state == "error"` 的非 Root 节点（消化判定见第 3.2 节）。
4. **Priority 4 — `stale`**：
   否则，若 **Root Instance** 或 `P` 中任一 `lifecycle == "alive"` 节点处于 `primary_state == "stale"` → `aggregated_state = "stale"`。
5. **Priority 5 — `finished` vs `idle`**：
   - 若存在 **Root Instance**：直接以 **Root Instance** 自身的 `primary_state`（`"finished"` 或 `"idle"`）为准；已终止的 `finished (exited | cancelled)` 非 Root 节点 `MUST NOT` 拉起顶层主态。
   - 若为无主对等 **Collaboration Group**（`root_instance_id == null`）：若 `P` 中存在 `alive` 的 `finished` 节点，或 `P` 全员均以 `finished` 终止 → `aggregated_state = "finished"`；否则 → `aggregated_state = "idle"`。

### 3.2 历史 `ended (error)` 子节点消化退场规则

为防止上一回合崩溃并已被主节点重试/兜底或被用户接管的历史子节点永久污染后续回合，定义**错误消化水位**：

- **有主 Session（`root_instance_id != null`）**：
  - **Monitor Core** 为 **Root Instance** 维护 `error_digestion_watermark`（时间戳），每当 **Root Instance** 发生以下任一事件时将其推进至该事件时间戳：
    1. `turn.started`（开启新一轮推进）；
    2. 落入 `finished (turn_completed)`（本轮工作顺利完成）；
    3. `turn.interrupted`（用户 `Esc`/`Ctrl-C` 主动中断接管）。
  - 某个非 Root 节点的 `ended (error)` 若满足 `node.ended_at > root.error_digestion_watermark`（或尚无水位），视为**未消化**并参与 Priority 3 聚合；一旦满足 `node.ended_at <= root.error_digestion_watermark`，该节点**自动退出顶层聚合**，仅保留在 `instances[]` 拓扑历史中。
- **无主对等组（`root_instance_id == null`）**：
  - 采用「存活队友善后消化」策略：设 `max_peer_completed_at` 为所有当前 `alive` 且 `participation == "participant"` 成员最近一次落入 `finished (turn_completed)` 的最大时间戳。
  - 某个 `ended (error)` 成员仅在其崩溃时间晚于 `max_peer_completed_at`（或尚无存活队友完成新一轮）时视为未消化；一旦有存活队友在其崩溃后完成新一轮 `finished (turn_completed)`，历史崩溃节点退出顶层聚合。

### 3.3 轻量健康摘要一致性

`SessionAggregate` `MUST` 同步产出以下摘要字段，且与消化规则保持严格一致：

- `counts_by_state`：统计当前 **Session** 内所有成员（或参与聚合口径——注：规范约定统计 `instances[]` 中处于活跃或未消化状态的各主态计数，实现应对全部 `instances[]` 的当前 `primary_state` 按六态计数以便展示全貌，同时以 `attention_instances` 精确列出当前需关注节点）。
  - **规范口径锁定**：`counts_by_state` 统计 `Session.instances` 中全部 `participation == "participant"`（含 `A_hitl`）当前处于各 `primary_state` 的数量；**已消化**的历史 `ended (error)` 节点与已终止 `finished (exited | cancelled)` 非 Root 节点 `MUST NOT` 列入 `attention_instances`，也 `MUST NOT` 触发 `has_degraded_nodes`。
- `attention_instances`：列出全部满足以下任一条件的 `instance_id`：
  1. `alive` 且处于 `waiting_input`（含冒泡的 **Auxiliary Instance**）；
  2. `alive` 且处于 `error` 或 `stale`；
  3. **未消化**的 `ended (error)` 节点；
  4. **Root Instance** 为 `ended (error)` 或 `stale`。
- `has_degraded_nodes`：当且仅当满足以下任一条件时为 `true`：
  1. 存在任一未消化 `error` 节点（含 `alive` `error`、未消化 `ended (error)` 或 Root `error`）；
  2. 存在任一 `stale` 节点；
  3. 存在 `parent_lost == true` 的存活孤儿子节点（例如 Root 已 `ended` 或 `stale`，但仍有子实例 `alive`）。
  - **全员正常退出不降级**：若 **Root Instance** 为 `finished (exited | cancelled)` 且无存活孤儿子节点、无未消化错误与无 `stale`，`has_degraded_nodes` `MUST` 为 `false`。

### 3.4 父子异步衔接防闪烁（可选展示防抖）

当异步子代理结束、父实例仍处于 `idle (waiting_subagent)` 且即将被回调唤醒的极短空窗期，**Monitor Core** 或下游展示层 `MAY` 对 `working -> idle` 应用短续接防抖窗口（推荐 `2s`），以消除 `working -> idle -> working` 视觉闪烁；但在防抖窗口内一旦出现 `waiting_input`、`error` 或 `stale`，`MUST` 立即短路输出，绝不延迟告警。

---

## 4. 动态拓扑更新、置信度防环与合并缓冲

### 4.1 置信度覆写与派生边无环校验

- 拓扑边可通过 `instance.started`、`state.snapshot` 中的 `topology` 对象，或专门的 `topology.linked` **Semantic Event** 上报。
- **置信度优先级**：`explicit > heuristic`。**Monitor Core** `MUST NOT` 允许 `heuristic` 边覆写已确立的 `explicit` 边；同级别下允许较新时间戳更新。
- **无环校验**：接受新的 `parent_instance_id` 前，**Monitor Core** `MUST` 检查是否形成自环或祖先环（`A -> ... -> A`）。若成环，`MUST` 拒绝低置信度边（同置信度则拒绝新边）并记录诊断告警，保持原有无环拓扑。

### 4.2 悬空父边索引与 `500ms` 合并缓冲

1. **悬空父边索引（Dangling Parent Index）**：若子实例已携带 `parent_instance_id = P`，但父实例 `P` 尚未抵达 **Monitor Core**（常见于中途接入并发扫描或慢启动父 Hook），**Monitor Core** `MUST` 在悬空索引中登记 `P -> [child]`；父实例 `P` 一旦抵达，`MUST` 自动将等待中的子实例合并进 `P` 所在的 **Session**，无需 **Adapter** 补发 `topology.linked`。
2. **分层延迟策略**：
   - **已确认的顶层会话**：保持 **`0ms`** 即时对外可见（不进入缓冲）。
   - **未绑定或悬空子节点**（标注了非顶层角色但尚无父边，或父实例尚未到达）：进入 **`500ms` 合并缓冲**（可配置）；若 `500ms` 内父边/父实例到达，或所属 **Sync Batch** 提前收到 `adapter.sync_end`（见文档 04），立即静默合并冲刷并消除卡片闪烁。
   - **超时回退原子重挂**：超过 `500ms` 仍未合并的节点先外发为临时独立 **Session**；若此后收到权威 `topology.linked` 或父实例最终抵达，**Monitor Core** `MUST` 将其及其子树原子重挂合并至父 **Session** 并移除空临时 **Session**。

### 4.3 孤儿节点策略

当父实例（包括 **Root Instance**）进入 `stale` 或 `ended` 时，其名下仍处于 `alive` 的子实例 `MUST` 保留在原 **Session** 中（标记 `parent_lost: true`），继续参与原 **Session** 聚合（如保持顶层 `working` 或 `waiting_input`），待所有活跃节点停止推进后再按优先级暴露 `stale` 或终态；`MUST NOT` 将孤儿子节点拆分为新 **Session**。
