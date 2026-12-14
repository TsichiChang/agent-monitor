# 采用嵌套协议信封、25 类消息目录、白名单截断与双 Schema 交付结构锁定 v1 线级契约

为将 [ADR-0001](./0001-six-state-two-layer-agent-state-model.md) 至 [ADR-0006](./0006-mid-stream-attach-bootstrap-sync-and-cutover-contract.md) 锁定的全部状态机、拓扑聚合、本机传输、探活与中途接入契约收敛为语言无关、可直接校验与落地的工程规范，我们决定采用「固定 **Protocol Envelope** + 嵌套 `payload`」线级格式、`MAJOR.MINOR`（`"1.0"`）+ Tolerant Reader 版本演化策略、25 个规范消息类型目录（5 个连接级 + 19 个实例级 **Semantic Event** + 1 个 `state.snapshot`；正式以 `hitl.requested` / `hitl.resolved` 替代 `input.*`，以 `background_wait.started` / `ended` 对齐有限后台任务语义并移除 `instance.heartbeat`）、轻量元数据白名单与分级截断/尽力脱敏契约，以及同时交付入站线协议与 **Canonical Read Model** 的 Draft 2020-12 JSON Schema 与声明式 **Conformance Vector** 仓库结构。

## Considered Options

- **扁平单层消息结构（所有信封字段与业务字段平铺在同一 JSON 对象）**：放弃。25 类消息间字段命名极易冲突（如连接级与实例级共有 `reason`、`pid`、`started_at`），且破坏路由/去重/日志索引与业务载荷的清晰边界，显著恶化 JSON Schema 判别与多语言反序列化代码生成体验。
- **在顶层新增显式 `scope: "connection" | "instance"` 字段区分作用域**：放弃。连接级消息已由 `adapter.*` 命名空间与省略 `instance_id` 双重唯一界定，实例级消息必填 `instance_id`；另增 `scope` 字段既冗余又引入与 `instance_id` 存在性矛盾的非法组合状态。
- **在 JSON Schema 中强制 `additionalProperties: false` 禁止未知字段**：放弃。四端 **Adapter** 与 **Monitor Core** 在本机独立演进，严格拒收未知字段会导致 `1.x` 小版本新增可选元数据或子原因时破坏旧版 **Monitor Core** 的兼容性；改为 Tolerant Reader（忽略未知字段、未知 **State Reason** 降级为 `unknown`、未知 `type` 单行丢弃记计数不断连）。
- **继续沿用早先草案的 `input.requested` / `input.resolved` 命名**：放弃。`input` 易与普通用户对话输入混淆；改为 **`hitl.requested` / `hitl.resolved`** 更精确表达 Human-in-the-Loop 人类阻塞，并与全部其余 17 个 **Semantic Event** 保持统一过去分词时态。
- **在 Adapter 热路径强制执行 `MUST` 级全量密钥正则脱敏**：放弃。同步 **Ephemeral Adapter**（如 `agy` Hook / `statusLine`）端到端预算仅 `50ms`（[ADR-0004](./0004-uds-ndjson-local-transport-and-discovery-binding.md)），重度正则扫描可能反噬触发超时丢帧；改为元数据白名单源头隔离（不采集环境变量、鉴权头、命令全参、文件内容与 Diff）叠加 Adapter 侧 `SHOULD` 尽力脱敏。
- **仅交付入站线协议 JSON Schema（不含 Canonical Read Model Schema）**：放弃。缺少传输无关的 `InstanceState` 与 `SessionAggregate` 标准输出契约会让多 Agent 聚合摘要与跨语言 **Conformance Vector** 断言退回自然语言描述，无法形成「输入帧 → 归约 → 读模型」的机器可校验闭环。

## Consequences

- **统一 Protocol Envelope 与作用域分流**：
  - 顶层共享字段：`protocol_version`（`^[0-9]+\.[0-9]+$`，v1.0 为 `"1.0"`）、`type`（`^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$`）、`event_id`（非空 ≤ 128 bytes，**Monitor Core** 按 `(adapter_id, event_id)` 做有界窗口幂等去重）、`occurred_at`（RFC 3339 UTC 含毫秒精度）、`adapter_id`（非空 ≤ 128 bytes）、`harness`（v1 一等公民规范值 `claude | codex | agy | pi`，Schema 允许小写 slug `^[a-z][a-z0-9_-]{0,31}$` 兼容扩展）、`source_kind`（`daemon | extension | acp | hook | file_watcher | poller`）、可选 `seq`（`>= 1`，**Persistent Adapter** 在单个 `adapter_epoch` 内严格单调递增）、可选 `truncated`（仅被截断时置 `true`）、可选 `ext`（自由扩展对象，不驱动核心状态机）与必填 `payload` 对象。
  - 作用域由 **`adapter.*` 命名空间 + `instance_id` 存在性**双重确定：连接级帧禁止顶层 `instance_id`，实例级帧必填顶层 `instance_id`（非空 ≤ 256 bytes，Opaque）；JSON Schema 通过 `oneOf: [ConnectionFrame, InstanceFrame]` 严格约束。
