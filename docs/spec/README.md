# Agent Monitor 跨 Harness 适配协议规范（v1.0）

本规范定义了一套**语言无关、单向只读、非托管**的跨 **Harness** AI Coding Agent 可观测性与状态机适配协议（v1.0），用于将 `claude`、`codex`、`agy`、`pi` 等独立运行的 AI Coding Agent 原生生命周期信号，经本机轻量转发翻译为统一的六态二层状态机、多 Agent 拓扑视图与确定性顶层 **Aggregated State**。

## 1. 架构定位与硬边界

- **单向只读观测（无进程托管）**：本协议 `MUST NOT` 要求 **Monitor Core** 或 **Adapter** 启动、重启、挂起或管理任何 **Harness** 进程，亦不提供反向控制面（不下发用户输入、不审批权限、不中断执行）。
- **中心单一归约（Thin Adapter / Canonical Reducer）**：**Adapter** 仅负责将特定 **Harness** 的原生信号翻译为标准 **Semantic Event** 与 **State Snapshot** 并转发；所有状态机归约、乱序高水位裁决、**Pending Blocker** 集合管理、**Turn-End Classifier** 调度、**Liveness Lease** 计时与多 Agent 聚合均由 **Monitor Core** 统一实现。
- **分层解耦**：
  1. **逻辑协议与状态机契约**：传输无关的消息信封、25 类规范消息目录、状态归约、拓扑聚合、失联兜底、中途接入与 **Canonical Read Model**。
  2. **本机转发传输绑定**：v1 唯一必选默认绑定为 POSIX `AF_UNIX` `SOCK_STREAM` + UTF-8 NDJSON 单向行流（见 [05-local-transport-uds-ndjson.md](./05-local-transport-uds-ndjson.md)）。
- **轻量元数据原则**：仅透传驱动状态机、拓扑聚合、探活与监控卡片摘要所需的最小白名单元数据；明文排除完整对话全文、工具正文输出、代码 Diff 与 Token/费用统计。
- **v1 一等公民 Harness**：`claude`（Claude Code）、`codex`（OpenAI Codex CLI）、`agy`（Google Antigravity）、`pi`（pi coding agent）。协议字段本身允许小写 slug 扩展以支持其他 **Harness**。

## 2. 规范性关键字与术语约定

本规范使用 RFC 2119 关键字 **`MUST`**、**`MUST NOT`**、**`SHOULD`**、**`SHOULD NOT`** 与 **`MAY`** 描述约束强度。

文中粗体领域术语（如 **Harness**、**Agent Instance**、**Primary State**、**State Reason**、**Hard Signal**、**Turn-End Classifier**、**Adapter**、**Monitor Core**、**Semantic Event**、**State Snapshot**、**Pending Blocker**、**Session**、**Root Instance**、**Collaboration Group**、**Auxiliary Instance**、**Aggregated State**、**Ingest Endpoint**、**Ephemeral Adapter**、**Persistent Adapter**、**Process Fingerprint**、**Adapter Heartbeat**、**Liveness Lease**、**Sync Batch**、**Observability Blind Spot**、**Protocol Envelope**、**Canonical Read Model**、**Conformance Vector**）均以根目录 [`GLOSSARY.md`](../../GLOSSARY.md) 的定义为准。

## 3. 规范文档索引

