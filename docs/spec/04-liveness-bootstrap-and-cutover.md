# 04 — 失联兜底、探活归档与中途接入 Cutover 契约

本文档定义非托管观测下的两层探活分工、**Process Fingerprint** 核验、连接级 **Adapter Heartbeat**、意外 `EOF` 短路与宽限、**Session** 原子归档淘汰，以及 **Monitor Core** 冷启动/重连时的被动推入引导、**Sync Batch** 对账、Cutover 四项规则与正交观测完整度。

规范决策依据：[ADR-0005](../adr/0005-liveness-probing-connection-heartbeat-and-session-eviction.md)、[ADR-0006](../adr/0006-mid-stream-attach-bootstrap-sync-and-cutover-contract.md)。

---

## 1. 两层探活分工与 Process Fingerprint

### 1.1 职责边界

- **Monitor Core（Harness 无关）**：负责 **Liveness Lease** 计时、连接断连裁决、**Session** 原子归档，以及基于 **Adapter** 自报 **Process Fingerprint** 的通用本机 OS 非破坏性进程核验。**Monitor Core** `MUST NOT` 盲扫全机进程表猜测归属，也 `MUST NOT` 内置任何特定 **Harness** 专属探活逻辑。
- **Adapter（Harness 相关）**：负责一切 **Harness** 专属探活（如 `codex` `flock`、`pi` `crashes.json`、`claude agents --json` 与后台任务句柄探测、`agy conversations list`）并将结果翻译为标准 **Semantic Event** 或 **State Snapshot** 上报。

### 1.2 Process Fingerprint 单向核验语义

**Adapter** 可在 `instance.started`、`state.snapshot` 或任意 **Semantic Event** 中附带 `process: { pid, started_at, shared?: boolean }`（`shared` 默认 `false`）：

- **核验时机**：对无常驻心跳保护的 `alive` 实例，**Monitor Core** `SHOULD` 按推荐 **`10s`–`15s`** 周期执行 OS 进程存在性 + 进程启动时间比对（防 PID 复用）；在收到意外连接 `EOF` 时 `MUST` 对受影响且绑定了指纹的实例执行**即时按需核验**。
- **严格单向语义**：
  1. **进程已死**（`ESRCH` 或内核进程启动时间与 `started_at` 不匹配）⇒ 绑定该指纹的全部 `alive`（非 `stale`）实例 `MUST` 立即转入 `stale (process_lost)`。
  2. **进程仍活** ⇒ 仅当 **`shared == false`**（独占进程）时，可作为该单实例的独立保活依据；当 **`shared == true`**（同进程托管多实例，如 `claude` In-process Teammate、`pi` SDK 子代理、`codex` 共享 Daemon）时，进程存活仅证明宿主未崩，**不得**单独豁免无心跳共享子实例的失联兜底收敛。

---

## 2. 观测失联与业务静默解耦、心跳及断连裁决

### 2.1 业务静默永不误杀

只要 **Agent Instance** 具备有效观测通道（活跃 **Liveness Lease**）或经核验存活的独占 **Process Fingerprint**（`shared: false`）：

- **Monitor Core** `MUST NOT` 仅因长时间未收到业务事件而将任何常规态（含 `working (running)`、`working (waiting_background)`、`waiting_input`、`idle`、`finished (turn_completed)`、`error (alive)`）降级为 `stale` 或 `idle`。
- `stale` `MUST` 仅由以下四类明确观测失联条件触发：
  1. 意外 `EOF` 且超过重连宽限期 → `stale (adapter_disconnected)`；
  2. **Adapter Heartbeat** 租约过期 → `stale (heartbeat_timeout)`；
  3. OS **Process Fingerprint** 核验死亡，或 **Adapter** 报告无崩溃载荷的锁释放/失联，或全量 **Sync Batch** 对账缺失且无其他活源 → `stale (process_lost)`；
  4. **无保护纯盲区兜底安全网**：仅对**既无常驻连接心跳、又未绑定有效独占进程指纹（含无指纹或 `shared: true`）**的 `working` 实例，启用可配置兜底超时（推荐默认 **`30 分钟`**），超时后转入 `stale (heartbeat_timeout)`。

### 2.2 连接级 Adapter Heartbeat 与 Liveness Lease

- **Persistent Adapter** 按连接周期发送 `adapter.heartbeat`（推荐默认间隔 **`10s`**），单帧续租该连接绑定的全部 `alive` 实例；**Monitor Core** 对应维护连接级 **Liveness Lease**（推荐默认超时 **`30s`**，或取 `3 × interval_ms` 且有合理下界）。
- 租约超时未收到任何帧（含心跳或业务帧）时，先解除该连接的保活声明，按多源 **OR 逻辑**核查剩余活源；无剩余活源的受影响 `alive` 实例转入 `stale (heartbeat_timeout)`。

### 2.3 意外 `EOF` 与优雅 `adapter.bye`

