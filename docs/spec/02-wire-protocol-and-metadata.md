# 02 — 线级协议信封、消息目录、元数据与规范读模型

本文档定义 v1.0 入站观测帧的 **Protocol Envelope** 结构、连接级/实例级作用域分流、Tolerant Reader 版本演化规则、全部 25 类规范消息的载荷契约、轻量元数据白名单、截断与脱敏规范，以及传输无关的 **Canonical Read Model**。

规范决策依据：[ADR-0007](../adr/0007-wire-envelope-lightweight-metadata-and-schema-delivery.md)。对应 JSON Schema：[`schemas/v1/`](../../schemas/v1/)。

---

## 1. Protocol Envelope 与作用域分流

每条入站观测消息均为一个 UTF-8 JSON 对象，采用「固定顶层信封 + 嵌套 `payload` 对象」结构。

### 1.1 顶层信封字段

| 字段 | 类型 | 必填性 | 约束与说明 |
| :--- | :--- | :--- | :--- |
| `protocol_version` | `string` | MUST | 格式 `^[0-9]+\.[0-9]+$`；本规范固定为 `"1.0"` |
| `type` | `string` | MUST | 格式 `^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$`；见第 3 节完整目录 |
| `event_id` | `string` | MUST | 非空，UTF-8 `≤ 128` bytes；在单个 `adapter_id` 内唯一，用于 `(adapter_id, event_id)` 幂等去重 |
| `occurred_at` | `string` | MUST | RFC 3339 UTC 时间戳（含毫秒精度推荐，如 `2026-12-08T10:00:00.123Z`），必须以 `Z` 结尾 |
| `adapter_id` | `string` | MUST | 非空，UTF-8 `≤ 128` bytes；标识发送端 **Adapter** 实例 |
| `harness` | `string` | MUST | 小写 slug `^[a-z][a-z0-9_-]{0,31}$`；v1 一等公民规范值为 `"claude"`、`"codex"`、`"agy"`、`"pi"` |
| `source_kind` | `string` | MUST | 枚举：`"daemon"` \| `"extension"` \| `"acp"` \| `"hook"` \| `"file_watcher"` \| `"poller"` |
| `instance_id` | `string` | 条件必填 | **实例级帧 MUST 提供**（非空 `≤ 256` bytes，Opaque 字符串）；**连接级帧（`adapter.*`）MUST NOT 出现** |
| `seq` | `integer` | MAY | `>= 1`；**Persistent Adapter** 在单个 `adapter_epoch` 内 `SHOULD` 严格单调递增，**Ephemeral Adapter** 省略 |
| `truncated` | `boolean` | MAY | 仅当本帧任一字段发生截断时置为 `true`；未截断时省略或为 `false` |
| `ext` | `object` | MAY | 自由私有扩展对象，用于非核心调试或实验字段，**Monitor Core** 核心状态机 `MUST NOT` 依赖 `ext` |
| `payload` | `object` | MUST | 按 `type` 定义的业务载荷对象（无额外字段时为空对象 `{}`） |

### 1.2 连接级 vs 实例级作用域双重约束

协议不设冗余顶层 `scope` 字段，而以 **`adapter.*` 命名空间 + `instance_id` 存在性**双重唯一界定作用域：

- **`ConnectionFrame`**：`type` 以 `adapter.` 开头，且顶层 `MUST NOT` 包含 `instance_id` 属性。
- **`InstanceFrame`**：`type` 不以 `adapter.` 开头，且顶层 `MUST` 包含非空字符串 `instance_id`。

对应 JSON Schema（[`schemas/v1/frame.schema.json`](../../schemas/v1/frame.schema.json)）以 `oneOf: [ConnectionFrame, InstanceFrame]` 严格校验；凡 `adapter.*` 误带 `instance_id` 或实例级帧缺失 `instance_id`，均属非法帧，接收端 `MUST` 单行丢弃并记录诊断计数。

---

## 2. 版本演进与 Tolerant Reader 规则

1. **版本号格式**：`MAJOR.MINOR`（v1.0 为 `"1.0"`）。
   - `MAJOR` 相同（`1.x`）仅允许向后兼容的增量演进（新增可选字段、新 `State Reason`、新 `BlindSpot` 或新可选消息类型）。
   - 收到主版本号不兼容的帧（如 `"2.0"`）时，v1 **Monitor Core** `MUST` 拒绝处理并记版本不兼容诊断计数。
