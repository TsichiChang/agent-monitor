# 采用 Session 顶层边界、双维拓扑与确定性优先级归约表达多 Agent 聚合

为统一覆盖 `claude`、`codex`、`agy`、`pi` 四端形态各异的多 Agent 协作模式（多级父子 Subagent、Workflow、跨进程 Agent Team、非级联 Swarm 与无主多窗格团队），并解决延迟父子关联、孤儿节点存活以及历史子节点污染后续回合的问题，我们决定以 **Session** 作为唯一顶层聚合单元，采用「派生边（`parent_instance_id`）+ **Collaboration Group**（`group_id`）」双维拓扑表达与三层参与度分类（过滤噪音 / 业务参与 / **Auxiliary Instance**），并由 **Monitor Core** 按完全确定性的优先级规则计算顶层 **Aggregated State**。

## Considered Options

- **以工作区目录（Workspace）或 OS 进程（PID）作为顶层聚合边界**：放弃。同一目录常同时运行多个互不相干的会话，而单个多 Agent 协作又常跨多个进程与 git worktree（如 `claude` Split-pane Team、`agy` Swarm worktree、`pi-teams`），且 `pi` 同进程 SDK 子代理共享同一 PID，目录与 PID 均无法准确锚定逻辑协作边界。
- **单一父子树模型（强制每个节点必须有 `parent_instance_id`）**：放弃。`pi-teams`、`claude` Split-pane Team 与 `agy` Swarm 存在无 OS 父子进程关系或非级联终止的同级成员，强制单树会丢失平级协作归属。
- **将全部子代理（含内部系统代理与编排辅助角色）一视同仁纳入聚合**：放弃。`codex` 的 `guardian`/`compact` 会制造大量伪多 Agent 噪音，而 `agy` Swarm 的 `narrator`/`monitor` 会周期性唤醒，纳入聚合会导致整个 **Session** 永远无法收束为 `finished` 或 `idle`。
- **局部子节点 `error` 优先抢占 `working`**：放弃。四端中子代理遇到限流或执行失败时往往会将错误上报给父节点自行重试或兜底；只要仍有节点在推进，顶层保持 `working` 并通过摘要标记暴露降级比直接抢占翻红更符合真实协作语义。
- **所有历史已终止节点永久参与 `finished`/`error` 聚合**：放弃。第 1 轮已结束的 `finished (exited)` 或已被主节点消化处理的 `error` 子节点会永久锁死后续回合的顶层状态，导致第 2 轮主节点被中断（`idle`）或顺利完成（`finished`）时顶层展示错误。
- **对所有新建会话一律无差别延迟缓冲，或完全零缓冲直接外发未绑定子节点临时卡片**：放弃（经原型推演修正）。无差别缓冲会拖慢已确认顶层会话的实时可见性，而完全零缓冲会让延迟发现父边的子代理（如 `claude` 尚未读到 `meta.json`）反复先闪出独立卡片再合并；改为仅对未绑定或父实例尚未到达的子节点启用 `500ms` 合并缓冲（超时再外发并支持后续原子重挂），已确认的顶层会话保持 `0ms` 即时呈现。
- **将孤儿节点拆分为独立新 Session**：放弃（经原型推演最终确认）。拆散孤儿节点会割裂原本属于同一任务的上下文视图。

## Consequences

- **Session 锚定与双维拓扑契约**：
  - 有 **Root Instance** 的会话由该实例锚定 **Session**，中途发起团队协作时原地挂载 `group_id` 而不更换 Session ID；无主纯对等组允许 `root_instance_id = null`，由 `(harness, group_id)` 锚定；`/fork`、`/clone` 产生的新交互会话独立成为新 **Session**。
  - 协议数据结构允许跨 **Harness** 引用任意规范 `instance_id`，但 v1 各 **Adapter** 仅负责本 **Harness** 内拓扑关联，不做跨 **Harness** 启发式猜测。
- **三层节点过滤与参与度**：
  - 系统内部噪音（如 `codex` `guardian`/`compact`/`memory_consolidation`、`pi` `parentToolCallId` 嵌套工具）由 **Adapter** 层过滤或折叠为父实例的 **State Reason**；
  - 业务执行节点（`participant`）正常参与聚合；
  - **Auxiliary Instance**（`auxiliary`，如 `agy` Swarm 的 `narrator`/`monitor`）保留在拓扑树中供检查，但默认不参与顶层聚合，仅在自身进入 `waiting_input` 时例外向上冒泡。