1. **意外 `EOF`（未发 `adapter.bye` 即断开的 Persistent 连接）**：
   - 先解除该连接的保活声明。
   - 若受影响实例仍有其他活跃观测源（多源 **OR 逻辑**）→ 保持原态不受影响。
   - 否则，若该实例绑定了 **Process Fingerprint** 且**即时 OS 核验已死亡** → **`0ms` 短路直入 `stale (process_lost)`**。
   - 否则，若该实例绑定了存活的独占 **Process Fingerprint**（`shared: false`）→ 交由进程指纹继续保活（可结合可配置降级策略）。
   - 否则（如共享进程或无指纹、且无其他活源）→ 进入可配置**重连宽限期（推荐默认 `5s`）**：宽限期内若该 `adapter_id` 重连并补发 **State Snapshot** 或收到其他活源事件则零闪烁衔接；超时仍未恢复则转入 `stale (adapter_disconnected)`。
2. **优雅 `adapter.bye`**：
   - 收到 `adapter.bye` 后正常结束该连接并解除其保活声明；名下仍 `alive` 的实例按多源 **OR 逻辑**无缝交由剩余活源或存活独占 **Process Fingerprint** 继续保活；若彻底无任何剩余保活途径，经同一重连宽限期（默认 `5s`）后落入 `stale (adapter_disconnected)`。
3. **Ephemeral 连接 `EOF`**：未发送 `adapter.hello` 的短连接关闭属于正常结束，`MUST NOT` 触发断连惩罚。

### 2.4 `stale` 原地收敛与自愈复活

- **迟到权威证据原地收敛**：处于 `stale` 的实例若随后收到确凿崩溃记录（`instance.ended(crashed)`、`error.occurred(fatal: true)`）或正常退出证据（`instance.ended(exited | cancelled)`），**Monitor Core** `MUST` 允许其直接原地收敛为 `ended` 态；仅有锁释放/`inProgress` 截断而无崩溃错误载荷的信号仍保持 `stale (process_lost)`。
- **自愈复活与旧阻塞清理**：处于 `stale` 的实例收到有效实时 **Semantic Event** 或活体 **State Snapshot** 原地复活时，**Monitor Core** `MUST` **默认清空失联前遗留的旧 `pending_blockers` 集合**（若该复活帧本身显式携带了当前活跃阻塞，则以新阻塞重建），防止失联期间已解除的审批永久锁死实例。

---

## 3. Session 原子归档与淘汰策略

- 归档/淘汰以整个 **Session** 为最小原子单位，**Monitor Core** `MUST NOT` 在仍活跃的 **Session** 内提前删除已结束的子节点（保持完整拓扑上下文）。
- **倒计时启动条件**：当且仅当 **Session** 内**全部成员均不再处于正常活跃态**（即不存在任何 `lifecycle == "alive"` 且 `primary_state != "stale"` 的节点；全员为 `ended` 或 `stale`）时，才启动 `eviction_scheduled_at` 倒计时。只要仍有任意成员在运行（包括超长后台任务或审批等待），**永不启动归档倒计时**。
- **推荐默认保留窗口（可配置）**：
  - 全员均为 `ended`：保留 **`15 分钟`**；
  - 含至少一个 `stale` 节点且无其他活态节点：保留 **`30 分钟`**。
- **重置与再激活**：保留窗口内只要任意成员发生状态迁移、复活或新成员加入，立即取消/清零归档计时器；超过保留窗口后标记 `archived: true` 并移出活跃视图；已归档 **Session** 若此后因 `--resume` 或新事件再度活跃，`MUST` 正常取消归档重新拉起。

---

## 4. 中途接入引导、Sync Batch 对账与 Cutover 契约

### 4.1 被动推入引导与无插桩硬边界

- **纯被动接收**：**Monitor Core** 冷启动或重启后仅监听 **Ingest Endpoint**，所有冷启动 **State Snapshot** 由外部源统一推入：
  1. 已在运行的 **Persistent Adapter** 断连重连后主动回放；
  2. 一次性冷启动扫描 **Adapter**（或首次启动的常驻 Watcher）扫描本机持久化真源后推入。
- **无插桩盲区硬边界**：`pi --no-extensions`、`codex exec --ephemeral`、`claude --bare` 等完全缺少插桩与持久化活体信号的进程，默认忽略、`MUST NOT` 强行纳入六态状态机或参与 **Session** 聚合（严禁按 `.jsonl` 末尾硬猜状态）。

### 4.2 Sync Batch 对账与 `adapter_epoch`

- **Persistent Adapter** 或一次性扫描器在执行冷启动引导或重连回放时，`SHOULD` 以连接级 `adapter.sync_start` 与 `adapter.sync_end` 包裹该批次所有 `state.snapshot`（快照内可选携带对应 `sync_id`）。
- **严格作用域缺失对账**：仅当完整收到 `scope == "full"` 的 `adapter.sync_end` 时，**Monitor Core** `MUST` 执行缺失对账：
  - **候选范围严格限定**：仅检查此前绑定在**同一 `adapter_id`**、且最近一次由该 `adapter_id` 确认时间**早于本次 `sync_start` 抵达时刻**、且未在本批次中再次上报的 `alive` 实例。
  - `MUST NOT` 跨 `adapter_id` 误杀其他来源观测的实例，也 `MUST NOT` 误杀在 `sync_start` 与 `sync_end` 之间新抵达的实时实例。
  - 若 `scope == "partial"` 或未收到 `adapter.sync_end` 即断连（残缺批次），保留已收到的快照但 `MUST NOT` 触发缺失摘除。