2. **Tolerant Reader 接收约束**：
   - 顶层信封与所有 `payload` 对象 `MUST` 允许并静默忽略未知扩展字段（JSON Schema 不使用 `additionalProperties: false` 封死演化）。
   - 遇到未收录的合法 slug 格式 `reason` 时，**Monitor Core** `MUST` 将其规范化为 `"unknown"`，保持 **Primary State** 正常归约。
   - 遇到未知 `type` 时，**Monitor Core** `MUST` 仅丢弃该单帧并累加 `unknown_type_dropped` 诊断计数，`MUST NOT` 断开常驻连接。

---

## 3. v1.0 规范消息类型目录（共 25 类）

v1.0 正式取消早期草案中的 `instance.heartbeat`，以 `hitl.requested` / `hitl.resolved` 替代 `input.*`，并纳入 `background_wait.started` / `background_wait.ended` 与 `topology.linked`，合计 **25 类规范消息**（5 类连接级 + 19 类实例级 **Semantic Event** + 1 类 `state.snapshot`）。

### 3.1 连接级消息（5 类，`adapter.*`，禁止 `instance_id`）

| `type` | 必填 `payload` 字段 | 可选 `payload` 字段 | 语义说明 |
| :--- | :--- | :--- | :--- |
| `adapter.hello` | `connection_mode`（常量 `"persistent"`）、`adapter_epoch`（非空 `≤ 128B`） | `adapter_version`、`pid`（`integer >= 1`）、`default_blind_spots`（`BlindSpot[]`） | **Persistent Adapter** 建连后单向发送的首帧声明；每次重启必须更换 `adapter_epoch` 以重置同源 `seq` 水位 |
| `adapter.bye` | （无） | `reason`（如 `"shutdown"` / `"reloading"`） | **Persistent Adapter** 优雅退出前尽力发送的告别帧；触发多源 OR 接力或优雅退场 |
| `adapter.heartbeat` | （无） | `interval_ms`（`>= 1000`）、`active_instance_count`（`>= 0`）、`dropped_count`（`>= 0`） | 连接级 **Adapter Heartbeat**，一次续租该连接绑定的全部活跃 **Agent Instance** |
| `adapter.sync_start` | `sync_id`、`reason`（`"bootstrap" \| "reconnect" \| "resync"`）、`scope`（`"full" \| "partial"`） | （无） | 显式开启一个 **Sync Batch**，记录批次起始对账截止点 |
| `adapter.sync_end` | `sync_id`、`reason`、`scope` | `snapshot_count`（`>= 0`） | 显式结束 **Sync Batch**；完整收到 `scope: "full"` 触发同 `adapter_id` 缺失对账，并提前冲刷 `500ms` 拓扑合并缓冲 |

### 3.2 实例级 Semantic Event（19 类，必填 `instance_id`）