- **完整 v1 消息类型目录（共 25 类）**：
  - **连接级（5 类，`adapter.*`）**：`adapter.hello`（含 `connection_mode: "persistent"`、`adapter_epoch`、`adapter_version?`、`pid?`、`default_blind_spots?`）、`adapter.bye`（`reason?`）、`adapter.heartbeat`（`interval_ms?`、`active_instance_count?`、`dropped_count?`）、`adapter.sync_start` / `adapter.sync_end`（`sync_id`、`reason`、`scope`、`snapshot_count?`）。
  - **实例级 Semantic Event（19 类）**：`instance.started`、`instance.ended`（`exited | cancelled | crashed`）、`turn.started`、`turn.activity`、`turn.ended`（含可选 `last_assistant_excerpt` 与 `skip_classifier`）、`turn.interrupted`、`retry.started` / `retry.ended`、`compact.started` / `compact.ended`、`subagent_wait.started` / `subagent_wait.ended`、`background_wait.started` / `background_wait.ended`（以当前活跃 `background_tasks[]` / `background_task_count` 全量幂等覆盖）、`hitl.requested` / `hitl.resolved`、`idle.entered`（`waiting_subagent | waiting_peer`）、`error.occurred`（含 `fatal?`）与 `topology.linked`（含 `link_confidence`）。
  - **实例级状态快照（1 类）**：`state.snapshot`（含 `primary_state`、`reason?`、`lifecycle`、可选 `pending_blockers` / `background_task_count` / `background_tasks` / `process` / `topology` / `metadata` / `confidence` / `blind_spots` / `sync_id`）。
  - 公共结构锁定：`ProcessFingerprint` 为 `{ pid, started_at, shared? }`（`started_at` 统一 RFC 3339 UTC 字符串）；规范 **Observability Blind Spot** 枚举为 `approval_state | user_question | subagent_topology | transient_retry | turn_boundary | background_tasks | process_liveness`。
- **轻量元数据白名单、截断预算与脱敏边界**：
  - 仅允许卡片与判定所需的最小白名单字段（`cwd`、`workspace_root`、`title`、`model`、`harness_version`、`tool_name`、`activity_summary`、**Pending Blocker** 摘要、`last_assistant_excerpt`、`error_code`、`error_message`、`background_tasks[]`、拓扑与进程指纹），明文排除完整对话流、工具正文输出、代码 Diff 与 Token/费用统计。
  - 短文本摘要推荐上限 **`512` bytes**（头截断）；`last_assistant_excerpt` 推荐上限 **`4 KiB`**（**尾保留截断**，优先保留末尾追问段落）；所有截断按 UTF-8 字符边界切分并置顶层 `truncated: true`，全帧严守 64 KiB 硬上限。
  - **Adapter** 侧 `SHOULD` 尽力脱敏摘要/报错中的高危凭据（替换为 `[REDACTED]`）且严禁读取环境变量或鉴权头入帧。
- **双 Schema 与语言无关仓库交付结构**：
  - 统一采用 **JSON Schema Draft 2020-12**，拆分为 `schemas/v1/` 下的模块文件（`common`、`envelope`、`adapter-events`、`semantic-events`、`state-snapshot`、`frame` 入口与 `read-model`），其中 `read-model.schema.json` 定义传输无关的 `InstanceState` 与内联 `instances: InstanceState[]` 的 `SessionAggregate`。
  - 协议与规范交付物固定分布在 `docs/spec/`（主规范 + `docs/spec/adapters/` 四端映射）、`schemas/v1/`、`conformance/v1/`（声明式 JSON 一致性测试向量）、根目录 `GLOSSARY.md` 与 `docs/adr/`，与参考实现（`src/`、`bin/`、`test/`）边界清晰隔离。