- **确定性顶层 Aggregated State 优先级（含原型推演修正）**：
  1. 任一参与聚合的 `alive` 节点（含例外冒泡的 **Auxiliary Instance**）为 `waiting_input` → 顶层 `waiting_input`；
  2. 否则任一参与聚合的 `alive` 节点为 `working` → 顶层 `working`（即使 **Root Instance** 已 `error`/`stale`/`ended`，通过摘要中的 `root_state` 与 `has_degraded_nodes` 提示降级）；
  3. 否则（全员不再推进）：
     - 若 **Root Instance** 自身为 `error`、或任一 `alive` 参与节点为 `error`、或存在非 Root 节点在 **Root Instance** 最近一次 `turn.started` / `finished (turn_completed)` / `turn.interrupted`（`Esc` 主动中断）**之后**才进入 `ended (error)` → 顶层 `error`；一旦 **Root Instance** 后续正常完成回合、开启新一轮有效推进或由用户 `Esc` 主动中断接管，历史已终止子节点 `error` 自动退出聚合、仅留作拓扑历史；
     - 对于无主对等 **Collaboration Group**（`root_instance_id = null`），采用「存活队友善后消化」试用策略：仅当 `ended (error)` 成员崩溃时间晚于全部存活 `participant` 成员的最近一次 `finished (turn_completed)` 时顶层报 `error`；一旦有存活队友在崩溃后完成新一轮工作，历史崩溃节点退出顶层聚合（仍留作拓扑历史）；
     - 否则若 **Root Instance** 或任一 `alive` 参与节点为 `stale` → 顶层 `stale`；
     - 否则存在 **Root Instance** 时以 **Root Instance** 自身状态（`finished` 或 `idle`）为准；无主对等组存在存活 `finished` 或全员以 `finished` 终止时报 `finished`，否则 `idle`；已终止的 `finished (exited | cancelled)` 非 Root 节点始终不拉起顶层主态。
  - 聚合输出同步附带轻量健康摘要（如 `counts_by_state`、`has_degraded_nodes`、`attention_instances[]`、`root_state`）；`has_degraded_nodes` 与 `attention_instances[]` 同步排除已消化的历史 `ended (error)` 节点，且全员正常结束（`Root` 为 `finished (exited)` 且无存活孤儿子节点）不标记 `has_degraded_nodes`。
  - **父子异步衔接防遮蔽与防闪烁（经 `#14` 调研确认）**：父实例等待异步子代理回调时在单实例层面归入 `idle (waiting_subagent)`（而非 `working`），从而保持顶层仅按 `Primary State` 归约且绝不遮蔽子节点 `error`/`stale`；当子代理结束、父实例即将被回调唤醒的极短空窗期，**Monitor Core** / 下游展示层可应用短续接宽限防抖（如 `2s`，遇 `waiting_input` / `error` / `stale` 立即短路）以消除 `working → idle → working` 闪烁。
- **拓扑上报原语与动态拓扑策略（经原型推演定稿）**：
  - 在 `instance.started`、`state.snapshot` 中支持可选拓扑字段，并新增轻量 **Semantic Event** 原语 `topology.linked` 用于延迟补绑；**Monitor Core** 强制执行 `explicit > heuristic` 置信度覆写与派生边无环校验，并维护**悬空父边索引**——中途接入冷启动或并发到达场景下若已携带 `parent_instance_id` 的子节点先于父实例到达，父实例一旦出现即自动合并进父 **Session**，无需额外补发 `topology.linked`。
  - **延迟发现策略**：已确认的顶层会话保持 `0ms` 即时呈现；尚未拿到父边或父实例尚未到达的子节点进入 **`500ms` 合并缓冲**，窗口内父边或父实例到达即静默并入父 **Session** 消除卡片闪烁，超 `500ms` 后外发为临时独立 **Session** 并在权威边迟到时回退原子重挂合并。
  - **孤儿节点策略**：父实例进入 `stale` 或 `ended` 时，仍存活的子节点保留在原 **Session** 内（标记 `parent_lost`）继续驱动聚合，待全部活跃节点停止推进后再暴露顶层 `stale`。