| `type` | 必填 `payload` 字段 | 可选 `payload` 字段 | 语义说明 |
| :--- | :--- | :--- | :--- |
| `instance.started` | （无） | `initial_reason`（`initialized \| unknown`）、`process`、`topology`、`metadata`、`blind_spots` | 实例注册或重新启动 |
| `instance.ended` | `reason`（`"exited" \| "cancelled" \| "crashed"`） | `exit_code`、`error_code`、`error_message`、`process` | 实例明确终止（`lifecycle -> "ended"`），可原地收敛 `stale` |
| `turn.started` | （无） | `turn_id`、`activity_summary`、`process`、`metadata` | 新一轮执行开始（进入 `working (running)`） |
| `turn.activity` | （无） | `turn_id`、`tool_name`、`activity_summary`、`process`、`metadata` | 轻量推理或工具调用进展（不建独立工具子状态机） |
| `turn.ended` | （无） | `turn_id`、`last_assistant_excerpt`（`≤ 4096B`）、`skip_classifier`（`boolean`）、`process`、`metadata` | 原生回合收束；决定进入 `working (classifying)` 或直落 `finished (turn_completed)` |
| `turn.interrupted` | （无） | `turn_id`、`activity_summary`、`process` | 用户主动中断（`Esc`/`Ctrl-C`）进入 `idle (user_interrupted)` |
| `retry.started` | （无） | `attempt`（`>= 1`）、`backoff_ms`（`>= 0`）、`error_code`、`activity_summary` | 进入 `working (retrying)` |
| `retry.ended` | （无） | `succeeded`（`boolean`）、`attempt`（`>= 1`） | 离开重试子态 |
| `compact.started` | （无） | `activity_summary` | 进入 `working (compacting)` |
| `compact.ended` | （无） | `activity_summary` | 离开压缩子态 |
| `subagent_wait.started` | （无） | `child_instance_ids`（`InstanceId[]`）、`activity_summary` | 同步阻塞等待子代理返回（`working (waiting_subagent)`） |
| `subagent_wait.ended` | （无） | `child_instance_ids`、`activity_summary` | 同步子代理等待结束 |
| `background_wait.started` | （无） | `background_task_count`（`>= 0`）、`background_tasks`（`BackgroundTask[]`）、`activity_summary` | 进入/刷新有限 `awaited` 后台任务等待（`working (waiting_background)`），全量幂等覆盖当前活跃任务列表 |
| `background_wait.ended` | （无） | `background_task_count`（`>= 0`）、`background_tasks`（`BackgroundTask[]`）、`activity_summary` | 更新剩余后台任务（空或 `0` 时退出 `waiting_background`） |
| `hitl.requested` | `kind`（`"permission_approval" \| "user_question" \| "auth_or_trust"`） | `blocker_id`、`tool_name`、`summary`、`process` | 新增人类阻塞项并进入 `waiting_input` |
| `hitl.resolved` | （无） | `blocker_id`、`kind`、`resolution`（`"approved" \| "denied" \| "answered" \| "dismissed" \| "unknown"`）、`clear_all`（`boolean`） | 解除匹配或全部 **Pending Blocker** |
| `idle.entered` | `reason`（`"waiting_subagent" \| "waiting_peer"`） | `activity_summary`、`process` | 主动声明进入异步子代理等待或协作休眠 `idle` |
| `error.occurred` | `kind`（`"api_error" \| "quota_exhausted" \| "runtime_error" \| "unknown"`） | `fatal`（`boolean`，默认 `false`）、`error_code`、`error_message`、`process` | 报告明确执行错误或致命崩溃 |
| `topology.linked` | `link_confidence`（`"explicit" \| "heuristic"`） | `parent_instance_id`、`group_id`、`member_name`、`role`、`participation`、`forked_from`（至少须提供一个拓扑关系字段） | 延迟发现或动态挂载拓扑关系 |

### 3.3 实例级状态快照（1 类，必填 `instance_id`）

| `type` | 必填 `payload` 字段 | 可选 `payload` 字段 | 语义说明 |
| :--- | :--- | :--- | :--- |
| `state.snapshot` | `primary_state`、`lifecycle`（`"alive" \| "ended"`） | `reason`、`pending_blockers`、`background_task_count`、`background_tasks`、`process`、`topology`、`metadata`、`confidence`（`"authoritative" \| "inferred"`，默认 `"authoritative"`）、`blind_spots`、`sync_id`、`activity_summary`、`error_code`、`error_message` | 全量状态观测快照；用于冷启动/重连重建、`stale` 复活与跨主态纠偏。注意 `pending_blockers` 显式存在（含 `[]`）表示全量替换，**省略**表示该源不可观测阻塞 |

---

## 4. 公共复合数据结构

- **`ProcessFingerprint`**：`{ pid: integer (>= 1), started_at: RFC3339-UTC-string, shared?: boolean }`（`shared` 默认 `false`）。
- **`PendingBlocker`**：`{ blocker_id?: string (≤ 128B), kind: "permission_approval" | "user_question" | "auth_or_trust", summary?: string (≤ 512B), tool_name?: string (≤ 128B), requested_at?: RFC3339-UTC-string }`。
- **`BackgroundTask`**：`{ id: string (≤ 128B), label?: string (≤ 512B), started_at?: RFC3339-UTC-string }`。
- **`TopologyInfo`**：`{ session_hint?: SessionId, parent_instance_id?: InstanceId | null, group_id?: string | null, member_name?: string, role?: string, participation?: "participant" | "auxiliary", link_confidence?: "explicit" | "heuristic", forked_from?: SessionId }`。
- **`InstanceMetadata`**：`{ cwd?: string (≤ 1024B), workspace_root?: string (≤ 1024B), title?: string (≤ 512B), model?: string (≤ 128B), harness_version?: string (≤ 64B) }`。
- **规范 `BlindSpot` 枚举**：
  - `approval_state`：无法直接观测工具权限审批弹窗
  - `user_question`：无法直接观测显式用户提问/表单/Elicitation
  - `subagent_topology`：无法直接观测父子派生或协作归属边
  - `transient_retry`：无法直接观测瞬态限流重试
  - `turn_boundary`：无法精确观测回合起止边界
  - `background_tasks`：无法观测或探活后台异步非 Agent 任务
  - `process_liveness`：无法提供本机独占进程指纹或存活探活线索