- **缺失实例处置**：对确认缺失的实例，先解除该 `adapter_id` 的绑定；按多源 **OR 逻辑**若仍有其他活源或存活独占 **Process Fingerprint** 则继续保活，否则**直接收口为 `stale (process_lost)`**（不再等待 `5s` 宽限期；若 **Adapter** 缓存了确凿退出/崩溃记录则应直接发送 `instance.ended` 或终态快照）。
- **拓扑缓冲提前冲刷**：收到 `adapter.sync_end` 时，**Monitor Core** `MUST` 立即提前冲刷属于该批次/来源的 `500ms` 悬空子节点合并缓冲。
- **`adapter_epoch` 代际重置**：`adapter.hello` 携带新的 `adapter_epoch` 时，重置该 `adapter_id` 的同源 `seq` 水位，避免 Watcher 重启后 `seq` 从 `1` 重新计数导致新事件被旧水位吞掉。

### 4.3 历史快照与实时流交错 Cutover 四项规则

冷启动扫描与实时 Hook / 事件流天然并发交错，**Monitor Core** 与 **Adapter** `MUST` 严格遵守以下四条 Cutover 规则：

1. **规则 A（原生时间锚点）**：冷启动或轮询快照的 `occurred_at` `MUST` 取原生数据源记录的最后状态更新时间（如 `statusUpdatedAt`、最新 transcript/turn 时间戳）；仅当无法获取时取**本次扫描开始时刻**，`MUST NOT` 使用扫描结束或发送时刻。
2. **规则 B（状态与元数据分离合并）**：若迟到的冷启动快照（`state.snapshot`）或迟到的启动事件（`instance.started`）因 `occurred_at` 早于实例高水位、或源权威低于已到达实时事件而被拒绝改写 `primary_state` / `reason` / `lifecycle` / `pending_blockers`，**Monitor Core** `MUST` 仍从中执行**单调元数据、拓扑与声明盲区补齐**——补填当前缺失（或置信度更低）的 `parent_instance_id`、`group_id`、`process`（**Process Fingerprint**）、`cwd`、`workspace_root`、`title`、`model`、`harness_version` 及启动声明的 `blind_spots`。
3. **规则 C（`pending_blockers` 存在性区分）**：
   - 快照中**显式包含 `pending_blockers` 字段**（含空数组 `[]`）：表明该源具备阻塞可见性，执行全量替换；
   - 快照中**省略 `pending_blockers` 字段**：表明该源无法观测挂起阻塞，**Monitor Core** `MUST NOT` 清空已由高权威实时源建立的 `pending_blockers`。
4. **规则 D（冷启动禁触分类器）**：经 `state.snapshot`（特别是冷启动）发现的存量 `idle` 或 `finished` 实例，`MUST NOT` 触发 **Turn-End Classifier**；若内存型 **Persistent Adapter** 重连快照自身已明确上报 `waiting_input (awaiting_reply)`，则直接采信。

### 4.4 活体优先历史裁剪

纯磁盘冷启动扫描 **Adapter** `SHOULD` 执行活体优先裁剪：

- 默认仅加载当前存活（`alive`）的顶层 **Session**；
- 在存活 **Session** 内部，仅加载 `alive` 子节点及当前活跃回合尚未被消化的 `ended (error)` 失败子节点，跳过磁盘上已明确 `finished (exited | cancelled)` 或更早历史回合的子代理；
- **Persistent Adapter** 断连重连时 `MAY` 回放内存中尚在归档窗口内的近期已结束实例。

### 4.5 正交观测完整度与盲区收敛

为向消费方诚实传达离线重建或弱插桩模式下的观测局限而不污染六态枚举：

- 单实例读模型维护 `confidence: "authoritative" | "inferred"`（默认 `"authoritative"`）与 `blind_spots: BlindSpot[]`。
- 离线推断快照可上报 `confidence: "inferred"` 及本次快照的临时 `blind_spots`（如 `["approval_state"]`）。
- **自动收敛规则**：
  - 收到后续任意实时 **Semantic Event** 或 `confidence: "authoritative"` 快照时，`confidence` 自动收敛为 `"authoritative"`；
  - 快照级临时盲区在收到高权威实时信号或离开模糊态（如进入 `finished` / `idle` / `ended`）时自动清除；
  - 若实例当前唯一活跃源在 `adapter.hello.default_blind_spots` 或事件/快照中持续声明了结构性源盲区（如纯 Hook 模式 `agy` 长期缺失 `approval_state`），则持续保留该源的持续性盲区，直至高权威源介入覆盖。