| 文档 | 覆盖范围 | 关联 ADR |
| :--- | :--- | :--- |
| [01-state-model-and-reducer.md](./01-state-model-and-reducer.md) | 六态二层模型、规范 `State Reason` 矩阵、`alive`/`ended` 生命周期、**Turn-End Classifier** 同步判定、非人类等待分层、迁移契约、**Pending Blocker** 并发集合、高水位乱序防御与 **State Snapshot** 四条保护规则 | [ADR-0001](../adr/0001-six-state-two-layer-agent-state-model.md)、[ADR-0002](../adr/0002-hybrid-event-snapshot-reducer-and-transition-contract.md) |
| [02-wire-protocol-and-metadata.md](./02-wire-protocol-and-metadata.md) | **Protocol Envelope**、作用域分流、`1.x` Tolerant Reader 演化、25 类规范消息载荷定义、公共数据结构、轻量元数据白名单、截断预算、脱敏边界与 **Canonical Read Model** | [ADR-0007](../adr/0007-wire-envelope-lightweight-metadata-and-schema-delivery.md) |
| [03-multi-agent-topology-and-aggregation.md](./03-multi-agent-topology-and-aggregation.md) | **Session** 边界、双维拓扑（派生边 + **Collaboration Group**）、三层参与度、确定性 **Aggregated State** 优先级、历史错误消化水位、延迟发现 `500ms` 合并缓冲与孤儿节点保留策略 | [ADR-0003](../adr/0003-multi-agent-session-topology-and-aggregation-contract.md) |
| [04-liveness-bootstrap-and-cutover.md](./04-liveness-bootstrap-and-cutover.md) | 两层探活分工、**Process Fingerprint** 单向核验、连接级 **Adapter Heartbeat**、意外 `EOF` 短路与宽限、多源 OR 保活、**Session** 原子归档、被动推入引导、**Sync Batch** 对账、`adapter_epoch`、Cutover 四规则与正交观测完整度 | [ADR-0005](../adr/0005-liveness-probing-connection-heartbeat-and-session-eviction.md)、[ADR-0006](../adr/0006-mid-stream-attach-bootstrap-sync-and-cutover-contract.md) |
| [05-local-transport-uds-ndjson.md](./05-local-transport-uds-ndjson.md) | POSIX `AF_UNIX` `SOCK_STREAM` + NDJSON 默认传输绑定、N-to-1 **Ingest Endpoint** 零文件发现优先级、文件权限、单实例保护、**Ephemeral Adapter** / **Persistent Adapter** 生命周期、64 KiB 帧上限与非阻塞背压熔断 | [ADR-0004](../adr/0004-uds-ndjson-local-transport-and-discovery-binding.md) |

### 分端 Adapter 映射规范（`docs/spec/adapters/`）

各 **Harness** 的逐项原生信号映射、合成标识规则、探活实现与降级盲区声明将作为分端映射文档落地于 `docs/spec/adapters/`（由独立分端决策工单分别定稿）：

- `docs/spec/adapters/claude.md`（Claude Code，`claude`）
- `docs/spec/adapters/codex.md`（OpenAI Codex CLI，`codex`）
- `docs/spec/adapters/agy.md`（Google Antigravity，`agy`）
- `docs/spec/adapters/pi.md`（pi coding agent，`pi`）

## 4. 机器可校验交付物

- **JSON Schema（Draft 2020-12）**：[`schemas/v1/`](../../schemas/v1/)
  - `common.schema.json`：共享枚举、标识符、时间戳与公共结构定义
  - `envelope.schema.json`：**Protocol Envelope** 基类与连接级/实例级作用域信封
  - `adapter-events.schema.json`：5 类连接级 `adapter.*` 消息
  - `semantic-events.schema.json`：19 类实例级 **Semantic Event** 消息
  - `state-snapshot.schema.json`：`state.snapshot` 实例全量观测快照
  - `frame.schema.json`：入站单帧校验总入口（`oneOf: [ConnectionFrame, InstanceFrame]`）
  - `read-model.schema.json`：传输无关的 **Canonical Read Model**（`InstanceState`、`SessionAggregate`、`MonitorSnapshot`）
- **声明式一致性测试向量**：[`conformance/v1/`](../../conformance/v1/)
  - 覆盖线级帧校验、单实例生命周期与 **Turn-End Classifier**、高水位乱序与快照四条保护规则、多 Agent 拓扑与聚合退场、失联探活与 **Session** 归档，以及中途接入 **Sync Batch** 对账与 Cutover。

## 5. 一致性分级（Conformance Profiles）

1. **Adapter Conformance**：发送的每条帧 `MUST` 通过 `schemas/v1/frame.schema.json` 校验，严格遵守 64 KiB 单帧上限、白名单元数据与非阻塞超时/背压预算，绝不因观测失败阻塞宿主 **Harness**。
2. **Monitor Core Conformance**：实现 `docs/spec/01`–`05` 规定的中心归约器、多 Agent 聚合器、探活/归档引擎与 UDS NDJSON **Ingest Endpoint**，并通过 `conformance/v1/` 全部 6 组 **Conformance Vector** 断言（输出读模型符合 `schemas/v1/read-model.schema.json`）。