---

## 5. 轻量元数据白名单、截断预算与脱敏边界

### 5.1 白名单与明文禁止项

- **允许采集的轻量字段**：仅限于 `cwd`、`workspace_root`、`title`、`model`、`harness_version`、`tool_name`、`activity_summary`、**Pending Blocker** 摘要、`last_assistant_excerpt`、`error_code`、`error_message`、`background_tasks[]`、拓扑字段与 **Process Fingerprint**。
- **明文禁止采集**：完整对话历史流、工具标准输出/正文内容、源码文件内容与代码 Diff、环境变量全表、HTTP 鉴权头、以及 Token 用量与费用计费字段。

### 5.2 分级截断预算

所有文本截断 `MUST` 按 UTF-8 字符边界切分（严禁截断半个多字节字符），并在发生任意字段截断时将顶层 `truncated` 置为 `true`：

| 字段类别 | 推荐字节上限 | 截断策略 |
| :--- | :--- | :--- |
| 短文本摘要（`activity_summary`、`PendingBlocker.summary`、`BackgroundTask.label`、`title`、`error_message`） | **512 bytes** | **头截断**（保留开头，末尾追加 `…`） |
| `turn.ended.payload.last_assistant_excerpt` | **4 KiB（4,096 bytes）** | **尾保留截断**（保留末尾段落，优先确保 **Turn-End Classifier** 看到最后一句追问或结论） |
| 整条 NDJSON 帧（含 `\n`） | **64 KiB（65,536 bytes）硬上限** | 若序列化前仍超限，依次裁剪 `last_assistant_excerpt`、`background_tasks[]`（保留 `background_task_count` 准确值）与长摘要，确保绝不超限 |

### 5.3 凭据脱敏职责

- **Adapter** `MUST NOT` 主动读取环境变量、密钥文件或鉴权头入帧。
- **Adapter** `SHOULD` 在预算允许范围内对 `activity_summary`、`summary`、`error_message`、`last_assistant_excerpt` 中明显的高危凭据模式（如 `Bearer <token>`、常见 API Key 前缀、含密码的 URL userinfo）尽力替换为 `[REDACTED]`，同时严守同步 **Ephemeral Adapter** `≤ 50ms` 的非阻塞硬预算。

---

## 6. Canonical Read Model（传输无关规范读模型）

**Monitor Core** 归约产出的只读状态视图由 [`schemas/v1/read-model.schema.json`](../../schemas/v1/read-model.schema.json) 精确定义，不绑定任何具体 IPC/HTTP/WebSocket 下游订阅传输：

1. **`InstanceState`**（单 **Agent Instance** 规范视图）：
   - 标识与状态：`instance_id`、`session_id`、`harness`、`primary_state`、`reason`（非空，默认 `"unknown"`）、`lifecycle`、`state_since`、`last_seen_at`、`turn_generation`。
   - 阻塞与后台任务：`pending_blockers[]`、`background_task_count`、`background_tasks[]`。
   - 观测完整度：`confidence`（`"authoritative" | "inferred"`）、`blind_spots[]`。
   - 拓扑与探活：`participation`（`"participant" | "auxiliary"`）、`parent_instance_id`（可 `null`）、`group_id`（可 `null`）、`member_name?`、`role?`、`forked_from?`、`parent_lost`（`boolean`）、`process`（可 `null`）。
   - 展示元数据与诊断：`metadata`、`tool_name?`、`activity_summary?`、`error_code?`、`error_message?`、`diagnostics?`（含 `skipped_intermediate`、`high_water_occurred_at`、`active_sources[]`）。
2. **`SessionAggregate`**（顶层 **Session** 规范聚合视图）：
   - 锚定信息：`session_id`、`harness`、`root_instance_id`（无主对等组为 `null`）、`group_id`（无组为 `null`）。
   - 聚合结果：`aggregated_state`（六态之一）、`root_state`（可 `null`）、`root_reason`（可 `null`）、`has_degraded_nodes`（`boolean`）、`counts_by_state`（六态计数对象）、`attention_instances`（需关注实例 ID 列表）。
   - 生命周期与内联成员：`archived`（`boolean`）、`updated_at`、`eviction_scheduled_at?`（可 `null`），以及**内联**的 `instances: InstanceState[]` 数组。
3. **`MonitorSnapshot`**（全局只读容器）：`{ schema_version: "1.0", captured_at, sessions: SessionAggregate[] }`。
