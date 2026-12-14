# 采用混合事件/快照输入与中心高水位归约器定义单 Agent 状态机契约

为解决跨 `claude`、`codex`、`agy`、`pi` 四端信号源异构（瞬时事件与粗粒度快照并存）以及非托管观测下的丢事件、多源乱序与并发阻塞问题，我们决定由 **Monitor Core** 持有每个 **Agent Instance** 唯一的规范状态机 Reducer，接收各 **Adapter** 翻译产出的标准 **Semantic Event** 与 **State Snapshot**；状态机采用“规范主路径 + 缺失中间事件宽容跃迁 + 单调高水位丢弃过期事件 + 快照语义不降级融合”的确定性归约模型，并将 **Turn-End Classifier** 与 `stale` 衰减边界统一收口在 **Monitor Core**。

## Considered Options

- **纯事件模式（Adapter 仅发 Semantic Event，禁用快照）**：放弃。`codex` `ThreadStatus`、`agy` `statusLine`、`claude` `sessions/<pid>.json` 天然产出状态快照，强行由各 **Adapter** 各自 diff 合成事件会大幅增加实现复杂度，并削弱中途接入重建与运行期中断兜底能力。
- **纯快照模式（各 Adapter 自持状态机并仅推送终态）**：放弃。去重、高水位乱序保护、**Pending Blocker** 追踪、**Turn-End Classifier** 调度与 `stale` 衰减会在四端重复实现，极易产生跨 **Harness** 语义漂移。
- **严格有限状态机（Strict Reject，拒绝缺失前置事件的迁移）**：放弃。在非托管多源观测下，中途接入或 Hook 丢失导致未见 `turn.started` 即收到 `hitl.requested`/`turn.ended` 是常态，拒收会把实例卡死在过期状态。
- **固定重排缓冲（Reorder Buffer）或全量 Event Sourcing 重放**：放弃。短缓冲会给所有实时更新引入固定延迟且无法覆盖秒级慢 Hook；全量插回重放会导致状态闪回与重复通知。
- **State Snapshot 无条件全量覆盖当前状态**：放弃。每 300ms 刷新的粗粒度快照（如 `statusLine`、`sessions/<pid>.json` 仅报 `busy`/`idle`）会持续抹掉精细 `State Reason`（如 `retrying`）并把同回合刚落定的 `finished (turn_completed)` 或 `waiting_input (awaiting_reply)` 回冲为 `idle`。
- **在各 Adapter 本地调用 Turn-End Classifier**：放弃。不仅四端重复维护模型配置与超时降级，短命异步 Hook 进程也不适合同步等待模型返回，且难以统一处理新事件抢占。

## Consequences

- **职责清晰收口**：**Adapter** 保持极简，仅将原生信号翻译为最小生命周期 **Semantic Event** 原语、**State Snapshot** 与心跳；**Monitor Core** 统一实现规范状态机、**Turn-End Classifier** 调度（配合单调 `turn_generation` 丢弃被新事件抢占的过期分类结果）与 **Pending Blocker** 集合管理。当特定 **Harness** 的原生阻塞事件缺少唯一标识时（如 `claude` `PermissionRequest` 不带 `tool_use_id`），对应 **Adapter** 须在映射层合成稳定的伪 `blocker_id`，避免并行只读工具的 `turn.activity` 误清匿名阻塞导致状态抖动。
- **宽容跃迁与可观测诊断**：缺失中间事件时 Reducer 直接确定性跃迁至目标态并记录 `skipped_intermediate` 诊断标记，保证永不卡死，同时保留规范主路径用于协议一致性测试与适配器盲区告警。
- **高水位与快照协同纠偏（含原型推演与中途接入修正）**：通过 `event_id` 幂等去重、同源单调 `seq`（按 `adapter_epoch` 界定进程代际，见 [ADR-0006](./0006-mid-stream-attach-bootstrap-sync-and-cutover-contract.md)）与跨源 `occurred_at`（配 `50ms` 并发抖动容忍窗口及源权威优先级/阶段序裁决）防御乱序；**State Snapshot** 负责冷启动基线、从 `stale` 复活与跨主态纠偏，迟到的低权威/过期冷启动快照即使被拒绝改写状态仍可执行单调元数据与拓扑补齐，并严格遵守四条保护原则：
  1. 粗快照 `idle` 不回冲同回合已落定的 `finished (turn_completed)` 或 `waiting_input (awaiting_reply)`；
  2. 任何来源的活体 `state.snapshot(idle | finished)`（如 `agy` `swarm status` 对配额耗尽成员仍报 `waiting`）均不得将活跃 `error (alive)` 洗白回 `idle` 或 `finished`，离开 `error (alive)` 必须凭真实推进（`turn.started` / `turn.activity` / `hitl.requested` / `state.snapshot(working|waiting_input)`）或显式中断/退出（`turn.interrupted` / `instance.ended`）；
  3. 同 `Primary State` 下粗快照 `unknown` 不降级已有的精细 `State Reason`；
  4. 已终止态（`ended`）拒绝低权威（`file_watcher`/`poller`）残留磁盘文件的 `state.snapshot(idle)` 复活。
- **显式存活边界（`alive` vs `ended`）**：仅存活态（含 `finished (turn_completed)` 与存活交互态 `error`）会因失联/超时/PID 消失衰减为 `stale`；已终止态（`finished (exited)`、`finished (cancelled)`、确凿崩溃退出的 `error`）不再衰减为 `stale` 且免疫残留文件 `idle` 快照，仅在显式新一轮、`--resume`、协作唤醒或高权威活跃信号到达时重返 `working`；进入 `stale` 的实例在收到有效新事件或活体快照时原地自愈复活。
