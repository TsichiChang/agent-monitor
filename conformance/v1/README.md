# Agent Monitor v1.0 Conformance Vectors

本目录包含语言无关的纯 JSON 声明式 **Conformance Vector**，用于验证任意语言实现的 **Monitor Core** 归约器、多 Agent 聚合器、探活/归档引擎、中途接入对账以及线级 JSON Schema 校验是否完全符合 [`docs/spec/`](../../docs/spec/README.md) 与 [`schemas/v1/`](../../schemas/v1/)。

## 目录结构

| 文件 | 覆盖范围 |
| :--- | :--- |
| `01-wire-envelope-validation.json` | 线级 **Protocol Envelope**、`oneOf: [ConnectionFrame, InstanceFrame]`、Tolerant Reader 未知字段/子原因与非法帧拒绝 |
| `02-single-instance-and-classifier.json` | 单实例生命周期、宽容跃迁（`skipped_intermediate`）、同步 **Turn-End Classifier** 与 `turn_generation` 抢占保护、具名/匿名 **Pending Blocker** 并发保护、`working (waiting_background)` 护栏 |
| `03-ordering-and-snapshot-guards.json` | `(adapter_id, event_id)` 幂等去重、同源单调 `seq`、`50ms` 并发窗口权威/阶段序裁决，以及 **State Snapshot** 四条保护规则 |
| `04-multi-agent-topology-and-aggregation.json` | 双维拓扑、**Auxiliary Instance** 隔离与冒泡、五级 **Aggregated State** 优先级、历史 `ended (error)` 消化水位、无主对等组退场、`explicit > heuristic` 防环、`500ms` 合并缓冲、悬空父边与孤儿 `parent_lost` |
| `05-liveness-probing-and-eviction.json` | 连接级 **Adapter Heartbeat**、业务静默不误杀、无保护盲区 30m 安全网、**Process Fingerprint** 单向语义、意外 `EOF` 死亡短路与 `5s` 宽限、多源 OR 保活、`stale` 收敛/复活清旧阻塞、**Session** 原子归档 |
| `06-bootstrap-sync-and-cutover.json` | 被动推入引导、**Sync Batch** 同 `adapter_id` 作用域缺失对账、`adapter_epoch` 重置、Cutover 四规则、`sync_end` 提前冲刷合并缓冲与 `confidence`/`blind_spots[]` 收敛 |

## 执行模型约定

### 1. Schema 校验向量（`kind: "wire_validation"`）

每个用例包含单条待测 `frame`、期望结果 `expect_valid`（`true | false`）以及预期行为说明（如 `expected_action: "accept" | "drop_single_line"`）。

### 2. 行为归约向量（`kind: "reducer_scenario"`）

每个用例在隔离的虚拟时钟与初始空状态下按顺序执行 `steps[]`：

- `{"op": "config", "classifier_enabled": boolean, "initial_now": Timestamp}`：设置虚拟时钟初始值与可选开关（默认 `classifier_enabled: false`）。
- `{"op": "frame", "connection_id": string, "frame": <Frame>}`：经指定虚拟连接向 **Monitor Core** 注入一条符合 `schemas/v1/frame.schema.json` 的入站帧。
- `{"op": "clock_advance", "ms": integer}`：向前推进虚拟时钟指定毫秒数，触发到期计时器（如 `500ms` 合并缓冲、`5s` 断连宽限、`30s` **Liveness Lease**、`15m`/`30m` 归档倒计时）。
- `{"op": "classifier_result", "instance_id": string, "turn_generation": integer, "outcome": "finished" | "waiting_input" | "timeout" | "error"}`：模拟 **Turn-End Classifier** 异步返回结果。
- `{"op": "process_probe", "pid": integer, "started_at": Timestamp, "alive": boolean}`：配置虚拟本机 OS 进程核验结果（并在按需/周期探活时生效）。
- `{"op": "connection_eof", "connection_id": string}`：模拟指定连接的底层传输断开（若之前未收到 `adapter.bye` 且发送过 `adapter.hello`，视为意外 `EOF`）。
- `{"op": "assert", "expect": { ... }}`：对当前 **Canonical Read Model** 断言：
  - `read_model`（可选）：完整 `MonitorSnapshot` 对象，须同时通过 `schemas/v1/read-model.schema.json` 校验；
  - `instances`（可选）：按 `instance_id` 索引的部分字段子集匹配断言；
  - `sessions`（可选）：按 `session_id`（或 `root_instance_id` / `group_id`）匹配顶层 `SessionAggregate` 关键字段断言；
  - `session_count`（可选）：当前活跃（非归档）或可见 **Session** 数量断言；
  - `diagnostics`（可选）：诊断计数器断言（如 `unknown_type_dropped`、`cycle_rejected`）。
