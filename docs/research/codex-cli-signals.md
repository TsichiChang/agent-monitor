# OpenAI Codex CLI (`codex`) 可观测信号与多 Agent 生命周期调研

- **关联工单**：`TsichiChang/agent-monitor#3`（Map：`#1`）
- **调研范围**：非托管、单向只读被动观测前提下的 OpenAI Codex CLI 一手信号源、交互式 TUI 与程序化模式差异、完整运行态覆盖与盲区矩阵、多 Agent 拓扑与关联标识、中途接入（Mid-stream Attach）快照重建及 Liveness / Stale 探活机制
- **基准版本与一手依据**：
  - **官方源码（`openai/codex` `main` 分支）**：
    - Hooks 引擎与 Schema：[`codex-rs/hooks/src/lib.rs`](https://github.com/openai/codex/blob/main/codex-rs/hooks/src/lib.rs)、[`schema.rs`](https://github.com/openai/codex/blob/main/codex-rs/hooks/src/schema.rs)、[`legacy_notify.rs`](https://github.com/openai/codex/blob/main/codex-rs/hooks/src/legacy_notify.rs)、[`engine/discovery.rs`](https://github.com/openai/codex/blob/main/codex-rs/hooks/src/engine/discovery.rs)、[`engine/dispatcher.rs`](https://github.com/openai/codex/blob/main/codex-rs/hooks/src/engine/dispatcher.rs)、[`engine/command_runner.rs`](https://github.com/openai/codex/blob/main/codex-rs/hooks/src/engine/command_runner.rs)、[`protocol/src/hooks.rs`](https://github.com/openai/codex/blob/main/codex-rs/protocol/src/hooks.rs)、[`core/src/hook_runtime.rs`](https://github.com/openai/codex/blob/main/codex-rs/core/src/hook_runtime.rs)
    - App Server 与共享 Daemon：[`codex-rs/app-server-daemon/src/lib.rs`](https://github.com/openai/codex/blob/main/codex-rs/app-server-daemon/src/lib.rs)、[`client.rs`](https://github.com/openai/codex/blob/main/codex-rs/app-server-daemon/src/client.rs)、[`codex-rs/app-server/src/lib.rs`](https://github.com/openai/codex/blob/main/codex-rs/app-server/src/lib.rs)、[`thread_status.rs`](https://github.com/openai/codex/blob/main/codex-rs/app-server/src/thread_status.rs)、[`outgoing_message.rs`](https://github.com/openai/codex/blob/main/codex-rs/app-server/src/outgoing_message.rs)、[`bespoke_event_handling.rs`](https://github.com/openai/codex/blob/main/codex-rs/app-server/src/bespoke_event_handling.rs)、[`tui/src/startup_orchestration.rs`](https://github.com/openai/codex/blob/main/codex-rs/tui/src/startup_orchestration.rs)
    - Rollout 持久化与状态库：[`codex-rs/rollout/src/policy.rs`](https://github.com/openai/codex/blob/main/codex-rs/rollout/src/policy.rs)、[`recorder.rs`](https://github.com/openai/codex/blob/main/codex-rs/rollout/src/recorder.rs)、[`compression.rs`](https://github.com/openai/codex/blob/main/codex-rs/rollout/src/compression.rs)、[`rollout_file_name.rs`](https://github.com/openai/codex/blob/main/codex-rs/rollout/src/rollout_file_name.rs)、[`writer_lock.rs`](https://github.com/openai/codex/blob/main/codex-rs/rollout/src/writer_lock.rs)、[`state/src/runtime/threads.rs`](https://github.com/openai/codex/blob/main/codex-rs/state/src/runtime/threads.rs)、[`state/src/model/graph.rs`](https://github.com/openai/codex/blob/main/codex-rs/state/src/model/graph.rs)、[`thread-store/src/local/thread_history.rs`](https://github.com/openai/codex/blob/main/codex-rs/thread-store/src/local/thread_history.rs)
    - 多 Agent、审批与工具表面：[`codex-rs/core/src/agent/status.rs`](https://github.com/openai/codex/blob/main/codex-rs/core/src/agent/status.rs)、[`registry.rs`](https://github.com/openai/codex/blob/main/codex-rs/core/src/agent/registry.rs)、[`control.rs`](https://github.com/openai/codex/blob/main/codex-rs/core/src/agent/control.rs)、[`control/spawn.rs`](https://github.com/openai/codex/blob/main/codex-rs/core/src/agent/control/spawn.rs)、[`control/runtime_context.rs`](https://github.com/openai/codex/blob/main/codex-rs/core/src/agent/control/runtime_context.rs)、[`tools/approvals.rs`](https://github.com/openai/codex/blob/main/codex-rs/core/src/tools/approvals.rs)、[`tools/hook_names.rs`](https://github.com/openai/codex/blob/main/codex-rs/core/src/tools/hook_names.rs)、[`tools/handlers/request_user_input.rs`](https://github.com/openai/codex/blob/main/codex-rs/core/src/tools/handlers/request_user_input.rs)、[`tools/handlers/multi_agents_v2.rs`](https://github.com/openai/codex/blob/main/codex-rs/core/src/tools/handlers/multi_agents_v2.rs)
    - 非交互输出与遥测：[`codex-rs/exec/src/exec_events.rs`](https://github.com/openai/codex/blob/main/codex-rs/exec/src/exec_events.rs)、[`codex-rs/otel/src/events/session_telemetry.rs`](https://github.com/openai/codex/blob/main/codex-rs/otel/src/events/session_telemetry.rs)、[`codex-rs/otel/src/metrics/names.rs`](https://github.com/openai/codex/blob/main/codex-rs/otel/src/metrics/names.rs)
  - **本机二进制与 Schema 实测验证**：本机 `/opt/homebrew/bin/codex --version` 实测为 `codex-cli 0.172.0`，通过 `codex features list`、`codex app-server generate-ts` 导出全套官方协议 TypeScript 类型声明，并对 `~/.codex/` 目录结构及 SQLite 表结构（仅 `.schema` 与系统枚举值，不含任何个人 Prompt、Token、密钥或 PII）完成只读核验。

---

## 核心结论摘要

1. **Codex CLI（v0.172.0）已演进为「共享 App-Server Daemon + 原生 14 事件 Hooks + SQLite/Rollout 持久化 + OS 文件锁」四层可观测体系**，与早期仅靠 `notify` + 明文 JSONL 的认知有本质区别：
   - **默认交互式 TUI 已走共享后台 App-Server Daemon**：`daemon_auto_start`（`stable: true`）与 `tui_app_server`（已常驻）使默认 `codex` TUI 自动连接 `~/.codex/app-server-control/app-server-control.sock`（WebSocket-over-UDS JSON-RPC 2.0）。在该模式下，被动 Monitor 客户端连接同一套接字即可收到全服广播的 `thread/status/changed`（权威暴露 `notLoaded | idle | systemError | active(waitingOnApproval | waitingOnUserInput)`），并覆盖全部审批、提问与子代理线程。
   - **原生 14 事件 Hooks 已转正默认启用**（`hooks = stable/true`）：支持 `async: true` 非阻塞命令执行，覆盖 `PreModelRequest`/`PostModelRequest`、`PreToolUse`/`PostToolUse`、`PermissionRequest`、`PreCompact`/`PostCompact`、`SessionStart`/`SessionEnd`、`UserPromptSubmit`、`SubagentStart`/`SubagentStop`、`Stop` 与 **`Interrupt`**（领先 Claude Code 标准 Hooks 的关键优势）。这是覆盖 `--no-daemon` 内嵌模式、`codex exec` 与 Codex Desktop 私有 `app-server` 的**唯一跨模式实时推通道**。
2. **三类核心原生盲区决定必须多通道融合，绝不能单押 Rollout JSONL 或单押 Daemon**：
   - **Rollout JSONL 刻意丢弃所有瞬态阻断与重试事件**：[`rollout/src/policy.rs`](https://github.com/openai/codex/blob/main/codex-rs/rollout/src/policy.rs#L175-L241) 明确将 `ExecApprovalRequest`、`ApplyPatchApprovalRequest`、`RequestPermissions`、`RequestUserInput`、`ElicitationRequest`、`Error`、`StreamError`（限流/断流重试）、`ItemStarted`/`ExecCommandBegin`、`HookStarted/Completed`、`Collab*Begin/End`、`ShutdownComplete` 归为瞬态事件**不落盘**。纯磁盘跟踪**永远无法精确观测等待审批/用户输入或限流重试**。
   - **Hooks 通道的两处关键缺失**：① `request_user_input` 工具不实现 `pre_tool_use_payload` 且不走 `PermissionRequest`，MCP `ElicitationRequest` 亦不走 `PermissionRequest`，导致 Hooks 侧无法捕获「请求用户输入 / MCP 表单提问」；② `Interrupt` 与 `SessionEnd` 均为 **root-only**（子代理中断/关闭不触发），且进程 `SIGKILL`/崩溃时 `SessionEnd` 不触发。
   - **共享 Daemon 并非覆盖 100% 进程**：`codex --no-daemon`、`codex exec` 与 Codex Desktop（内置独立 `codex app-server --stdio` 子进程）均不托管在 `~/.codex/app-server-control/app-server-control.sock` 上。
3. **多 Agent 拓扑在磁盘与协议层均为一等公民，且 `state_5.sqlite` 提供无歧义有向边表**：
   - 每个 Agent（含根线程与各级子代理）均为独立的 UUIDv7 `thread_id`；整棵树共享 `session_id`（等于根线程 ID）；`SubAgentSource::ThreadSpawn` 携带 `{ parent_thread_id, depth, agent_path, agent_nickname, agent_role }`；SQLite 表 `thread_spawn_edges (parent_thread_id, child_thread_id PRIMARY KEY, status IN ('open','closed'))` 持久化整棵派生树（支持多层嵌套如 `depth: 2`, `agent_path: "/root/task/subtask"`）。
   - **重要不对称性**：`CollabAgentStatus` 仅 7 态（`pendingInit | running | interrupted | completed | errored | shutdown | notFound`），不含等待审批态；`request_user_input` 在源码中被硬限制为 **root-only**；子代理需要工具/沙箱/网络审批时，需通过子代理自身线程的 `ThreadStatus.activeFlags=["waitingOnApproval"]` 或 Hooks 中的 `PermissionRequest(agent_id=<child_thread_id>)` 观测。
4. **中途接入（Mid-stream Attach）与崩溃探活具备内核级利器**：
   - 共享 Daemon 在线时，通过 `thread/loaded/list` + `thread/list(useStateDbOnly: true)` + `thread/read(includeTurns: false)` 可**零损重建全部运行态（含精确等待审批/输入态）与子代理树**。
   - 离线/非 Daemon 场景下，Codex 为每个活跃打开线程在 `~/.codex/thread-writer-locks/<thread_id>.lock` 持有 **OS 级独占 `flock`**（进程崩溃/强杀时内核自动释放锁），配合 `state_5.sqlite`（`threads` + `thread_spawn_edges`）与 `thread_history_1.sqlite`（`thread_turns.status`）或 `.jsonl`/`.jsonl.zst` 尾部解析，可高置信度重建活跃会话集合与子代理拓扑，唯独无法还原瞬态 `waitingOnApproval` / `waitingOnUserInput` / `StreamError` 重试态。

---

## 问题 1：可用信号源清单、Schema 与交互/程序化模式可用性

### 1.1 总览对比矩阵

| 信号源 | 推 / 拉 | 交互式 TUI（默认 Daemon） | 交互式 TUI（`--no-daemon`） | 程序化模式（`codex exec` / Desktop `app-server`） | 主要延迟 | 权威定位与核心局限 |
|---|---|---|---|---|---|---|
| **共享 `app-server` Daemon 控制套接字**<br>(`~/.codex/app-server-control/app-server-control.sock` / `codex app-server proxy`) | 推（WS-over-UDS 通知）+ 拉（JSON-RPC 查询） | **原生可用**（`daemon_auto_start=true` 默认启用） | 不可见（内嵌私有 server） | `codex exec` 不可见（除非显式 `--remote`）；Desktop 使用独立 `--stdio` 进程不可见 | ~0 ms | **最权威、唯一无盲区的单/多 Agent 实时运行态源**；但只覆盖连接该 daemon 的会话，且持久订阅需防范阻止空闲子代理卸载 |
| **原生 Hooks 引擎（14 事件）**<br>(`hooks.json` / `config.toml` `[hooks]`) | 推（`command` / `mcp_tool`，支持 `async: true`） | **原生可用**（`hooks=stable/true`） | **原生可用** | **原生可用**（受 hook trust / `--dangerously-bypass-hook-trust` 约束；远程/云端 executor 路径有别） | ~10–50 ms | **唯一跨所有本地运行模式的实时推通道**；覆盖 `PreModelRequest` 与根 `Interrupt`，但缺 `RequestUserInput` / `ElicitationRequest` 与崩溃退出 |
| **旧版 `notify` 钩子**<br>(`config.toml` 顶层 `notify = [...]`) | 推（进程 argv 末参传 JSON） | 可用（仅 `agent-turn-complete`） | 可用 | `codex exec` 可用；Desktop/托管 client 同样走 `core` 回合结束路径，但项目级 `.codex/config.toml` 忽略此项 | 回合结束 | 极粗粒度，**仅回合正常完成 1 个事件**（内部复用 `HookEvent::AfterAgent`），已被 14 事件 Hooks 全面超集替代 |
| **本地 SQLite 状态库与历史投影**<br>(`state_5.sqlite`、`thread_history_1.sqlite`、`queue_1.sqlite`、`logs_2.sqlite`) | 拉（只读 SQLite WAL 查询） | **原生可用** | **原生可用** | `codex exec` 默认可用（`--ephemeral` 不落盘）；Desktop 共享同一 `$CODEX_HOME` 可用 | 几十 ms–秒级 | **多 Agent 拓扑与冷启动元数据真源**（`threads`、`thread_spawn_edges`、`thread_turns`）；无瞬态审批/输入/重试态 |
| **OS 线程写锁文件**<br>(`~/.codex/thread-writer-locks/<thread_id>.lock`) | 拉（非阻塞 `flock` 探测） | **原生可用** | **原生可用** | 非 `--ephemeral` 均可用 | ~0 ms | **内核级 Liveness 真源**：打开线程的 `RolloutWriterTask` 持续持有 `WriterLockGuard`，进程强杀/崩溃时内核自动释放 |
| **Rollout JSONL / Zstd 文件**<br>(`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl[.zst]`) | 拉 / FS Watch Tail | **原生可用**（热文件为 `.jsonl`，冷文件后台压缩为 `.jsonl.zst`） | **原生可用** | `--ephemeral` 不写盘；其余可用 | 缓冲/刷新驱动 | 持久化回合与工具完成记录，**但刻意过滤掉所有审批、用户输入、错误、重试、工具开始与子代理开始事件** |
| **`codex exec --json` 事件流** | 推（stdout JSONL） | 不可用 | 不可用 | **仅 `codex exec --json`**（需启动方捕获 stdout） | ~0 ms | 仅适用于受控的非交互子进程 stdout 捕获，不适用于非托管被动观测 |
| **OpenTelemetry (`[otel]`) 与 `[tui]` 终端通知** | 推（OTLP / OSC9 / BEL） | OTel 需用户显式配置；`[tui]` 仅终端视觉/响铃 | 同左 | OTel 跨模式可用；`[tui]` 仅 TUI | 批导出（秒级） | 辅助遥测通道（含 `codex.api_request`、`codex.sse_event`、`codex.tool_decision`、`codex.multi_agent.*` 指标/事件），不适合作为主状态机 |

---

### 1.2 信号源一：共享 `app-server` Daemon 控制套接字与协议（TUI 默认核心通道）

根据 `codex features list` 实测与 [`tui/src/startup_orchestration.rs`](https://github.com/openai/codex/blob/main/codex-rs/tui/src/startup_orchestration.rs#L641-L645)，v0.172.0 中 `tui_app_server` 已移除开关并常驻开启，`daemon_auto_start` 为 `stable: true`：
- 当用户直接执行 `codex`（未传 `--no-daemon` 且未指定 `--remote`）时，交互式 TUI 会自动连接或拉起受管本地 `app-server` 后台守护进程，其默认监听套接字为：
  - Unix/macOS：**`$CODEX_HOME/app-server-control/app-server-control.sock`**（默认 `~/.codex/app-server-control/app-server-control.sock`，[`app-server-daemon/src/lib.rs`](https://github.com/openai/codex/blob/main/codex-rs/app-server-daemon/src/lib.rs#L40)）。
  - 协议传输：UDS 之上的 **WebSocket (`ws://localhost/`) + JSON-RPC 2.0**（[`app-server-daemon/src/client.rs`](https://github.com/openai/codex/blob/main/codex-rs/app-server-daemon/src/client.rs#L61-L71)），官方 CLI 还提供 `codex app-server proxy [--sock <SOCKET_PATH>]` 直接桥接 stdio JSON-RPC 到该套接字。
  - 状态与 PID 文件目录：`~/.codex/app-server-daemon/`（含 `daemon.pid`、`daemon.lock`、`settings.json`，[`app-server-daemon/src/lib.rs`](https://github.com/openai/codex/blob/main/codex-rs/app-server-daemon/src/lib.rs#L65-L71)）。

#### 权威运行态模型与多客户端广播机制（一手源码核验）

1. **一等运行态枚举 `ThreadStatus`**（`codex app-server generate-ts` -> `v2/ThreadStatus.ts`、`v2/ThreadActiveFlag.ts`）：
   ```ts
   export type ThreadStatus =
     | { type: "notLoaded" }
     | { type: "idle" }
     | { type: "systemError" }
     | { type: "active"; activeFlags: Array<"waitingOnApproval" | "waitingOnUserInput"> };
   ```
   [`app-server/src/bespoke_event_handling.rs`](https://github.com/openai/codex/blob/main/codex-rs/app-server/src/bespoke_event_handling.rs#L657-L1050) 将底层事件精确映射至 `ThreadWatchManager`：
   - `EventMsg::TurnStarted` → `active { activeFlags: [] }`
   - `EventMsg::ExecApprovalRequest` / `ApplyPatchApprovalRequest` / `RequestPermissions` / **`ElicitationRequest`** → 持有 `Permission` RAII Guard → `active { activeFlags: ["waitingOnApproval"] }`
   - `EventMsg::RequestUserInput` → 持有 `UserInput` RAII Guard → `active { activeFlags: ["waitingOnUserInput"] }`
   - `EventMsg::TurnComplete` / `EventMsg::TurnAborted` → 释放待决请求并转 `idle`（若 `turn_failed` 则保留错误语义）
   - `EventMsg::Error` → `systemError`
2. **全服广播与自动子线程监听**：
   - `ThreadWatchManager::mutate_and_publish` 调用 `OutgoingMessageSender::send_server_notification(ServerNotification::ThreadStatusChanged(...))`（[`app-server/src/thread_status.rs`](https://github.com/openai/codex/blob/main/codex-rs/app-server/src/thread_status.rs#L229-L237)、[`outgoing_message.rs`](https://github.com/openai/codex/blob/main/codex-rs/app-server/src/outgoing_message.rs#L990-L1055)），当目标连接切片为空时直接发送 `OutgoingEnvelope::Broadcast` 至**所有已初始化客户端**！
   - 当任何新线程创建（**包括所有派生的子代理线程**）时，[`app-server/src/lib.rs`](https://github.com/openai/codex/blob/main/codex-rs/app-server/src/lib.rs#L1370-L1388) 的 `thread_created_rx` 循环会自动将全部在线客户端（排除内部 `MESSAGE_BOARD_CLIENT_NAME`）挂载到该线程的监听器上。
3. **关键只读查询 RPC & 通知方法**（`ClientRequest.ts`、`ServerNotification.ts`、`ServerRequest.ts`）：
   - **只读拉取**：`thread/loaded/list`（返回当前驻留内存的所有活跃线程 ID）、`thread/list`（支持 `useStateDbOnly: true`、`sourceKinds`、`cwd`、`archived`、`includedThreadIds`）、`thread/read`（设 `includeTurns: false` 获取轻量元数据与实时 `status`）、`thread/turns/list`、`thread/items/list`、`hooks/list`。
   - **关键实时通知**：`thread/started`、`thread/status/changed`、`thread/closed`、`thread/archived`、`turn/started`、`turn/completed`、`item/started`、`item/completed`（含 `commandExecution`、`fileChange`、`mcpToolCall`、`collabAgentToolCall`、`subAgentActivity`、`contextCompaction`、`reasoning`、`agentMessage`）、`error`（含 `willRetry: boolean` 区分限流/断流重试与致命失败）、`thread/compacted`、`serverRequest/resolved`、`hook/started`、`hook/completed`、`account/rateLimits/updated`、`thread/tokenUsage/updated`。
   - **被动客户端安全约束**：
     - 握手 `initialize` 时务必设置 `capabilities.requiredHumanApproval = false`（避免注册进 `human_approval_connections`，绝不抢占 TUI 人工审批），并用 `optOutNotificationMethods` 屏蔽高吞吐流式 delta（如 `item/agentMessage/delta`、`item/commandExecution/outputDelta`、`item/reasoning/textDelta`）。
     - **资源驻留副作用警示**：由于 [`app-server/src/lib.rs`](https://github.com/openai/codex/blob/main/codex-rs/app-server/src/lib.rs#L1375) 明确注释“订阅会使空闲子线程保持加载状态（延后 `UnloadingState` 回收）”，被动 Monitor 应结合策略对已进入 `idle`/`closed` 的子线程显式调用 `thread/unsubscribe`，或仅在需要时短连拉取快照。

---

### 1.3 信号源二：原生 Hooks 引擎（14 个事件，跨所有本地模式）

Codex CLI v0.172.0 将 Hooks 引擎设为 `stable: true`（默认开启）。发现规则见 [`hooks/src/engine/discovery.rs`](https://github.com/openai/codex/blob/main/codex-rs/hooks/src/engine/discovery.rs#L179-L405) 与 [`protocol/src/hooks.rs`](https://github.com/openai/codex/blob/main/codex-rs/protocol/src/hooks.rs)：
- **配置位置**：支持 JSON 文件（`~/.codex/hooks.json`、受信任项目 `<repo>/.codex/hooks.json`）与 TOML 内联（`~/.codex/config.toml` 或项目 `.codex/config.toml` 的 `[hooks]` 表），以及插件/受管策略层。
- **处理器类型（`HookHandlerConfig`）**：`"command"`（支持 **`async: true`** 异步非阻塞执行，由 `CommandHookRuntime` 限并发 `MAX_CONCURRENT_ASYNC_HOOKS = 8` 后台派发，且 `async` Hook 不对外发送 UI 通知以避免干扰终端，[`core/src/hook_runtime.rs`](https://github.com/openai/codex/blob/main/codex-rs/core/src/hook_runtime.rs#L1026)）、`"mcp_tool"`、`"prompt"`、`"agent"`。
- **信任门槛**：用户/项目级非受管 Hook 受持久化信任哈希（`[hooks.state.<key>].trusted_hash`）保护，首次运行需交互式信任或在自动化模式传 `--dangerously-bypass-hook-trust`。
- **完整 14 个 Hook 事件清单与 Schema**（严格核验自 [`hooks/src/lib.rs`](https://github.com/openai/codex/blob/main/codex-rs/hooks/src/lib.rs#L27-L56)、[`hooks/src/schema.rs`](https://github.com/openai/codex/blob/main/codex-rs/hooks/src/schema.rs)、[`core/src/hook_runtime.rs`](https://github.com/openai/codex/blob/main/codex-rs/core/src/hook_runtime.rs)）：

| 类别 | `hook_event_name` | Matcher 维度 | 关键 stdin JSON 字段（均含 `session_id`, `cwd`, `transcript_path`, `hook_event_name`） | 子代理触发？ | 行为要点与盲区 |
|---|---|---|---|---|---|
| **会话生命周期** | `SessionStart` | `source`（`startup`\|`resume`\|`clear`\|`compact`\|`fork`） | `model`, `permission_mode`, `source` | 否（改发 `SubagentStart`） | 根线程首个回合前消费待决 start source 时触发；系统内部子代理跳过 |
| | `SessionEnd` | `reason`（当前恒为 `"other"`） | `reason`（无 `model`/`turn_id`） | **否（root-only）** | 仅根线程正常 teardown 触发；先 flush rollout；超时默认 1s、上限 3s；**`SIGKILL`/OOM/强杀不触发** |
| **回合与中断** | `UserPromptSubmit` | 无（忽略 matcher） | `turn_id`, `model`, `permission_mode`, `prompt`, `agent_id?`, `agent_type?` | 是（仅 `UserInput`） | 仅用户/注入 `UserInput` 触发；`InterAgentCommunication` 邮箱投递**不触发**（[`hook_runtime.rs`](https://github.com/openai/codex/blob/main/codex-rs/core/src/hook_runtime.rs#L868)） |
| | `Stop` | 无 | `turn_id`, `model`, `permission_mode`, `stop_hook_active`, `last_assistant_message` | 否（改发 `SubagentStop`） | 根线程正常回合结束触发；可返回 `decision: "block"` 强制续跑 |
| | `Interrupt` | 无 | `turn_id`, `model`, `permission_mode` | **否（root-only）** | **根线程用户中断实时推送信号**！中断后先 flush rollout 再触发；**子代理被 `interrupt_agent` 中断时不触发** |
| **LLM 采样** | `PreModelRequest` | 无 | `session_id`, `turn_id`, `model`, ... | 是 | 每次模型采样请求发出前触发，精准标志「进入推理/模型调用」 |
| | `PostModelRequest` | 无 | `status`（`completed`\|`failed`\|`cancelled`）, `error?`, `token_usage`, `response_id?` | 是 | 单次采样结束/失败/取消时触发，可辅助观测单次请求错误与用量 |
| **工具与审批** | `PreToolUse` | `tool_name`（含兼容别名：`apply_patch` 匹配 `Write`\|`Edit`，`spawn_agent` 匹配 `Agent`） | `turn_id`, `tool_name`, `tool_input`, `tool_use_id`, `parent_tool_use_id?`, `workspace_cwd?`, `tool_target_is_remote?`, `review_only?`, `agent_id?`, `agent_type?` | 是 | **仅对实现 `pre_tool_use_payload` 的工具触发**：`Bash`（`exec_command`）、`write_stdin`、`apply_patch`、MCP 工具、extension tools、`spawn_agent`、code-mode wait；**不覆盖 `request_user_input`** |
| | `PermissionRequest` | `tool_name`（含兼容别名） | `turn_id`, `tool_name`, `tool_input`, `model`, `permission_mode`, `agent_id?`, `agent_type?`（**无 `tool_use_id`**） | 是 | 在 [`core/src/tools/approvals.rs`](https://github.com/openai/codex/blob/main/codex-rs/core/src/tools/approvals.rs#L604) 审批入口触发，覆盖 `ExecCommand`、`WriteStdin`、`ApplyPatch`、`McpToolCall`、`NetworkAccess`、`RequestPermissions`；**注意**：它在交由人工/Guardian 自动审批**之前**运行，若后续被 Guardian 自动放行则并未真正阻塞人类；且**不覆盖 `RequestUserInput` 与 MCP `ElicitationRequest`** |
| | `PostToolUse` | `tool_name`（含兼容别名） | `turn_id`, `tool_name`, `tool_input`, `tool_response`, `tool_use_id`, `parent_tool_use_id?`, `agent_id?`, `agent_type?` | 是 | 工具执行完成后触发（含 `tool_response`）；工具审批被拒或中断时跳过 |
| **上下文压缩** | `PreCompact` | `trigger`（`manual`\|`auto`） | `turn_id`, `model`, `trigger`, `agent_id?`, `agent_type?` | 是 | 手动/自动上下文压缩前触发 |
| | `PostCompact` | `trigger`（`manual`\|`auto`） | `turn_id`, `model`, `trigger`, `agent_id?`, `agent_type?` | 是 | 上下文压缩完成后触发 |
| **多 Agent** | `SubagentStart` | `agent_type`（角色名，默认 `"default"`） | `turn_id`, `model`, `permission_mode`, `agent_id`（子代理 `thread_id`）, `agent_type` | 是（专用于 `ThreadSpawn`） | 派生子代理首次运行（`Startup`/`Fork`）时触发；`session_id` 为**根线程 ID**；系统内部子代理（`review`/`compact`/`guardian`/`memory_consolidation`）不触发 |
| | `SubagentStop` | `agent_type` | `turn_id`, `model`, `permission_mode`, `stop_hook_active`, `agent_id`, `agent_type`, `transcript_path`（**父线程 rollout 路径**）, `agent_transcript_path`（**子代理 rollout 路径**）, `last_assistant_message` | 是（专用于 `ThreadSpawn`） | 子代理回合完成时触发；注意 `session_id` 为根 ID 而 `transcript_path` 为直接父线程路径，**无显式 `parent_thread_id` 字段** |

---

### 1.4 信号源三：旧版 `notify` 钩子（`legacy_notify`）

定义在 `~/.codex/config.toml` 顶层 `notify = ["program", ...]`（项目级 `.codex/config.toml` 出于安全考虑忽略该配置）。实现位于 [`codex-rs/hooks/src/legacy_notify.rs`](https://github.com/openai/codex/blob/main/codex-rs/hooks/src/legacy_notify.rs) 与 [`core/src/session/turn.rs`](https://github.com/openai/codex/blob/main/codex-rs/core/src/session/turn.rs#L1114-L1135)：
- 仅在回合正常结束、`Stop` Hook 之后触发一次（`HookEvent::AfterAgent`），将单个 JSON 字符串追加为子进程最后一个命令行参数，且关闭 stdin/stdout/stderr（fire-and-forget）：
  ```json
  {
    "type": "agent-turn-complete",
    "thread-id": "<thread_id>",
    "turn-id": "<turn_id>",
    "cwd": "/abs/path",
    "client": "codex-tui",
    "input-messages": ["..."],
    "last-assistant-message": "..."
  }
  ```
- **局限**：只有 1 个事件（无法区分会话开始、工具执行、审批等待、用户中断、报错、退出），仅适合作为极简兜底或历史兼容，不应作为 `agent-monitor` 的主信号源。

---

### 1.5 信号源四：本地 SQLite 状态库、OS 写锁与 Rollout 文件体系

实测 `~/.codex/` 目录（`$CODEX_HOME`）包含四类高价值只读本地状态源：

1. **主索引库 `~/.codex/state_5.sqlite`**（WAL 模式，[`codex-rs/state/src/runtime/threads.rs`](https://github.com/openai/codex/blob/main/codex-rs/state/src/runtime/threads.rs)）：
   - `threads` 表：主键 `id`（UUIDv7），包含 `rollout_path`、`created_at`/`updated_at`/`recency_at`（含 `*_ms`）、`source`（`"cli"` / `"vscode"` / `"exec"` / JSON 化的 `{"subagent":{"thread_spawn":{...}}}` 或 `{"subagent":{"other":"guardian"}}`）、`thread_source`（`"user"` | `"subagent"` | `"realtime_voice"` | `"guardian_review"`）、`cwd`、`approval_mode`、`sandbox_policy`、`model`、`reasoning_effort`、`tokens_used`、`archived`、`history_mode`（`"legacy"` | `"paginated"`）、`originator`（如 `"codex-tui"` / `"Codex Desktop"`）、`agent_nickname`、`agent_role`、`agent_path`、`attached_thread_parent_id`。
   - **`thread_spawn_edges` 表**（[`0021_thread_spawn_edges.sql`](https://github.com/openai/codex/blob/main/codex-rs/state/migrations/0021_thread_spawn_edges.sql)、[`state/src/model/graph.rs`](https://github.com/openai/codex/blob/main/codex-rs/state/src/model/graph.rs)）：
     ```sql
     CREATE TABLE thread_spawn_edges (
       parent_thread_id TEXT NOT NULL,
       child_thread_id  TEXT NOT NULL PRIMARY KEY,
       status           TEXT NOT NULL -- 'open' | 'closed'
     );
     ```
     支持 `WITH RECURSIVE` 一步还原任意深度的子代理树与活跃边集合。
2. **分页历史投影库 `~/.codex/thread_history_1.sqlite`**（[`thread-store/src/local/thread_history.rs`](https://github.com/openai/codex/blob/main/codex-rs/thread-store/src/local/thread_history.rs)）：
   - `history_mode = 'paginated'` 线程（当前版本默认模式）的回合与条目投影表：
     - `thread_turns (thread_id, turn_id, rollout_ordinal, status, error_json, started_at, completed_at, duration_ms, root_turn_id, ...)`，其中 `status` 直接映射 `TurnStatus`（`"inProgress"` | `"completed"` | `"interrupted"` | `"failed"`）。
     - `thread_items (thread_id, turn_id, item_id, item_type, item_json, started_at_ms, completed_at_ms, ...)`。
     - `thread_history_projection_state (thread_id, next_rollout_byte_offset, next_rollout_ordinal)` 记录投影水位。
   - 另含 `~/.codex/queue_1.sqlite`（`queued_items` 待发队列）与 `~/.codex/logs_2.sqlite`（结构化诊断日志，带 `thread_id` 与 `process_uuid`）。
3. **OS 级线程独占写锁 `~/.codex/thread-writer-locks/<thread_id>.lock`**（[`rollout/src/writer_lock.rs`](https://github.com/openai/codex/blob/main/codex-rs/rollout/src/writer_lock.rs) + [`rollout/src/recorder.rs`](https://github.com/openai/codex/blob/main/codex-rs/rollout/src/recorder.rs#L148-L163)）：
   - 每个已打开/写入的线程由 `RolloutWriterTask` 持有 `Arc<WriterLockGuard>`，对 `<thread_id>.lock` 施加 OS 级独占 `flock`（`File::try_lock()`），直至线程录制器关闭。
   - **关键工程特性**：当进程崩溃或被 `SIGKILL` 强杀时，即使 `.lock` 文件残留磁盘，**操作系统内核会立刻释放 `flock`**；外部只读监视器用非阻塞 `flock`（或 `lsof`）探测即可 100% 精准判活！
4. **Rollout JSONL / Zstd 持久化文件**（`~/.codex/sessions/YYYY/MM/DD/rollout-<YYYY-MM-DDTHH-MM-SS>-<thread_id>[_<rollout_id>].jsonl[.zst]` 与 `~/.codex/archived_sessions/`）：
   - **命名规则**（[`rollout_file_name.rs`](https://github.com/openai/codex/blob/main/codex-rs/rollout/src/rollout_file_name.rs)）：普通会话仅含 `<thread_id>`；执行过 `thread/revert` 的会话会附加 `_<rollout_id>` 区分历史代次。
   - **热写明文 + 冷文件后台 Zstd 压缩**（[`compression.rs`](https://github.com/openai/codex/blob/main/codex-rs/rollout/src/compression.rs)）：活跃写入期始终以明文 `.jsonl` 追加（若恢复被压缩的旧会话，`materialize_rollout_for_append` 会先解压回 `.jsonl`）；空闲冷文件在确认无活跃 `writer_lock` 后由后台任务压缩为 `.jsonl.zst`。因此外部读取器必须**透明兼容 `.jsonl` 与 `.jsonl.zst`**。
   - **持久化过滤白名单（[`rollout/src/policy.rs`](https://github.com/openai/codex/blob/main/codex-rs/rollout/src/policy.rs#L139-L242)）**：
     - **持久化**：`SessionMeta`、`TurnContext`、`Compacted`、`TokenUsageRecord`、`InterAgentCommunication`、`ResponseItem`（`Message`, `AgentMessage`, `Reasoning`, `LocalShellCall`, `FunctionCall`, `FunctionCallOutput`, `CustomToolCall`, `WebSearchCall`, `Compaction` 等），以及 `EventMsg` 中的 `TurnStarted`、`TurnComplete`、`TurnAborted`、`TokenCount`、`ThreadRolledBack`、`ItemCompleted`（在 `paginated` 模式下携带完整 `TurnItem`，含 `CommandExecution`、`McpToolCall`、`CollabAgentToolCall`、`SubAgentActivity`、`ContextCompaction`）。
     - **明确不落盘（瞬态）**：`ExecApprovalRequest`、`ApplyPatchApprovalRequest`、`RequestPermissions`、`RequestUserInput`、`ElicitationRequest`、`Error`、`StreamError`、`Warning`、`ItemStarted`、`ExecCommandBegin`/`OutputDelta`/`End`、`McpToolCallBegin`、`PatchApplyBegin`、`HookStarted`/`HookCompleted`、`AgentMessageContentDelta`、`ReasoningContentDelta`、`Collab*Begin/End`、`ShutdownComplete`。

---

### 1.6 信号源五与六：`codex exec --json`、OpenTelemetry 与 `[tui]` 通知（辅助通道）

- **`codex exec --json`**（[`exec/src/exec_events.rs`](https://github.com/openai/codex/blob/main/codex-rs/exec/src/exec_events.rs)）：仅在非交互命令显式传 `--json` 时向 stdout 输出 8 类 JSONL 事件：`thread.started`、`turn.started`、`turn.completed`（含 `usage`）、`turn.failed`、`item.started`、`item.updated`、`item.completed`、`error`。因为无法由外部被动旁路注入，仅适用于受控调用方。
- **OpenTelemetry (`[otel]`)**（[`otel/src/events/session_telemetry.rs`](https://github.com/openai/codex/blob/main/codex-rs/otel/src/events/session_telemetry.rs)、[`metrics/names.rs`](https://github.com/openai/codex/blob/main/codex-rs/otel/src/metrics/names.rs)）：用户显式配置 OTLP exporter 后可输出结构化事件与指标：`codex.conversation_starts`、`codex.user_prompt`、`codex.api_request`、`codex.websocket_request`、`codex.sse_event`、`codex.tool_decision`、`codex.sandbox_outcome`、`codex.auth_recovery`、`codex.turn_ttft`，以及 `codex.multi_agent.{spawned,spawn.failure,turn.lifecycle,stop_accepted}`、`codex.hooks.run`。可作为限流/SSE 失败与多 Agent 指标的可选增强源。
- **`[tui]` 终端通知**：`config.toml` 支持 `notifications = true`、`notification_method = "auto"|"osc9"|"bel"`，仅发向终端模拟器视觉/响铃，非结构化机器可读信号。

---

## 问题 2：完整运行态覆盖与盲区矩阵

下表将 Codex CLI 的 11 个关键运行态逐一映射到 `app-server` Daemon、原生 Hooks（14 事件）、Rollout / SQLite 磁盘与 OS `flock` 探活四类通道，并标注精确盲区与歧义点：

| 运行态 | 建议映射（初始模型） | 共享 `app-server` Daemon（WS-UDS） | 原生 Hooks（14 事件） | Rollout / SQLite / `flock`（磁盘） | 核心盲区与歧义分析 |
|---|---|---|---|---|---|
| **1. 会话开始** | `idle`（或直接进入首轮 `working`） | **精确**：`thread/started`、`thread/status/changed` | **精确**：根 `SessionStart(source)`；子代理 `SubagentStart(agent_id, agent_type)` | **精确**：`state_5.sqlite` `threads` 插入 + `SessionMeta` 写入 + `<id>.lock` 加锁 | 注意 `SessionStart` 延迟至首个回合开始前消费（[`hook_runtime.rs`](https://github.com/openai/codex/blob/main/codex-rs/core/src/hook_runtime.rs#L148)），空闲启动 TUI 未发首条消息前可能尚未触发 `SessionStart` |
| **2. 推理 / 流式生成** | `working` | **精确**：`turn/started`、`thread/status/changed(active, [])`、`item/started(reasoning\|agentMessage)`、`item/reasoning/*Delta`、`item/agentMessage/delta` | **较精确**：`UserPromptSubmit` + `PreModelRequest` / `PostModelRequest` | **弱/滞后**：`TurnStarted` 落盘、`thread_turns.status='inProgress'`；无流式 delta，推理/文本仅在完成后落盘 | Hooks 侧 `PreModelRequest` 能精确感知每次 LLM 请求开始，优于 Claude Code；但流式文本 token 级进度仅 `app-server` 可见 |
| **3. 命令 / 工具执行** | `working` | **精确**：`item/started` / `item/completed`（`commandExecution`、`fileChange`、`mcpToolCall`、`dynamicToolCall`、`webSearch`、`collabAgentToolCall`）+ `outputDelta` | **部分精确**：`PreToolUse` / `PostToolUse`（覆盖 `Bash`/`write_stdin`/`apply_patch`/MCP/extension/`spawn_agent`） | **滞后**：`ItemStarted`/`ExecCommandBegin` **不落盘**；仅凭已落盘 `ResponseItem::FunctionCall` 与缺失的 `FunctionCallOutput` 间接推断，结束后落盘 `ItemCompleted` | Hooks 侧工具被权限拒绝或中断时不发 `PostToolUse`（且无独立的 `PostToolUseFailure` 事件），需结合 `Stop`/`Interrupt`/`PostModelRequest` 闭合 |
| **4. 沙箱 / 执行 / 补丁 / 网络 / MCP 审批等待** | `wait input` | **0 延迟精确**：`thread/status/changed` → `active { activeFlags: ["waitingOnApproval"] }` + `ServerRequest`（`item/commandExecution/requestApproval`、`item/fileChange/requestApproval`、`item/permissions/requestApproval`、`mcpServer/elicitation/request`），完成后发 `serverRequest/resolved` | **有歧义（重要！）**：`PermissionRequest` 覆盖 `ExecCommand`/`WriteStdin`/`ApplyPatch`/`McpToolCall`/`NetworkAccess`/`RequestPermissions`，但**在人工/Guardian 自动审批之前触发**，且**不覆盖 MCP `ElicitationRequest`** | **完全盲区**：所有 `*ApprovalRequest` / `RequestPermissions` / `ElicitationRequest` 均被 `policy.rs` 过滤不落盘 | **两大关键歧义**：① 若开启 `--approve-for-me`/Guardian 自动审批，Hooks `PermissionRequest` 触发后可能被 Guardian 秒批而未真正阻塞用户；② 非 Daemon 模式下，MCP `ElicitationRequest` 是 Hooks + 磁盘双盲区 |
| **5. 请求用户输入（提问 / 计划澄清）** | `wait input` | **0 延迟精确**：`thread/status/changed` → `active { activeFlags: ["waitingOnUserInput"] }` + `ServerRequest(item/tool/requestUserInput)`（含 `isBlocking: boolean`），完成后发 `serverRequest/resolved` | **完全盲区**：`request_user_input` 不走 `PreToolUse` 也不走 `PermissionRequest` | **完全盲区**：`EventMsg::RequestUserInput` 不落盘 | **非 Daemon 模式的头号盲区**！当 TUI 运行在 `--no-daemon` 或 Desktop 独立 `app-server` 时，Monitor 通过 Hooks 与磁盘均无法获知正在等待 `request_user_input`（仅知仍在 `working`） |
| **6. 限流 / 断流自动重试** | `working`（或 `retrying` 子态） | **精确**：`error` 通知携带 **`willRetry: true`**（源自 `EventMsg::StreamError`），`CodexErrorInfo` 细分 `rateLimitExceeded` / `serverOverloaded` / `responseStreamDisconnected` 等；并有 `account/rateLimits/updated` | **间接**：每次失败采样结束发 `PostModelRequest(status="failed", error=...)`，下一次重试前再发 `PreModelRequest` | **完全盲区**：`EventMsg::StreamError` 与 `EventMsg::Error` 均不落盘 | 离线/磁盘侧无法区分「正在限流退避重试」与「模型长时间慢推理」；OTel `codex.api_request` / `codex.sse_event` 可作补充 |
| **7. 上下文压缩** | `working`（`compacting` 子态） | **精确**：`item/started` & `item/completed`（`type: "contextCompaction"`）+ `thread/compacted` | **精确**：`PreCompact(trigger="manual"\|"auto")` → `PostCompact` | **完成后可见**：`RolloutItem::Compacted` 与 `ItemCompleted(ContextCompaction)` 落盘 | 压缩进行中磁盘无开始标记，需靠 Daemon 或 `PreCompact` Hook |
| **8. 回合结束待命** | `idle` | **精确**：`turn/completed`（`status: "completed"`）+ `thread/status/changed(idle)` | **精确**：根 `Stop` + 旧版 `notify(agent-turn-complete)`；子代理 `SubagentStop` | **精确**：`EventMsg::TurnComplete` 落盘，`thread_turns.status='completed'` | 注意当 `Stop` Hook 返回 `decision: "block"` 时会注入续跑提示并开启下一步；监控器需区分真正 `idle` 与续跑 |
| **9. 用户中断（`Esc` / `Ctrl-C` / `turn/interrupt`）** | `idle`（带中断原因） | **精确**：`turn/completed`（`status: "interrupted"`）+ `thread/status/changed(idle)` | **根精确 / 子盲区**：根线程触发 **`Interrupt`** Hook（先 flush rollout）；**子代理被中断不触发 `Interrupt` 也不触发 `SubagentStop`** | **精确**：`EventMsg::TurnAborted` 落盘，`thread_turns.status='interrupted'` | 相比 Claude Code 标准 Hooks 的重大改进（根线程原生有 `Interrupt`），但**子代理中断在 Hooks 侧仍是盲区**，需靠 Daemon 或 `TurnAborted` 补齐 |
| **10. 回合报错（API / 沙箱 / 策略失败）** | `idle` / `error` | **精确**：`error(willRetry: false)` + `thread/status/changed(systemError)` + `turn/completed(status="failed", error: TurnError)` | **部分覆盖**：`PostModelRequest(status="failed")`；但非采样阶段错误（如工具/策略致命错）无独立 `StopFailure` Hook | **部分覆盖**：`EventMsg::Error` 不落盘，但 `TurnComplete(error=Some(...))` 与 `thread_turns.status='failed', error_json` 落盘 | Codex Hooks **缺少类似 Claude Code 的 `StopFailure` 专属事件**，回合级失败需结合 `PostModelRequest(failed)`、`TurnComplete.error` 或 Daemon `systemError` |
| **11. 正常退出 / 强杀崩溃** | `finished`（`normal` / `crashed`） | **正常精确**：`thread/closed` + `thread/status/changed(notLoaded)`；Daemon 自身崩溃表现为 UDS 连接断开 | **仅正常根退出**：`SessionEnd`（root-only，最长 3s）；**`SIGKILL`/OOM/关闭终端/子代理关闭均不触发** | **内核级精准**：正常退出或 `SIGKILL` 崩溃均会立刻释放 **`thread-writer-locks/<id>.lock` 的 OS `flock`** | 仅凭 Hooks 会漏掉强杀与子代理关闭；必须以 `flock` 释放 + Daemon 断连/进程存活作为 `finished(crashed)` 权威兜底 |

---

## 问题 3：多 Agent 拓扑、关联标识与生命周期观测

### 3.1 多 Agent 架构演进（V1 vs V2）与角色形态

通过 `codex features list` 与源码核验，Codex CLI 当前并存两代多 Agent 运行时与两类子代理源：

1. **V1（`multi_agent`，已标记 `deprecated: true`）vs V2（`multi_agent_v2`，`stable: false`，由模型/配置启用）**：
   - **V1 工具集**（`CollabAgentTool`）：`spawn_agent`、`send_input`、`resume_agent`、`wait`、`close_agent`。以 UUID `thread_id` 或昵称寻址，无层级路径寻址。
   - **V2 工具集**（[`core/src/tools/handlers/multi_agents_v2.rs`](https://github.com/openai/codex/blob/main/codex-rs/core/src/tools/handlers/multi_agents_v2.rs)）：`spawn_agent`、`send_message`、`followup_task`、`wait_agent`（`wait`）、`interrupt_agent` / `stop_agent`、`close_agent`、`list_agents`。引入基于树路径的寻址（`AgentPath`，如 `/root/explore_repo`、`/root/impl/subtask`）、异步邮箱投递（`InterAgentCommunication`）、以及 **V2 Residency 驱逐机制**（[`core/src/agent/control/spawn.rs`](https://github.com/openai/codex/blob/main/codex-rs/core/src/agent/control/spawn.rs#L700-L716)：超出常驻槽位上限时可驱逐空闲子代理并保留 `EvictedEnvironments`，后续收到消息再按需热重载）。
   - **实验性同级协作组件**：仓库中存在 `agent_message_board`（`under development: false`）与 `wake_on_agent_messages`（`under development: false`），尚未默认开启；当前稳定形态为**以根线程为顶点的多层父子派生树**（实测本地 `state_5.sqlite` 中已有 `depth: 1` 与 `depth: 2` 的真实嵌套记录）。
2. **用户任务子代理 vs 系统内部子代理**（`SubAgentSource.ts`）：
   ```ts
   export type SubAgentSource =
     | "review"
     | "compact"
     | "memory_consolidation"
     | { other: string } // 如实测常见的 {"other": "guardian"}（自动审批审查子代理）
     | {
         thread_spawn: {
           parent_thread_id: ThreadId;
           depth: number;
           agent_path: string | null;       // 如 "/root/<task>" 或 "/root/<task>/<subtask>"
           agent_nickname: string | null;   // 随机分配的唯一昵称（如科学家名，冲突时带 "the 2nd"）
           agent_role: string | null;       // 角色配置名（如 "worker"/"explorer"，未指定时 Hooks 默认 "default"）
         };
       };
   ```
   - **重要过滤规则**：仅 `SubAgentSource::ThreadSpawn`（以及托管 worker）属于用户可观测的多 Agent 业务节点并触发 `SubagentStart` / `SubagentStop`；`review`、`compact`、`memory_consolidation`、`other("guardian")` 属于内部实现细节，Monitor 在构建用户可见多 Agent 拓扑时**应默认过滤或折叠为内部辅助节点**，避免 Guardian 审批子线程污染 Agent 列表！

---

### 3.2 关键标识体系与父子/层级关联映射

| 标识字段 | 类型 / 示例 | 出现位置 | 语义与关联作用 |
|---|---|---|---|
| **`thread_id`** | UUIDv7（如 `019...`） | `Thread.id`、`state_5.sqlite` `threads.id`、Rollout `SessionMeta.id`、`thread-writer-locks/<id>.lock`、Hooks 子代理 `agent_id` | **单个 Agent 实例的全局唯一主键**（根 Agent 与每个子代理各自拥有独立 `thread_id`） |
| **`session_id`** | UUIDv7（等于根 `thread_id`） | `Thread.sessionId`、Rollout `SessionMeta.session_id`、全部 Hooks `session_id` | **整棵多 Agent 树的会话根标识**（[`core/src/agent/control.rs`](https://github.com/openai/codex/blob/main/codex-rs/core/src/agent/control.rs#L118) 明确注明：`session_id is equal to the root thread's ID`） |
| **`parent_thread_id`** | UUIDv7 | `Thread.parentThreadId`、`SubAgentSource.thread_spawn.parent_thread_id`、`state_5.sqlite` `thread_spawn_edges.parent_thread_id`、`CollabAgentToolCall.senderThreadId` | **直接父 Agent ID**（表达精确父子边；注意 **Hooks JSON 不含此字段**，多级嵌套需查 `state_5.sqlite` 或解析 `agent_path`） |
| **`depth`** | 非负整数（根 `0`，子 `1`，孙 `2`...） | `SubAgentSource.thread_spawn.depth`、`state_5.sqlite` `threads.source` JSON | 派生层级深度，[`agent/registry.rs`](https://github.com/openai/codex/blob/main/codex-rs/core/src/agent/registry.rs#L94-L105) 负责递增与 `max_depth` 校验 |
| **`agent_path`** | 路径串（如 `/root/<task>/<subtask>`） | `SubAgentSource.thread_spawn.agent_path`、`state_5.sqlite` `threads.agent_path`、`SubAgentActivity.agentPath` | V2 树状逻辑地址，天然编码从 `/root` 到当前节点的完整祖先路径 |
| **`agent_nickname` / `agent_role`** | 展示昵称 / 角色名 | `Thread.agentNickname` / `agentRole`、`threads` 表、Hooks `agent_type` | UI 展示与角色分类（Hooks 中未设置 `agent_role` 时回退为 `"default"`） |
| **`root_turn_id`** | UUIDv7 | `Turn.rootTurnId`、`thread_history_1.sqlite` `thread_turns.root_turn_id` | 串联由同一个根回合触发的跨 Agent 因果链 |
| **`forked_from_id`** | UUIDv7 | `Thread.forkedFromId`、Rollout `SessionMeta.forked_from_id` | 会话分叉来源（与子代理派生正交；注意 `spawn_agent` 的 `fork_turns` 也会继承历史） |

---

### 3.3 子代理生命周期与「等待输入 / 报错 / 中断」的外部观测表现

1. **父视角工具状态 `CollabAgentStatus` 的局限性**：
   - 在父线程的 `item/started` / `item/completed`（`type: "collabAgentToolCall"`，字段 `senderThreadId`、`receiverThreadIds`、`agentsStates`）中，每个目标子代理仅暴露 7 种状态（`CollabAgentStatus.ts`、[`core/src/agent/status.rs`](https://github.com/openai/codex/blob/main/codex-rs/core/src/agent/status.rs)）：
     `pendingInit` | `running` | `interrupted` | `completed` | `errored` | `shutdown` | `notFound`。
   - **关键发现**：`CollabAgentStatus` **不包含 `waitingOnApproval` 或 `waitingOnUserInput`**！当子代理卡在权限审批时，父线程的 `agentsStates[child_id].status` 依然显示为 `"running"`。
2. **子代理进入「等待用户输入 / 审批」时的真实信号表现**：
   - **显式提问（`request_user_input`）被架构禁用**：[`core/src/tools/handlers/request_user_input.rs`](https://github.com/openai/codex/blob/main/codex-rs/core/src/tools/handlers/request_user_input.rs#L61-L65) 硬编码校验 `if turn.root_capabilities_restricted { return Err("request_user_input can only be used by the root thread"); }`，因此子代理不会进入 `waitingOnUserInput`。
   - **沙箱/命令/补丁/MCP/网络审批仍可阻塞子代理**：子代理继承父级 `approval_policy` 与 `approvals_reviewer`（[`core/src/agent/control/spawn.rs`](https://github.com/openai/codex/blob/main/codex-rs/core/src/agent/control/spawn.rs#L374-L400)），当子代理在非 `never` 策略下需要人工审批时：
     - **共享 Daemon 通道（最精确）**：由于 `app-server/src/lib.rs` 对每个新建子代理线程自动挂载监听器，子代理线程自身会直接广播 **`thread/status/changed { threadId: "<child_id>", status: { type: "active", activeFlags: ["waitingOnApproval"] } }`**，并下发携带 `threadId: "<child_id>"` 的审批 `ServerRequest`！
     - **Hooks 通道**：子代理触发 `PermissionRequest`、`PreToolUse`、`PostToolUse`、`PreCompact`、`PostCompact`、`UserPromptSubmit` 时，stdin JSON 会同时携带 **`session_id: "<root_id>"` + `agent_id: "<child_id>"` + `agent_type: "<role>"`**（[`hook_runtime.rs`](https://github.com/openai/codex/blob/main/codex-rs/core/src/hook_runtime.rs#L1215-L1230)），可据此将事件精确路由至子代理状态机；但需注意若配置了 Guardian 自动审批，`PermissionRequest` 同样存在提前触发歧义。
3. **子代理关闭 / 驱逐 / 报错信号**：
   - 正常回合完成：Daemon 发子线程 `turn/completed` + `thread/status/changed(idle)`；Hooks 发 `SubagentStop`；父线程若在 `wait` 则收到 `CollabAgentStatus::Completed` 及 `SubAgentActivity(kind="completed")`。
   - 显式 `close_agent` / 线程销毁：Daemon 发子线程 `thread/closed` + `thread/status/changed(notLoaded)`；`state_5.sqlite` 中 `thread_spawn_edges.status` 由 `'open'` 更新为 `'closed'`；`<child_id>.lock` 的 OS `flock` 释放。
   - 子代理被 `interrupt_agent` 中断：Daemon 发子线程 `turn/completed(status="interrupted")` + `thread/status/changed(idle)`；`thread_turns.status='interrupted'`；**Hooks 无事件（`Interrupt` 为 root-only，且不发 `SubagentStop`）**。
   - V2 Residency 驱逐空闲子代理：子代理从内存卸载（Daemon `notLoaded`、`<child_id>.lock` 释放），但 `thread_spawn_edges.status` 仍可保持 `'open'` 以便后续消息唤醒重载——因此判断「逻辑存活且可复用」需看 `thread_spawn_edges.status = 'open'`，判断「当前物理运行中」需看 Daemon `active` 或 `<child_id>.lock` 持锁 + 最新回合 `inProgress`。

---

## 问题 4：中途接入（Mid-stream Attach）可行性与 Liveness / Stale 兜底

### 4.1 双路径冷启动快照重建算法

当 `agent-monitor` 在 Codex CLI 已运行中途启动时，应按**「Daemon 优先、磁盘与内核锁兜底」**的双路径流水线重建全局状态：

#### 路径 A：共享 `app-server` Daemon 在线（默认交互式 TUI 主路径）

1. **探测并连接控制套接字**：检查 `~/.codex/app-server-control/app-server-control.sock` 是否存在且可连（通过 UDS WebSocket 握手 `initialize`，声明 `capabilities: { experimentalApi: false, requiredHumanApproval: false, optOutNotificationMethods: ["item/agentMessage/delta", "item/commandExecution/outputDelta", "item/reasoning/textDelta", "item/reasoning/summaryTextDelta", "item/fileChange/outputDelta", "item/plan/delta"] }`，随后发送 `initialized`）。
2. **拉取内存活跃线程集**：调用 `thread/loaded/list` 获取所有当前驻留内存的 `thread_id`（包含所有正在运行或待命的根线程与子代理线程）。
3. **补全元数据、状态与父子拓扑**：
   - 对已加载线程调用 `thread/read { threadId, includeTurns: false }`（或结合 `thread/list { includedThreadIds, useStateDbOnly: true }`）拿到每个线程的权威 `status: ThreadStatus`、`sessionId`、`parentThreadId`、`source`（含 `depth`、`agent_path`、`agent_nickname`、`agent_role`）、`cwd`、`model`、`originator`。
   - 同时只读查一次 `~/.codex/state_5.sqlite` 的 `thread_spawn_edges WHERE status = 'open'`，补齐已被 V2 residency 暂时卸载但逻辑上仍打开的关联子代理。
4. **切入被动事件流**：持续消费全服广播的 `thread/status/changed`、`thread/started`、`thread/closed` 等通知；对进入 `idle` 且非本 Monitor 关注的子线程及时清理订阅，防止阻碍 Daemon 卸载空闲子代理。

#### 路径 B：离线磁盘 + 内核锁重建（适用于 `--no-daemon`、`codex exec`、Desktop 独立进程或 Daemon 不可达）

1. **内核级活跃集合探测（核心）**：遍历 `~/.codex/thread-writer-locks/*.lock`（跳过 `.coordination.lock`），以只读/读写打开并对每个 `<thread_id>.lock` 执行非阻塞 `flock(LOCK_EX | LOCK_NB)` 探测（注意：探测前须先判断是否仅探测而不破坏锁语义——在 macOS/Linux 上可用 `fcntl(F_GETLK)` 或非阻塞 `LOCK_SH`/`LOCK_EX` 立即释放，或调用 `lsof` 查询持锁 PID，避免干扰 Codex 的 `WriterLockCoordinator::acquire`；**推荐优先使用 `lsof` / 平台锁查询接口获取持锁 PID 与进程命令行**，既零竞态又能直接关联到具体 `codex` 进程 PID！）。凡被活进程持锁的 `thread_id` 即构成当前物理活跃线程集合。
2. **只读查询 `state_5.sqlite` 重建拓扑**：以 `mode=ro` 打开 `~/.codex/state_5.sqlite`，查询所有活跃 `thread_id` 及其在 `thread_spawn_edges` 中的父子连通分量（排除 `source` 为 `review`/`compact`/`memory_consolidation`/`other("guardian")` 的内部线程），还原完整 `session_id -> parent_thread_id -> child_thread_id` 树与 `agent_path` / `agent_nickname` / `agent_role` / `cwd`。
3. **读取回合运行态**：
   - 对 `history_mode = 'paginated'` 线程，优先只读查询 `~/.codex/thread_history_1.sqlite` 中该 `thread_id` 最新一行 `thread_turns`（按 `rollout_ordinal DESC LIMIT 1`）：
     - `status = 'inProgress'` → 推断为 `working`；
     - `status = 'completed' | 'interrupted'` → 推断为 `idle`（若仍持有 `flock`）或 `finished`（若锁已释放）；
     - `status = 'failed'` → 推断为 `idle / error`（读取 `error_json`）。
   - 同时检查 `thread_history_projection_state.next_rollout_byte_offset` 是否落后于磁盘活跃 `.jsonl` 文件大小；若落后（投影延迟），则从该字节偏移起增量扫描明文 `.jsonl` 尾部（若文件已压缩为 `.jsonl.zst` 则说明已是冷线程，无活跃写入），追踪最新 `TurnStarted` / `TurnComplete` / `TurnAborted` / `ResponseItem::FunctionCall`（无配对 `FunctionCallOutput` 时可标注正在执行具体工具名）。
4. **融合后续 Hooks 实时流**：重建完快照后，继续接收来自 14 事件 Hooks（`async: true` 转发至本机端点）的增量状态变迁。

---

### 4.2 中途接入重建能力边界矩阵

| 重建维度 | 路径 A（共享 Daemon 在线） | 路径 B（纯磁盘 + 进程 / `flock`） | 说明 |
|---|---|---|---|
| **活跃根会话集合 & `cwd`/`model`** | **100% 精确**（`thread/loaded/list` + `thread/read`） | **高精确**（`thread-writer-locks/*.lock` + `state_5.sqlite`） | `--ephemeral` 模式的 `codex exec` 无磁盘文件与锁，仅能从 `ps` 进程表感知存在、无法识别 `thread_id` |
| **多 Agent 父子树与嵌套深度** | **100% 精确**（`sessionId`、`parentThreadId`、`source.subagent.thread_spawn`） | **100% 精确**（`state_5.sqlite` `threads` + `thread_spawn_edges`） | 磁盘 SQLite 持久化了完整边表，甚至优于 Claude Code 需扫 `meta.json` |
| **`working` vs `idle` 判定** | **100% 精确**（`ThreadStatus`） | **高精确**（最新 `TurnStarted` 未闭合 / `thread_turns.status='inProgress'`） | 极短窗口内受 rollout 异步写队列缓冲影响（数十毫秒级） |
| **正在等待审批（`waitingOnApproval`）** | **100% 精确**（`activeFlags: ["waitingOnApproval"]`） | **不可重建（盲区）** | `policy.rs` 不落盘审批请求；只能显示 `working` + 静默时长告警 |
| **正在等待用户输入（`waitingOnUserInput`）** | **100% 精确**（`activeFlags: ["waitingOnUserInput"]`） | **不可重建（盲区）** | `policy.rs` 不落盘 `RequestUserInput`；只能显示 `working` + 静默时长告警 |
| **正在限流/断流重试** | **次精确**（仅接入后新发 `error(willRetry: true)` 可见；历史重试不留存状态位） | **不可重建（盲区）** | `StreamError` 不落盘也不设 `ThreadActiveFlag` |
| **进行中的工具名称** | **精确**（`thread/read` 或 `thread/items/list` 含在途项） | **部分可推断**（若 `ResponseItem::FunctionCall` 已落盘且尚无 `FunctionCallOutput`） | `ItemStarted`/`ExecCommandBegin` 本身不落盘 |

---

### 4.3 非托管场景的 Liveness 与 Stale Detection 方案

针对进程强杀（`SIGKILL`）、终端直接关闭、OOM、Daemon 崩溃或 Hook 丢失导致的僵尸状态，推荐四层组合探活：

1. **第一层（内核级主判据）：`thread-writer-locks/<thread_id>.lock` 持锁检测**
   - 周期性（如每 2–5s）或事件静默超时后，检测活跃线程对应的 `.lock` 文件是否仍有活进程持锁（macOS/Linux 通过 `lsof` / 持锁 PID + 启动时间指纹，绝不破坏锁排他性）。
   - 若锁已释放且对应线程未在共享 Daemon 的 `thread/loaded/list` 中，直接判定为**已退出**（若未收到 `SessionEnd`/`thread/closed` 且最后回合仍为 `inProgress`，则标记 `finished(crashed)`）。
2. **第二层（Daemon 心跳与断连检测）**：
   - 与 `~/.codex/app-server-control/app-server-control.sock` 维持 WebSocket ping/pong 或监听 EOF；套接字异常断连且 `~/.codex/app-server-daemon/daemon.pid` 对应进程消失时，立即将归属该 Daemon 的全部在途线程标为 `disconnected / stale` 并触发重连或回退路径 B 核验。
3. **第三层（Hooks 静默与锁/文件交叉校正）**：
   - 针对 Hooks 缺失 `SessionEnd`（强杀）与子代理 `Interrupt` 的盲区：当某线程长期停留在 `working` 或 `wait input`（如超过可配置阈值，默认 30–60s 无新 Hook 事件且无 rollout 文件大小/mtime 变化）时，触发一次**按需校验**——优先调 Daemon `thread/read(includeTurns: false)`，否则核对 `flock` 持锁状态与 `thread_history_1.sqlite` / `.jsonl` 最新记录，自动修正漏掉的 `TurnAborted` 或进程退出。
4. **第四层（`--ephemeral` 与僵尸进程兜底）**：
   - 结合 `ps` 匹配 `codex` / `codex app-server` / `codex exec` 进程 PID + `lstart` 进程启动指纹；注意区分 Codex Desktop 的常驻 `codex app-server --stdio`（与 `ChatGPT.app` 同生命周期）及后台 `codex exec-server` 进程，避免将常驻辅助进程误判为活跃用户会话。

---

## 对 `agent-monitor` 协议规范（Map #1）的设计启示

1. **Codex 原生 `ThreadStatus` 与项目初始四态模型高度同构，并揭示了关键细化维度**：
   - Codex `app-server` 的 `{ notLoaded, idle, systemError, active([waitingOnApproval, waitingOnUserInput]) }` 直接印证了 `idle / working / wait_input / finished` 的核心抽象，同时提示协议应在 `wait_input` 下区分**原因子类型**（`approval` vs `user_input` vs `elicitation`），在 `finished`/`idle` 下保留 `outcome/reason`（`completed` / `interrupted` / `failed` / `crashed`），并在观测质量层允许标记**观测置信度/能力降级**（例如 Codex 离线磁盘模式下无法区分 `working` 与 `wait_input`）。
2. **多 Agent 协议字段可直接对齐 Codex 的清晰树模型**：
   - 统一模型若包含 `session_id`（树根 ID）、`agent_id`（节点唯一 ID，对应 Codex `thread_id`）、`parent_agent_id`（对应 `parent_thread_id`）、`depth`、`agent_path`、`role`、`display_name`（对应 `agent_nickname`）以及 `is_internal`（用于过滤/折叠 `guardian`/`compact`/`review` 等内部子代理），即可无损承接 Codex V1/V2 多 Agent，并与 Claude Code 的扁平 `agent_id` 模型兼容。
3. **顶层聚合状态必须显式纳入「子代理阻塞等待审批」**：
   - 在 Codex 中，子代理虽不能调用 `request_user_input`，但**完全可能独立进入 `waitingOnApproval`**，此时父线程在 `CollabAgentStatus` 上仍表现为 `running`（等待子代理返回）。因此顶层会话聚合规则必须取整棵非内部子代理树的优先级最大值：`wait_input`（任意活跃节点等待审批/输入）> `working` > `idle` > `finished`。
4. **非托管适配器必须支持「多通道热插拔与降级」**：
   - Codex 适配器推荐采用 **「共享 Daemon WS-UDS（交互 TUI 主路径，零盲区）+ 原生 14 事件 `async` Hooks（覆盖 `--no-daemon`/`exec`/Desktop）+ `state_5.sqlite`/`thread_history_1.sqlite`/`thread-writer-locks`（冷启动快照与内核级探活）」** 三层融合，这与 Claude Code 的双通道架构高度对称，应在 `agent-monitor` 逻辑协议中天然支持**快照事件（Snapshot）与增量事件（Delta）统一幂等合并**，以及基于单调时钟/水位线的乱序消解。
