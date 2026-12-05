# 采用 Session 顶层边界、双维拓扑与确定性优先级归约表达多 Agent 聚合

为统一覆盖 `claude`、`codex`、`agy`、`pi` 四端形态各异的多 Agent 协作模式（多级父子 Subagent、Workflow、跨进程 Agent Team、非级联 Swarm 与无主多窗格团队），并解决延迟父子关联、孤儿节点存活以及历史子节点污染后续回合的问题，我们决定以 **Session** 作为唯一顶层聚合单元，采用「派生边（`parent_instance_id`）+ **Collaboration Group**（`group_id`）」双维拓扑表达与三层参与度分类（过滤噪音 / 业务参与 / **Auxiliary Instance**），并由 **Monitor Core** 按完全确定性的优先级规则计算顶层 **Aggregated State**。

## Considered Options

- **以工作区目录（Workspace）或 OS 进程（PID）作为顶层聚合边界**：放弃。同一目录常同时运行多个互不相干的会话，而单个多 Agent 协作又常跨多个进程与 git worktree（如 `claude` Split-pane Team、`agy` Swarm worktree、`pi-teams`），且 `pi` 同进程 SDK 子代理共享同一 PID，目录与 PID 均无法准确锚定逻辑协作边界。
- **单一父子树模型（强制每个节点必须有 `parent_instance_id`）**：放弃。`pi-teams`、`claude` Split-pane Team 与 `agy` Swarm 存在无 OS 父子进程关系或非级联终止的同级成员，强制单树会丢失平级协作归属。
- **将全部子代理（含内部系统代理与编排辅助角色）一视同仁纳入聚合**：放弃。`codex` 的 `guardian`/`compact` 会制造大量伪多 Agent 噪音，而 `agy` Swarm 的 `narrator`/`monitor` 会周期性唤醒，纳入聚合会导致整个 **Session** 永远无法收束为 `finished` 或 `idle`。
- **局部子节点 `error` 优先抢占 `working`**：放弃。四端中子代理遇到限流或执行失败时往往会将错误上报给父节点自行重试或兜底；只要仍有节点在推进，顶层保持 `working` 并通过摘要标记暴露降级比直接抢占翻红更符合真实协作语义。
- **所有历史已终止节点永久参与 `finished`/`error` 聚合**：放弃。第 1 轮已结束的 `finished (exited)` 或已被主节点消化处理的 `error` 子节点会永久锁死后续回合的顶层状态，导致第 2 轮主节点被中断（`idle`）或顺利完成（`finished`）时顶层展示错误。
- **延迟发现采用固定等待缓冲，或孤儿节点拆分为独立新 Session**：放弃（暂定方案，待原型试用复核）。固定缓冲会拖慢所有正常节点的实时可见性，拆散孤儿节点会割裂原本属于同一任务的上下文视图。

## Consequences

- **Session 锚定与双维拓扑契约**：
  - 有 **Root Instance** 的会话由该实例锚定 **Session**，中途发起团队协作时原地挂载 `group_id` 而不更换 Session ID；无主纯对等组允许 `root_instance_id = null`，由 `(harness, group_id)` 锚定；`/fork`、`/clone` 产生的新交互会话独立成为新 **Session**。
  - 协议数据结构允许跨 **Harness** 引用任意规范 `instance_id`，但 v1 各 **Adapter** 仅负责本 **Harness** 内拓扑关联，不做跨 **Harness** 启发式猜测。
- **三层节点过滤与参与度**：
  - 系统内部噪音（如 `codex` `guardian`/`compact`/`memory_consolidation`、`pi` `parentToolCallId` 嵌套工具）由 **Adapter** 层过滤或折叠为父实例的 **State Reason**；
  - 业务执行节点（`participant`）正常参与聚合；
  - **Auxiliary Instance**（`auxiliary`，如 `agy` Swarm 的 `narrator`/`monitor`）保留在拓扑树中供检查，但默认不参与顶层聚合，仅在自身进入 `waiting_input` 时例外向上冒泡。
- **确定性顶层 Aggregated State 优先级**：
  1. 任一参与聚合的 `alive` 节点（含例外冒泡的 **Auxiliary Instance**）为 `waiting_input` → 顶层 `waiting_input`；
  2. 否则任一参与聚合的 `alive` 节点为 `working` → 顶层 `working`（即使 **Root Instance** 已 `error`/`stale`/`ended`，通过摘要中的 `root_state` 与 `has_degraded_nodes` 提示降级）；
  3. 否则（全员不再推进）：
     - 若 **Root Instance** 自身为 `error`、或任一 `alive` 参与节点为 `error`、或存在非 Root 节点在 **Root Instance** 最近一次 `turn.started` / `finished (turn_completed)` **之后**才进入 `ended (error)`（无主对等组为任一未恢复 `error` 成员）→ 顶层 `error`；一旦 **Root Instance** 后续正常完成回合或开启新一轮有效推进，历史已终止子节点 `error` 自动退出聚合；
     - 否则若 **Root Instance** 或任一 `alive` 参与节点为 `stale` → 顶层 `stale`；
     - 否则存在 **Root Instance** 时以 **Root Instance** 自身状态（`finished` 或 `idle`）为准；无主对等组存在 `finished` 则报 `finished`，否则 `idle`；已终止的 `finished (exited | cancelled)` 非 Root 节点始终不拉起顶层主态。
  - 聚合输出同步附带轻量健康摘要（如 `counts_by_state`、`has_degraded_nodes`、`attention_instances[]`、`root_state`）。
- **拓扑上报原语与动态拓扑策略（Q5 暂定待原型复核）**：
  - 在 `instance.started`、`state.snapshot` 中支持可选拓扑字段，并新增轻量 **Semantic Event** 原语 `topology.linked` 用于延迟补绑；**Monitor Core** 强制执行 `explicit > heuristic` 置信度覆写与派生边无环校验。
  - 延迟发现暂定采用「零缓冲建立临时独立 **Session** → 权威边到达后原子重挂合并」，孤儿节点暂定采用「保留在原 **Session** 内由剩余存活节点继续驱动聚合（并标记 `parent_lost`）」；这两项动态策略将在原型推演与实际试用后最终确认。
