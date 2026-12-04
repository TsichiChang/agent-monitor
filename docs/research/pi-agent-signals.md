# pi coding agent（`pi`）可观测信号与多 Agent 生命周期调研报告

- **关联工单**：`TsichiChang/agent-monitor#5`（[调研 pi coding agent（pi）的可观测信号与多 Agent 生命周期](https://github.com/TsichiChang/agent-monitor/issues/5)）
- **调研日期**：2026-12-04
- **主要一手来源**：
  - 本机已安装 `pi` 发行版：`@earendil-works/pi-coding-agent@1.7.0`（`~/.local/bin/pi` → `~/.pi/agent/install/releases/1.7.0/node_modules/@earendil-works/pi-coding-agent`）及其随包分发的 `docs/`、`dist/**/*.d.ts`、`dist/**/*.js`、`examples/extensions/` 与 `CHANGELOG.md`
  - 上游仓库与官方文档：[earendil-works/pi](https://github.com/earendil-works/pi)（原 `badlogic/pi-mono`，Mario Zechner 主导）、[pi.dev](https://pi.dev)
  - 社区多 Agent 扩展代表仓库：`pi-subagents`、`pi-teams`、`pi-messenger`、`pi-parallel-agents`

> **包名与版本基线说明**：原 `@mariozechner/pi-coding-agent`（`badlogic/pi-mono`）已于 `0.73.1+` 迁至 Earendil Works 组织下的 `@earendil-works/pi-coding-agent`（`earendil-works/pi`，仍由 Mario Zechner 主导）。`pi` 运行时内置模块别名兼容层，旧的 `@mariozechner/*` 与 `@sinclair/typebox` 导入会自动映射至内置 `@earendil-works/*` 与 `typebox`（依据：`docs/extensions.md:166`）。本报告以实测 `1.7.0` 为准，并在关键特性处标注引入版本号以便 Adapter 向后兼容降级。

---

## 执行摘要

1. **交互式 TUI 最优无侵入路径**：`pi` 没有常驻后台守护进程（Daemon），也不维护活跃会话 PID 注册表或 session 文件锁；但其 **全局自动发现 Extension 机制（`~/.pi/agent/extensions/`）** 在 TUI / RPC / JSON / Print 及默认 SDK 会话中都会自动加载，且暴露了近乎全量的生命周期事件（含 `0.80.4` 引入的 `agent_settled`、`0.84.4` 引入的 `ui_prompt_start/end`、`1.1.0` 引入的 `agent_settled.aborted` 与 `tool_execution_end.durationMs`）。因此，**“常驻全局只读观察者 Extension 主通道 + 进程内快照/本地 UDS 重连回放 + OS PID/`crashes.json` 探活”**是唯一高可靠、低延迟、无侵入的观测架构；Session JSONL 仅作为历史/冷启动辅助线索，OSC 7501 仅可作为支持该协议的终端（如 Rex/iTerm2）辅助通道。
2. **核心覆盖与关键盲区**：
   - **已精确覆盖**：会话启停/切换/Fork/重载、`before_agent_start`/`agent_start`/`turn_start`/`turn_end`/`agent_end`/`agent_settled`（含 `aborted`）、流式文本/思考/工具调用增量、工具调用与嵌套工具（`parentToolCallId`）、扩展阻塞式 UI 弹窗（`ui_prompt_start/end` 覆盖 `select`/`confirm`/`input`/`editor`/`custom`）、压缩全生命周期（`session_before_compact`/`session_compact`/`session_compact_failed`）与树导航（`session_tree`）。
   - **明确盲区**：
     - **重试详情**：`auto_retry_start/end` 与 `summarization_retry_*` 及 `agent_end.willRetry`、`queue_update` 仅通过 `AgentSession.subscribe()` / JSON / RPC 发出，**未暴露给 Extension API**（Extension 只能通过 `agent_end` 后未触发 `agent_settled`、随后再次出现 `agent_start` 推断处于重试/续跑中）。
     - **内置非扩展 UI 阻塞**：启动前的 `project_trust` 信任确认弹窗、内置 `/login` 登录流以及 `/model`/`/resume`/`/tree` 选择器不走 `ExtensionRunner.uiContext`，**不触发 `ui_prompt_start/end`**（其中 `/login` 与启动前弹窗在 `1.1.0`/`1.6.1` 中通过 OSC 7501 `blocked` 上报）。
     - **`!` / `!!` 交互式 Shell**：仅有前置 `user_bash` 事件，无 `user_bash_end` 结束钩子。
     - **静默强杀**：`SIGTERM`/`SIGHUP` 会触发 `session_shutdown`，但 `SIGKILL`/OOM/进程崩溃不会触发任何回调。
3. **多 Agent 拓扑本质**：`pi` 坚持极简“anti-framework”定位，**原生不内置多 Agent 编排器或子代理注册表**。原生仅提供 `SessionHeader.parentSession`（文件级 Fork/Clone 血缘）与 `parentToolCallId`（工具内嵌套调用，非独立 Agent）。社区多 Agent 分为四类形态：官方示例 `subagent`（`pi --mode json -p --no-session` 子进程）、RPC 子进程编排器、进程内多 `AgentSession` SDK 扩展（同 PID 多 `sessionId`）、以及多终端窗格 Peer 团队（如 `pi-teams`/`pi-messenger`）。因此 Adapter 必须以 **`(pid, sessionId)`** 作为 Agent 实例唯一主键，综合 `ppid`、`parentSession`、工具调用窗口及扩展元数据重建父子/同级拓扑。
4. **中途接入可行性**：
   - 若全局观察者 Extension 在 `pi` 启动时已加载，Monitor 中途启动或重启可**近乎零盲区还原实时运行态**（由 Extension 内存镜像直接上报快照）；
   - 若 `pi` 在未安装 Extension 或带 `--no-extensions` 的情况下已运行，仅靠 Session JSONL **无法可靠还原实时状态**——原因在于新会话在首条用户/助手消息落盘前无文件、消息仅在 `message_end` 同步 `appendFileSync` 写入（每次写完即关闭 fd，连 `lsof` 也无法关联 PID 与文件）、`--no-session`（含官方示例 `subagent`）完全不写盘、且所有瞬态（流式生成、工具执行中、UI 等待、重试退避、纯内存 `branch()` 指针移动）均不落盘。

---

## 1. 可用信号源清单、可靠性对比与最佳无侵入路径

### 1.1 关键可观测特性的版本演进

在设计 `pi` Adapter 时需注意版本分界（依据：`CHANGELOG.md`）：

| 版本 | 发布日期 | 可观测性里程碑 | 对 Adapter 的影响 |
|---|---|---|---|
| `0.18.2` | 2025-12-11 | 引入自动重试（`auto_retry_start/end`） | 仅发往 `AgentSessionEvent`（SDK/JSON/RPC），未入 Extension API |
| `0.73.1+` | 2026-05-07 | 包名自 `@mariozechner/*` 迁移至 `@earendil-works/*` | 兼容层自动映射旧包名，观察者扩展一份代码可跨版本加载 |
| `0.80.4` | 2026-07-09 | 引入 `agent_settled`（Extension + Session + RPC/JSON） | 终结将 `agent_end` 误判为最终空闲的历史痛点 |
| `0.84.3` | 2026-08-24 | 引入 `session_compact_failed` Extension 事件 | Extension 可观测压缩失败与中止，不再只看到成功 |
| `0.84.4` | 2026-08-28 | 引入 `ui_prompt_start` / `ui_prompt_end` Extension 事件 | Extension 首次能跨扩展精确感知 `ctx.ui` 阻塞式等待用户输入 |
| `0.99.0` | 2026-09-29 | 内置 `codemode`/`tool_search`/`mcp` 及 `parentToolCallId` | 工具内嵌套调用具备确定性 `<parentId>/<n>` 关联标识 |
| `1.1.0` | 2026-10-07 | 引入 OSC 7501 Program Status、`agent_settled.aborted`、`tool_execution_end.durationMs` | 可区分正常完成与用户中断，终端可直接接收 5 态上报 |
| `1.5.1` / `1.6.1` | 2026-11-09 / 25 | `ctx.ui.custom({ blocked })`、`blockedKind`、启动前弹窗 OSC 7501 上报 | 进一步细分 `permission`/`question`/`auth` 阻塞语义 |
| `1.7.0` | 2026-11-27 | 引入 OSC 7577 Program Resume 协议 | 终端获知可复现会话的完整 `pi --session <id>` 恢复命令 |

### 1.2 一手信号源全量清单

#### 信号源 A：Extension 生命周期 Hook / Event API（`ExtensionAPI.on`）

- **来源**：`dist/core/extensions/types.d.ts:1109, 1236-1277`、`docs/extensions.md:311-408`、`dist/core/extensions/loader.js:687-708`
- **自动发现与加载范围**：
  - 全局扩展：`~/.pi/agent/extensions/*.ts|*.js`、`~/.pi/agent/extensions/*/index.ts|index.js`、`~/.pi/agent/extensions/*/package.json`（`pi.extensions` 字段）
  - 项目级扩展：`<cwd>/.pi/extensions/...`（**仅在项目被信任后才加载**）
  - 配置文件：`~/.pi/agent/settings.json` 中的 `extensions` / `packages` 字段；命令行 `-e <path>`
  - 运行机制：通过 `jiti` 直接加载 TypeScript，无需预编译；**在 `tui`、`rpc`、`json`、`print` 四种 CLI 模式及默认 `createAgentSession()` SDK 中均自动加载**，除非显式传入 `--no-extensions`（`-ne`）或自定义不加载扩展的 `ResourceLoader`。
- **完整事件清单（共 36 个事件）**：
  - **启动与资源**：`project_trust`（仅全局与 `-e` 扩展可收到，在项目受信任前触发）、`resources_discover`、`mcp_servers_change`
  - **会话生命周期**：`session_start`（`reason: "startup" | "reload" | "new" | "resume" | "fork"`，含 `previousSessionFile`）、`session_shutdown`（`reason: "quit" | "reload" | "new" | "resume" | "fork"`，含 `targetSessionFile`）、`session_info_changed`、`session_before_switch`、`session_before_fork`、`session_before_compact`、`session_compact`、`session_compact_failed`、`session_before_tree`、`session_tree`
  - **Agent 运行与 Turn 循环**：`before_agent_start`（`messageType: "user" | "custom"`）、`agent_start`、`turn_start`（`turnIndex`, `timestamp`）、`turn_end`（`turnIndex`, `message`, `toolResults`, `messageEntryId`, `toolResultEntryIds`, `outcome`）、`agent_end`（`messages`）、`agent_before_settle`（`outcome`）、`agent_settled`（`aborted: boolean`）
  - **消息流**：`message_start`、`message_update`（含 `assistantMessageEvent`）、`message_end`
  - **工具调用与执行**：`tool_execution_start`、`tool_call`（可拦截/修改入参）、`tool_execution_update`、`tool_result`（可修改结果）、`tool_execution_end`（含 `isError`、`durationMs`；上述全部 5 个事件均在嵌套调用时携带 `parentToolCallId`）
  - **UI 交互等待**：`ui_prompt_start` / `ui_prompt_end`（`reason: "ui_prompt"`、`kind: "select" | "confirm" | "input" | "editor" | "custom"`、`title?`）
  - **Provider / 上下文底层**：`context`、`context_with_system`、`before_provider_headers`、`before_provider_request`、`after_provider_response`（HTTP `status`/`headers`，含错误与重试请求）、`provider_stream_event`、`cache_warming_decision`
  - **模型与用户输入**：`model_select`、`thinking_level_select`、`input`（`source: "interactive" | "rpc" | "extension"`，`streamingBehavior?: "steer" | "followUp"`）、`user_bash`
- **随事件附带的只读上下文查询（`ExtensionContext`）**（`types.d.ts:238-278`）：
  - `ctx.mode`（`"tui" | "rpc" | "json" | "print"`）、`ctx.hasUI`、`ctx.cwd`、`ctx.model`、`ctx.thinkingLevel`
  - `ctx.isIdle()`、`ctx.hasPendingMessages()`、`ctx.signal`（streaming 时存在）、`ctx.getContextUsage()`
  - `ctx.sessionManager`（`ReadonlySessionManager`：`getSessionId()`、`getSessionFile()`、`getHeader()`、`getLeafId()`、`getSessionName()`、`getEntries()`、`getTree()` 等）
  - `pi.events`（`EventBus`：同一 `AgentSession` 内跨扩展通信总线，`dist/core/event-bus.d.ts`）

#### 信号源 B：Session JSONL 树状持久化文件

- **来源**：`docs/session-format.md`、`dist/core/session-manager.d.ts`、`dist/core/session-manager.js:646-860`
- **文件路径规则**：
  ```text
  ~/.pi/agent/sessions/--<encoded-cwd>--/<timestamp>_<session-id>.jsonl
  ```
  - 可被 `--session-dir`、`PI_CODING_AGENT_SESSION_DIR`、`settings.json` 的 `sessionDir` 覆盖；配置根目录可被 `--agent-dir` 或 `PI_CODING_AGENT_DIR` 覆盖。
  - `<encoded-cwd>` 去除前导路径分隔符，并将 `/`、`\`、`:` 替换为 `-`。
  - 历史格式 version 1/2 会在加载时自动迁移并重写为 **version 3**。
- **首行 `SessionHeader` 与 11 种 `SessionEntry` 类型**（`session-manager.d.ts:5-130`）：
  1. `session`（`SessionHeader`，仅首行，无 `id`/`parentId`）：`{ type: "session", version: 3, id, timestamp, cwd, parentSession? }`
  2. `message`（`SessionMessageEntry`）：`role` 为 `system`（增量补丁 `sections`/`toolsAdded`/`toolsRemoved`）、`user`、`assistant`（含 `provider`/`model`/`thinkingLevel`/`usage`/`stopReason`/`errorMessage`）、`toolResult`（含 `toolCallId`/`toolName`/`isError`/`nestedCalls?`）或 `bashExecution`
  3. `model_change`：切换模型记录（含虚拟模型）
  4. `thinking_level_change`：思考深度变更
  5. `usage`：非对话模型用量（如 `kind: "cache_warm"`）
  6. `compaction`：上下文压缩摘要、`firstKeptEntryId`、`tokensBefore`、`systemMessage`、`fromHook`
  7. `context_edit`：仅追加的上下文编辑/省略记录（自动重试与溢出恢复通过 `replacement: null` 持久化隐藏失败尝试，`agent-session.js:906-933`）
  8. `branch_summary`：`/tree` 切换分支时生成的弃用分支摘要（`fromId`、`parentId`）
  9. `custom`：扩展状态持久化（`customType`、`data`，不进入 LLM 上下文）
  10. `custom_message`：扩展注入的上下文消息（`customType`、`content`、`display`、`details`）
  11. `label`：用户书签标记（`targetId`、`label`）
  12. `session_info`：会话显示名称（`/name`、`--name`、`pi.setSessionName()`）
- **持久化写入语义（极关键限制）**：
  - **延迟建档**（`session-manager.js:805-824`）：新会话仅在内存中存在，直到包含第一条 `user` 或 `assistant` 消息（`_hasConversation() === true`）才用 `openSync(file, "wx")` 创建并一次性刷入已缓存的 header/setup 条目。
  - **事件时机**（`agent-session.js:818-831`）：普通消息**仅在 `message_end` 完成后**通过同步 `appendFileSync(this.sessionFile, ...)` 追加一行（每次写入后立即关闭文件句柄）。
  - **禁用持久化**：传入 `--no-session` 或 `SessionManager.inMemory()` 时 `persist = false`，全程不写任何文件。

#### 信号源 C：`AgentSessionEvent`（SDK）与 `--mode json` / `--mode rpc` 事件流

- **来源**：`docs/json.md`、`docs/rpc.md`、`docs/rpc-extension-ui.md`、`dist/core/agent-session.d.ts:49-111`、`dist/modes/rpc/rpc-types.d.ts:148-161`
- **帧格式**：严格 LF（`\n`）分隔的 JSONL（不可使用会把 `U+2028`/`U+2029` 当换行的 Node `readline`）；stdout 专用于协议记录，诊断日志走 stderr。
- **相比 Extension API 独有的高价值事件**：
  - `agent_end` 额外携带 `willRetry: boolean`（`agent-session.js:816`）
  - `auto_retry_start`（`attempt`, `maxAttempts`, `delayMs`, `errorMessage`）与 `auto_retry_end`（`success`, `attempt`, `finalError?`）
  - `summarization_retry_scheduled` / `summarization_retry_attempt_start` / `summarization_retry_finished`
  - `queue_update`（`steering: string[]`, `followUp: string[]` 完整队列快照）
  - `compaction_start` / `compaction_end`、`entry_appended`、`bash_execution_update`（RPC 直调 `bash` 命令时）、`extension_error`（RPC）
- **RPC 扩展 UI 子协议与快照查询**：
  - 阻塞弹窗（`select`/`confirm`/`input`/`editor`）在 stdout 发出 `extension_ui_request{ id, method, ... }` 并等待 stdin 的 `extension_ui_response{ id, ... }`；非阻塞方法（`notify`/`setStatus`/`setWidget`/`setTitle`/`set_editor_text`）单向发送。
  - `get_state` 命令返回 `RpcSessionState`：`{ model, thinkingLevel, isStreaming, isCompacting, steeringMode, followUpMode, sessionFile, sessionId, sessionName, autoCompactionEnabled, messageCount, pendingMessageCount }`。
- **局限**：`--mode json` 与 `--mode rpc` 仅在进程由调用方以非交互管道启动时存在；**不适用于用户自己在终端运行的交互式 TUI**（且属于宿主托管/包装形态，不满足纯被动观测）。

#### 信号源 D：终端 Program Status / Resume 协议（OSC 7501 & OSC 7577）

- **来源**：`dist/modes/interactive/program-status-reporter.js`、`dist/modes/interactive/program-resume-reporter.js`、`docs/terminal-setup.md:248-288`、`@earendil-works/pi-tui/dist/program-status.js`
- **OSC 7501（`ProgramStatusReporter`）**：
  - 交互式 TUI 向终端输出 `\x1b]7501;state=...:app=pi:...\x1b\\`，直接覆盖 5 态：`idle`、`working`（agent run 或 compaction）、`blocked`（含 `kind`: `permission`/`question`/`auth` 与首行标题，覆盖扩展弹窗、标了 `blocked` 的 overlay、`/login` 以及启动前 trust 弹窗）、`done`、`error`（首行错误消息）。
  - **局限**：仅交互式 TUI 发送；默认仅在终端响应 `\x1b]7501;?\x1b\\` 查询后才启用（除非设 `PI_PROGRAM_STATUS=1`）；**`tmux` 与 `screen` 默认不透传**；外部非 PTY 宿主进程无法旁路截获终端输出流。
- **OSC 7577（`ProgramResumeReporter`，`1.7.0`）**：终端设 `OSC7577_TOKEN` 时上报带 `sessionId`、PID 与完整限制参数的恢复命令，仅面向终端本身。

#### 信号源 E：本机配置与状态目录（`~/.pi/agent/`）

- **本机实测目录结构**（只读核验，不含隐私内容）：
  - `~/.pi/agent/settings.json`：全局设置（含 `extensions`/`packages`/`sessionDir` 等）
  - `~/.pi/agent/auth.json`、`models.json`、`models-store.json`：认证与模型目录
  - `~/.pi/agent/trust.json`：项目信任决策（唯一使用 `proper-lockfile` 加 `.lock` 锁的文件，`dist/core/trust-manager.js:120`）
  - `~/.pi/agent/crashes.json`：未捕获异常 / 致命错误日志（`dist/core/crash-log.js`，保留最近 7 天最多 5 条，含 `timestamp`/`version`/`kind`/`message`/`sessionFile`/`cwd`）
  - `~/.pi/agent/extensions/`：全局扩展目录
  - `~/.pi/agent/sessions/--<encoded-cwd>--/*.jsonl`：会话树文件
  - `~/.pi/agent/install/`：托管发行版目录（`current-version`、`managed-install.json`、`releases/<ver>/`）
- **明确缺失项**：与 Claude Code（`~/.claude/sessions/<pid>.json`）、Codex CLI（`state_5.sqlite` + `thread-writer-locks/*.lock`）、Antigravity（`conversation_summaries.db`）不同，**`pi` 本机没有任何活跃会话注册表、SQLite 索引或 session 级文件锁**。

### 1.3 交互式 TUI 模式下的最佳无侵入观测路径

| 路径方案 | 实时性 | 状态完整度 | 无侵入性（不托管进程） | 交互式 TUI 可用性 | 结论 |
|---|---|---|---|---|---|
| **全局只读观察者 Extension**（`~/.pi/agent/extensions/`） | 极高（进程内微秒级事件推送） | 高（覆盖启停/turn/流/工具/`ui_prompt`/压缩/分支/`agent_settled`；仅缺重试退避细节与内置登录/trust 弹窗） | 高（用户照常运行原生 `pi`，扩展只读订阅、不改写消息/不拦截工具） | 全量支持（且同步覆盖 RPC/JSON/Print/SDK） | **首选主通道** |
| Session JSONL 文件 tail | 低（仅 `message_end` 落盘） | 极低（无瞬态、无空会话、无 `--no-session`、无 PID 映射） | 极高（纯文件只读） | 部分可用（极度滞后） | **仅作历史回溯/无扩展降级线索** |
| OSC 7501 终端转义序列 | 高 | 中（5 态总览，无工具/turn/多 Agent 细节） | 依赖终端/PTY 拦截 | 仅原生支持 OSC 7501 的终端，tmux 失效 | **仅作终端宿主补充** |
| `--mode rpc` / `--mode json` | 极高 | 极高（零重试盲区） | 低（需包装/托管子进程） | 不可用于原生 TUI | **仅适用于编排器自启子进程** |

**推荐组合架构**：
1. **主通道**：在 `~/.pi/agent/extensions/` 安装轻量只读观察者 Extension，订阅全部状态机相关事件，通过非阻塞异步本机传输（如 Unix Domain Socket / 轻量 HTTP / 原子状态文件）单向推送最小元数据与心跳；严禁阻塞事件循环或在工厂函数阶段启动后台句柄（遵循 `docs/extensions.md:254-256`，在 `session_start` 启动、在 `session_shutdown` 幂等清理）。
2. **补充探活与崩溃溯源**：Monitor 侧结合传输断连（EOF）、心跳超时、OS PID 存活校验（`kill(pid, 0)` + 进程启动时间防复用）及 `~/.pi/agent/crashes.json` 补齐异常崩溃原因。
3. **无扩展降级兜底**：对明确使用 `--no-extensions` 启动的进程，识别其受限状态，仅做进程存在性 + 可选 JSONL 末条启发式提示（显式标为降级/未知态）。

---

## 2. 完整运行态覆盖与盲区矩阵

下表以源码实现（`agent-session.js`、`runner.js`、`interactive-mode.js`、`session-manager.js`）为准，逐项对照各信号通道的精确覆盖能力与盲区：

| 运行态 / 事件 | 建议映射态（参考） | Extension API（推荐主通道） | `AgentSessionEvent` / RPC / JSON | Session JSONL（磁盘） | OSC 7501（TUI 终端） | 盲区与关键细节 |
|---|---|---|---|---|---|---|
| **进程启动 / 空闲待命** | `idle` | `session_start`（`reason: "startup"`）+ `ctx.isIdle() === true` | RPC 启动即就绪，`get_state.isStreaming === false` | **盲区**：无消息前不创建文件（`session-manager.js:811-813`） | `state=idle` | 带 `--no-extensions` 时 Extension 不加载；空会话磁盘无痕迹 |
| **启动前项目信任弹窗（`project_trust`）** | `wait input` | **部分盲区**：`project_trust` 触发时全局扩展可收到事件，但若扩展返回 `"undecided"` 交由内置 `TrustSelectorComponent` 弹窗，**不会触发 `ui_prompt_start`** | 不适用（非交互模式依赖默认策略或 `--approve`） | 无记录 | `state=blocked`（`1.6.1+` 修复，`CHANGELOG.md:87`） | 全局观察者可在 `project_trust` 返回 `"undecided"` 前推知可能进入信任询问，但无法直接获知内置信任框何时关闭（直到随后 `session_start` 触发才知已通过） |
| **用户输入提交 / 运行中排队（steer / followUp）** | `working`（或队列计数变化） | `input`（含 `source` 与 `streamingBehavior`）→ `before_agent_start`；可查 `ctx.hasPendingMessages()` | `queue_update`（含完整 `steering`/`followUp` 数组） | 仅在 `message_end` 写入 `user` 消息 | 触发 `agent_start` 后变 `working` | Extension **无 `queue_update` 事件**，无法直接感知 `clearQueue()` 或队列数量精确变化；斜杠扩展命令 `/cmd` 不触发 `input`（`docs/extensions.md:315`） |
| **Agent 运行与 Turn 开始/结束** | `working` → `idle` | `agent_start` / `turn_start` / `turn_end` / `agent_end` / `agent_before_settle` / `agent_settled` | 同左，且 `agent_end` 额外含 `willRetry: boolean` | 仅落盘完整 `message` 条目，无 turn/run 边界 | `agent_start` → `working`；`agent_settled` → `done`/`error`/`idle` | **切勿把 `agent_end` 当作空闲**！重试、溢出压缩、排队消息、`agent_before_settle` 续跑都会在 `agent_end` 后再次触发 `agent_start`；必须以 `agent_settled` 作为最终收敛信号（`0.80.4+`） |
| **LLM 流式思考与文本生成** | `working`（streaming） | `message_start`、`message_update`（`text_delta`/`thinking_delta`/`toolcall_delta`）、`message_end`、`provider_stream_event` | 同左（JSON/RPC 的 `message_update` 裁剪了 `partial` 以保线性体积，`docs/json.md:72`） | **盲区**：直到 `message_end` 才落盘完整 `assistant` 消息 | 维持 `working` | 高频事件，观察者扩展应做节流/仅更新阶段标签与活跃时间戳，避免拖慢流式渲染（`docs/extensions.md:425`） |
| **工具执行前 / 中 / 后（含 `codemode` 嵌套调用）** | `working`（tool） | `tool_execution_start` → `tool_call` → `tool_execution_update` → `tool_result` → `tool_execution_end`（含 `isError`, `durationMs`, `parentToolCallId`） | `tool_execution_start/update/end`（含 `parentToolCallId`） | 仅在 `toolResult` 的 `message_end` 落盘；嵌套调用以摘要存入 `nestedCalls`（`agent-session.js:774-782`） | 维持 `working` | 未知工具/参数校验失败跳过 `tool_call`；被拦截/中止跳过执行与 `tool_result`；**但所有结束路径必发 `tool_execution_end`**（`docs/extensions.md:369`），以此为唯一配对闭环依据 |
| **扩展 UI 确认 / 选择 / 输入 / 编辑器 / 自定义弹窗等待** | `wait input` | `ui_prompt_start` / `ui_prompt_end`（`0.84.4+`，`runner.js:365-406`，覆盖 `select`/`confirm`/`input`/`editor`/`custom`，带嵌套深度引用计数） | RPC 模式发 `extension_ui_request`（`select`/`confirm`/`input`/`editor` 阻塞等 `extension_ui_response`；`custom()` 在 RPC 不可用返回 `undefined`） | **完全盲区**（不落盘） | `state=blocked`（`kind`: `permission`/`question`；`custom()` 需显式传 `blocked` 选项） | 1. **版本盲区**：`<0.84.4` 无 `ui_prompt_*`；<br>2. **误报风险**：非阻塞娱乐/信息类 `ctx.ui.custom()`（如 `snake.ts`）也会触发 `ui_prompt_start{kind:"custom"}`；<br>3. **漏报**：内置 `/login`（仅走 OSC 7501 `kind:"auth"`）与内置 `/model`/`/resume`/`/tree` 不触发 `ui_prompt_start` |
| **上下文压缩（手动 / 阈值 / 溢出恢复）** | `working`（compacting） | `session_before_compact`（含 `reason`, `willRetry`）→ `session_compact` 或 `session_compact_failed`（`0.84.3+`，含 `aborted`, `errorMessage`） | `compaction_start` → `compaction_end`（含 `reason`, `aborted`, `willRetry`, `errorMessage`） | 仅压缩成功后追加 `compaction` 条目；进行中与失败/中止无记录 | `compaction_start` → `working`（`"Compacting context"`）；`compaction_end` 恢复 | `0.84.3+` Extension 已基本无盲区；但压缩本身若触发摘要重试，`summarization_retry_*` 仍为 Extension 盲区 |
| **树状分支切换（`/tree`）与会话切换/Fork（`/new`, `/resume`, `/fork`, `/reload`）** | 会话拓扑/上下文切换 | `/tree`：`session_before_tree` → `session_tree`；<br>切换/Fork/重载：`session_before_switch/fork` → `session_shutdown(reason)` → 新 runtime 触发 `session_start(reason, previousSessionFile)` | RPC 通过对应命令响应返回；无 `session_tree` 推送事件 | `/tree` 仅在生成摘要时写 `branch_summary`；**纯 `branch()` / `resetLeaf()` 只改内存指针不写盘**（`session-manager.js:1186-1199`）；`/fork` 建新文件写 `parentSession` | 切换会话时 `programStatus.reset()` 回 `idle` | 注意 `/new`/`/resume`/`/fork`/`/reload` 会先触发 `session_shutdown`（**`reason !== "quit"`**）再在新 runtime 触发 `session_start`，Adapter 不可将非 `"quit"` 的 `session_shutdown` 误判为进程退出！ |
| **LLM 错误与自动指数退避重试** | `working`（retrying）或 `error` | **部分盲区**：无 `auto_retry_start/end` 与 `summarization_retry_*`；可观测 `after_provider_response(status>=400)` → `message_end(stopReason:"error")` → `agent_end`（无 `willRetry`）→ 保持非 settled → 再次 `agent_start`；重试彻底失败后发 `agent_settled{aborted:false}` | **零盲区**：`auto_retry_start`（`attempt`, `maxAttempts`, `delayMs`, `errorMessage`）→ `auto_retry_end`；`summarization_retry_*`；`agent_end.willRetry` | 失败响应先落盘，重试时追加 `context_edit(replacement: null)` 隐藏失败尝试（`agent-session.js:3219`）；无退避倒计时 | 期间保持 `working`；最终失败在 `agent_settled` 报 `state=error` | Extension 无法获取 `attempt/maxAttempts/delayMs`；但可通过「`agent_end` 末条助手消息为 `stopReason:"error"` 且未收到 `agent_settled`」准确判定仍处于重试/恢复周期，不会错误闪回 `idle` |
| **用户主动中断（Escape / `abort()`）** | `idle`（aborted） | 工具/流收到 `AbortSignal`；`message_end(stopReason:"aborted")` → `agent_end` → 跳过 `agent_before_settle` → `agent_settled{aborted:true}`（`1.1.0+`） | `agent_settled{aborted:true}`；若中断了重试则先发 `auto_retry_end{success:false, finalError:"Retry cancelled"}` | 若流已产生部分内容则落盘 `stopReason:"aborted"` 助手消息；纯退避中断无新条目 | `agent_settled{aborted:true}` → `state=idle` | `<1.1.0` 的 `agent_settled` 不含 `aborted` 字段，需回查最后一条 `message_end` 的 `stopReason === "aborted"` 推断 |
| **用户交互式 Bash（`!` / `!!`）** | `working`（user bash） | **盲区**：仅有执行前 `user_bash` 钩子，**无 `user_bash_end` 结束钩子**（`agent-session.js:3306-3344`） | RPC 直接调 `bash` 命令有 `bash_execution_update` 与命令响应 | 完成后直接 `appendMessage(bashExecution)`，不发 `message_start/end` | 无独立状态变化 | 若用户在空闲期执行长耗时 `!` 命令，观察者扩展收到 `user_bash` 后无法确切知晓结束时刻，除非监控 JSONL 追加或跳过将 `!` 映射为 Agent `working` |
| **优雅退出（`/quit`, `Ctrl+D`, 双击 `Ctrl+C`, `SIGTERM`, `SIGHUP`, RPC stdin EOF）** | `finished` | `session_shutdown{reason:"quit"}`（`interactive-mode.js:3674-3781`、`agent-session-runtime.js:330`） | RPC 退出前 dispose runtime 并退出子进程 | 文件保持已落盘状态，无退出标记条目 | 进程结束，OSC 7577 在主动 quit 时清除、在 `SIGTERM`/`SIGHUP` 时保留 | `SIGTERM`/`SIGHUP` 会先异步执行 `session_shutdown` 再退出；二次信号会立即强退（`interactive-mode.js:3771+`、`print-mode.js:38-45`） |
| **异常崩溃 / `SIGKILL` / OOM / 终端硬断** | `disconnected` / `crashed` | **完全盲区**（无事件触发） | 子进程非零退出码或 `signal` | 停留在最后一次 `message_end` 落盘处，可能残留孤立 `user` 或未配对 `toolCall` | 无新序列发送 | 依赖 Monitor 的 UDS EOF + PID 存活探测 + `~/.pi/agent/crashes.json`（仅记录未捕获异常/致命错误，不记录 `SIGKILL`） |

---

## 3. 多 Agent 拓扑与关联标识

### 3.1 原生能力边界（Core Primitives）

`pi` 的核心设计原则是极简内核 + 扩展组合，**原生不内置 Subagent 管理器、Swarm 共享板或跨 Agent 通信协议**。内核层面与“多会话/嵌套执行”相关的原生基元仅有三项：

1. **文件级会话派生血缘：`SessionHeader.parentSession`**（`docs/session-format.md:72-76`、`session-manager.d.ts:5-16`）：
   - 通过 `/fork`、`/clone`、RPC `new_session({ parentSession })` 或扩展 `ctx.newSession({ parentSession })` 创建的新会话文件，首行 Header 会记录 `"parentSession": "/path/to/original/session.jsonl"`。
   - **注意**：它仅代表**会话历史派生关系**（文件级），并非运行时父子并发 Agent 关系；且只有持久化会话才存在该路径。
2. **工具内嵌套工具调用：`parentToolCallId`**（`types.d.ts:294-306, 881-910`）：
   - 当一个工具（如内置 `codemode`）通过 `ctx.executeTool()` 调用其他工具时，子调用 ID 为 `<callingToolCallId>/<n>`，相关 `tool_call`/`tool_result`/`tool_execution_*` 事件均携带 `parentToolCallId`。
   - **注意**：这属于同一 `AgentSession` 内的**嵌套工具执行**，不是独立的多 Agent 实例，但协议建模时应避免将其误认为子 Agent。
3. **进程/SDK 多实例运行模型**：
   - `pi` 支持通过 CLI 子进程（`--mode json` / `--mode rpc`）或同进程 Node/Bun SDK（`createAgentSession()`）运行任意多个独立 `AgentSession`（`docs/environment-variables.md:87` 明确提及单进程运行多个 in-process subagent 会话时可调高 `PI_CODEMODE_MAX_WORKERS`）。

### 3.2 四类主流多 Agent 协作模式与观测分析

| 协作模式 | 代表实现 | 进程 / 会话组织方式 | 唯一实例标识与父子/同级关联 | 生命周期与 `wait input` 信号 |
|---|---|---|---|---|
| **1. 官方示例 Subagent（JSON 子进程）** | 官方随包 `examples/extensions/subagent/`（单任务 / 并行最多 8 并发 4 / 链式） | 父扩展在 `subagent` 工具的 `execute()` 中 `spawn("pi", ["--mode", "json", "-p", "--no-session", ...])`（`subagent/index.ts:389, 498`），支持 `AbortSignal` → `SIGTERM` → 5s `SIGKILL` | - 子进程因 `--no-session` **无 JSONL 文件**，但仍有内存 UUID `sessionId` 与独立 OS `pid`<br>- 子进程 **未传 `--no-extensions`**，因此全局观察者 Extension 会在子进程自动加载！<br>- **父子关联**：子进程 `process.ppid === 父进程 pid` + 时间落在父进程 `tool_execution_start(toolName:"subagent")`..`tool_execution_end` 区间内；父扩展同时在 `tool_execution_update.partialResult.details` 中逐任务暴露 `{ mode, results: [{ agent, task, status: "pending"\|"running"\|"completed"\|"failed"\|"aborted", step, usage }] }`（`subagent/index.ts:152-174`） | - 子进程独立产生完整 `session_start` → `agent_start` → `turn_*` → `tool_*` → `agent_settled` → `session_shutdown`<br>- 子进程 `stdio: ["ignore", "pipe", "pipe"]` 且 `mode: "json"`（`hasUI: false`），**无 UI 阻塞**；但父进程在启动不受信任项目级子代理前可能调用 `ctx.ui.confirm()`（父侧产生 `ui_prompt_start/end`） |
| **2. 社区 RPC 子进程编排器** | `pi-parallel-agents`、自定义 IDE / Orchestrator（如 Orca） | 通过 `spawn("pi", ["--mode", "rpc", ...])` 启动长生命周期多轮子进程，通过 stdin/stdout JSONL 调度与流式汇总 | - 每个子进程有独立 `pid`、`ppid` 与 `sessionId`（可经 `get_state` 或子进程内全局观察者 Extension 拿到）<br>- 若由父 `pi` 扩展启动，同样可用 `ppid` 建父子边；若由外部非 `pi` 编排器启动，则呈现为同源根进程的多个独立子进程（或通过约定的 `PI_*` 环境变量关联） | - 完整流式事件 + `auto_retry_*` + `agent_settled`<br>- **关键差异**：RPC 模式 `hasUI: true`，子进程扩展调用 `ctx.ui.confirm/select/input/editor` 时会发出 `extension_ui_request` 且触发子进程内 `ui_prompt_start/end`；若上层编排器未实现 UI 响应转发，子进程会永久卡在 `wait input` |
| **3. 进程内 SDK 多会话扩展** | `pi-subagents`（`@tintinweb/pi-subagents` / `pi-session-subagents` 等） | 在**同一个 Node/Bun 进程（相同 PID）**内调用 `createAgentSession()` 创建隔离的后台/前台子 `AgentSession` | - **极关键坑点**：父子共享同一个 `process.pid`，**不能仅用 `pid` 标识 Agent**！必须使用复合主键 **`(pid, sessionId)`**<br>- 默认 `DefaultResourceLoader`（`dist/core/sdk.js:79`）会为每个子 `AgentSession` 自动加载全局观察者 Extension，因此每个子会话都会独立触发 `session_start` 并拥有不同 `sessionId`<br>- **关联手段**：若子会话调用了 `SessionManager.create(..., { parentSession })` 可直接读 `parentSession`；否则需依赖同进程内观察者扩展模块级单实例注册表（记录当前活跃父会话及其正在执行的 subagent 工具调用）或社区扩展约定事件建立父子边 | - 若扩展用默认 `ResourceLoader`，子会话拥有完整 Extension 事件流（含 `agent_settled`）<br>- 若扩展显式传入自定义空扩展列表（`noExtensions: true`），则观察者扩展完全无法感知子会话，只能从父会话的 `subagent` 工具调用 `tool_execution_start/update/end` 观测到粗粒度黑盒进度 |
| **4. 多终端窗格对等团队（Peer Swarm）** | `pi-teams`（`burggraf/pi-teams`）、`pi-messenger`（`nicobailon/pi-messenger`） | 在 `tmux` / `Zellij` / `iTerm2` / `WezTerm` 独立窗格中启动多个完整的交互式 `pi` TUI 进程，通过共享文件目录（如 `.pi/messenger/`、`teams.yaml`、任务板/收件箱）与 `PI_*` 环境变量协作 | - 各队友是**独立交互式 `pi` 进程**，OS `ppid` 为各自终端/tmux 守护进程，**彼此无进程树父子关系**<br>- 每个队友拥有独立 `(pid, sessionId)` 与持久化 Session JSONL<br>- **Peer 拓扑关联**：通用内核层面仅可见同 `cwd` / 同仓库的多个独立会话；若需还原 Team/Crew 成员分组与 Leader/Teammate 角色，需针对具体团队扩展解析其环境变量或 `.pi/<ext>/` 状态文件（作为可选扩展适配层） | - 每个队友均处于完整 `tui` 模式，独立触发全量 Extension 事件及各自的 `ui_prompt_start/end`（例如 `pi-teams` 的计划审批流、`pi-messenger` 的人工介入） |

### 3.3 多 Agent 标识与关联建议（针对 `agent-monitor` 协议）

1. **Agent 实例主键**：必须采用 `(pid, sessionId)`（或由观察者 Extension 在每个 `AgentSession` 绑定时生成的唯一 `instanceId`，同时携带 `pid`、`ppid`、`sessionId`、`sessionFile?`、`mode`），**严禁假设 1 PID = 1 Agent**（否则进程内 SDK 子代理会相互覆盖状态）。
2. **确定性优先、启发式兜底的三级拓扑关联**：
   - **L1（显式血缘）**：读取 `ctx.sessionManager.getHeader()?.parentSession`（匹配已注册父会话 `sessionFile`），或读取跨扩展约定的环境变量（如观察者扩展/团队扩展注入的父实例 ID）；
   - **L2（进程树关联）**：当新注册实例的 `ppid` 命中已存活的父 `pi` 实例 `pid` 时，直接建立 `parent -> child` 派生边，并可关联当时父实例正在执行的 `toolCallId`（如 `subagent`）；
   - **L3（同进程多会话关联）**：同一 `pid` 内若已存在处于 `working`（正在执行工具）的主 `tui` 会话，新初始化的 `print`/`json`/`sdk` 子会话可挂载为其子实例（标记关联来源为 `in_process_heuristic`）。
3. **过滤非 Agent 嵌套调用**：凡是携带 `parentToolCallId` 的 `tool_execution_*` 事件，归属当前 Agent 的工具活动元数据，不派生新 Agent 节点。

---

## 4. 中途接入（Mid-stream Attach）可行性与失联/僵尸兜底

### 4.1 三种中途接入场景对比

#### 场景 A：全局观察者 Extension 已加载，Monitor 晚于 `pi` 启动或中途重启（推荐基线）

- **可行性**：**高（近似零盲区）**
- **机制**：
  - 观察者 Extension 随 `pi` 启动即常驻内存，持续维护该 `AgentSession` 的精简当前状态机快照：
    - 身份与拓扑：`instanceId`、`pid`、`ppid`、`mode`、`cwd`、`sessionId`、`sessionFile`、`parentSession`、`sessionName`
    - 运行态字段：`state`（`idle`/`working`/`wait_input`/`finished`）、`isIdle: ctx.isIdle()`、`activeRun`（是否处于 `agent_start`..`agent_settled` 之间）、`activeTurnIndex`、`activeToolCalls[]`（`toolCallId`/`toolName`/`startedAt`）、`activeUiPrompt`（`kind`/`title`/`startedAt`）、`isCompacting`、`lastError`、`seq`（单调递增序号）、`updatedAt`
  - 当 Monitor 尚未启动或中途重启时，Extension 将事件在本地静默退避重连（如连接 Monitor 本机 UDS / 监听目录唤醒）；**一旦连接建立，立即发送一条全量 `snapshot` 帧**，随后恢复增量事件流，Monitor 依据 `(instanceId, seq)` 幂等去重衔接。
  - 这样即便 `pi` 正在流式生成、正在执行长耗时 `bash` 工具、或正卡在 `ctx.ui.confirm()` 等待审批，Monitor 重启后也能在毫秒级精确还原当前真实状态与全部父子拓扑。

#### 场景 B：`pi` 已在未加载观察者 Extension 时启动（安装前已运行，或 `--no-extensions`），纯外部冷接入

- **可行性**：**低（仅能有限降级，无法可靠还原实时状态）**
- **源码级不可行原因**：
  1. **无会话注册表且无长持 FD**：`SessionManager._persist()` 使用同步 `appendFileSync(this.sessionFile, ...)`（`dist/core/session-manager.js:826`），每次写完即关闭文件描述符。因此**即使使用 `lsof` 也无法把运行中的 `pi` PID 与某个 `.jsonl` 文件确定性绑定**！
  2. **空会话无文件**：新打开但尚未发出首条用户消息的 `pi` 进程不会创建 `.jsonl` 文件（`session-manager.js:805-813`），磁盘完全不可见。
  3. **`--no-session` 完全无痕**：官方示例 `subagent` 及任意带 `--no-session` 的会话全程不落盘，纯磁盘扫描永远看不到子 Agent。
  4. **所有运行中瞬态均不落盘**：`message_start`、`message_update`、`tool_execution_start`、`ui_prompt_start`、`auto_retry_start`、`compaction_start`、`branch()` 指针切换均不写盘；只有 `message_end` 完成后才追加一行。
  5. **末尾条目歧义**：若某 `.jsonl` 末条为 `user` 消息，或末条 `assistant` 消息含未配对 `toolCall`，外部观察者**无法区分**它正处于「LLM 思考中」「工具执行中」「扩展 `confirm()` 等待输入中」「重试退避中」「用户刚按 Escape 中断」还是「上次进程 `SIGKILL` 崩溃遗留」。
- **唯一可用降级策略**：通过进程表扫描发现运行中的 `pi` 进程（识别带 `--no-extensions` 或未注册到观察者通道的 PID），将其标记为 `uninstrumented / unknown`（可选展示其 `cwd` 下最近修改的 `.jsonl` 摘要作为只读参考，不强行驱动统一状态机迁移）。

#### 场景 C：外部编排器通过 `--mode rpc` 启动的 `pi`

- **可行性**：**高**（需由 RPC 客户端本身支持）
- **机制**：RPC 协议提供 `get_state`（返回 `isStreaming`、`isCompacting`、`pendingMessageCount`、`sessionId`、`sessionFile`、`sessionName`）与 `get_entries` / `get_tree`。但 `get_state` **不含当前挂起的 `extension_ui_request`**，需由 RPC 宿主自行维护未应答 UI 请求表；且该模式仅限宿主托管场景。

### 4.2 失联与僵尸状态兜底（Liveness / Stale Detection）

由于 `pi` 没有集中式 Daemon 或 Session Lockfile，非托管场景下的失联/僵尸兜底必须由 **Monitor 侧 + 观察者 Extension 侧协同完成**：

| 故障类型 | 发生时的信号特征 | 推荐检测与状态收敛机制 |
|---|---|---|
| **正常退出**（`/quit`、`Ctrl+D`、`SIGTERM`/`SIGHUP`） | Extension 发出 `session_shutdown{reason:"quit"}`，随后本地传输连接关闭 | 立即收敛为 `finished`（正常终态）；**注意**：`reason` 为 `"new" | "resume" | "fork" | "reload"` 时不标进程结束，而是结束旧 `instanceId` 并等待同 PID 的新 `session_start` |
| **进程强杀 / 崩溃 / OOM**（`SIGKILL`、未捕获异常、终端强关） | **无 `session_shutdown`**；本机 UDS 连接立即收到 EOF，或心跳超时后 OS 探活 `kill(pid, 0) === ESRCH`（需结合进程启动时间防 PID 复用） | 收敛为 `disconnected` / `crashed`；Monitor 可顺带检查 `~/.pi/agent/crashes.json` 中 `sessionFile` 匹配且时间邻近的记录，补充可读崩溃原因（`kind`/`message`） |
| **子 Agent 孤儿 / 强杀**（官方 `subagent` 超时 `SIGKILL`） | 父侧收到 `tool_execution_end(isError:true)` 且子进程 PID 消失 / UDS EOF | 若子实例未收到 `session_shutdown`，在子 PID 消失或父对应工具调用结束时强制收敛子实例状态，防止父已 `idle` 而子卡片永久卡在 `working` |
| **假死 / 阻塞租约区分**（长时间无新事件） | `ui_prompt_start` 激活期间或长耗时 `bash` 工具运行期间可能数分钟甚至数小时无事件 | **严禁仅凭“无业务事件超时”判定僵尸！** 必须区分：<br>1. Extension 周期性发送极轻心跳（如每 5–10s，携带 `pid`、`seq`、`state`），心跳存活即进程健康；<br>2. 仅当「心跳超时 + 传输断连 / PID 不可达」时标 `stale` / `disconnected`；<br>3. 若处于 `wait_input`（已收到 `ui_prompt_start`）且心跳存活，长期保持 `wait_input` 属完全正常态 |

---

## 5. 对 `agent-monitor` 跨 Harness 协议设计的直接启示

1. **状态机验证**：`pi` 的原生运行态（尤其 `1.1.0+` 的 `ProgramStatusReporter` 5 态与 `agent_settled`/`ui_prompt_start`）高度印证了 `idle / working / wait_input / finished` 的核心骨架，但同时暴露了两个需在统一协议中明确建模的边界：
   - **终态区分**：正常完成（`agent_settled{aborted:false}` 回 `idle`）、用户中断（`agent_settled{aborted:true}` 回 `idle` 并带 `lastOutcome: "aborted"`）、错误结束（`lastOutcome: "error"`）、优雅会话退出（`finished`）与异常失联（`disconnected/crashed`）；
   - **阶段子标签（可选轻量元数据）**：在 `working` 内通过可选子阶段（`thinking/streaming`、`tool_running`、`compacting`、`retrying`）与在 `wait_input` 内通过原因类型（`permission`、`question`、`input`、`editor`、`custom`、`auth`）表达丰富语义，而不膨胀顶层状态数。
2. **多 Agent 身份模型**：因为 `pi` 既有多进程子代理（`subagent`、RPC）又有同 PID 多会话（SDK `createAgentSession`），统一协议的 Agent 主键必须是独立的 `agentInstanceId`（`pi` 侧可由 `(pid, sessionId)` 派生），不能把 `pid` 当唯一键。
3. **中途接入协议原语**：`pi` 再次证明“纯磁盘冷还原”不可跨 Harness 通用——协议应一等支持 **Adapter 主动推送的 `snapshot` 事件（带 `seq` 与完整当前状态 + 拓扑边）**，使 `pi` 的全局观察者 Extension 能在 Monitor 重启后零盲区自愈，而把纯磁盘冷扫描明确定位为低置信度降级能力。
4. **最小入侵落地形态**：面向 `pi` 的 v1 Adapter 仅需一个独立的只读 TypeScript Extension（放置于 `~/.pi/agent/extensions/` 或作为 `pi install` 包分发），无需改动 `pi` 源码、无需包装 CLI、不接管 stdin/stdout，且能同时覆盖 TUI、RPC、JSON、Print 与默认 SDK 五种运行形态。

---

## 6. 一手参考索引

- `@earendil-works/pi-coding-agent@1.7.0` 随包文档与源码（本机路径 `~/.pi/agent/install/releases/1.7.0/node_modules/@earendil-works/pi-coding-agent/`，对应上游 `https://github.com/earendil-works/pi/tree/main/packages/coding-agent`）：
  - `docs/extensions.md`：Extension 自动发现、生命周期图、事件语义与 `session_shutdown` 规范
  - `docs/session-format.md`：Session JSONL v3 路径、`SessionHeader`（含 `parentSession`）与 11 种 Entry 定义
  - `docs/json.md`、`docs/rpc.md`、`docs/rpc-commands.md`、`docs/rpc-extension-ui.md`：JSON/RPC 事件流、帧协议、`get_state` 与 Extension UI 子协议
  - `docs/terminal-setup.md`：OSC 7501 Program Status 与 OSC 7577 Program Resume 协议说明
  - `dist/core/extensions/types.d.ts`：完整 `ExtensionEvent`、`ExtensionAPI`、`ExtensionContext`、`ExtensionUIContext` 类型定义
  - `dist/core/extensions/runner.js`：`wrapUIPromptContext`、`ui_prompt_start/end` 引用计数实现
  - `dist/core/agent-session.d.ts` & `dist/core/agent-session.js`：`AgentSessionEvent` 完整联合类型、`_emitExtensionEvent` 与 `_emit` 分流差异、重试（`auto_retry_*`）、压缩、中断（`abort()`）与 `user_bash` 落盘实现
  - `dist/core/session-manager.d.ts` & `dist/core/session-manager.js`：延迟建档 `_hasConversation()`、同步 `appendFileSync`、无落盘 `branch()` 指针移动
  - `dist/core/crash-log.js` & `dist/core/trust-manager.js`：`crashes.json` 崩溃记录与 `proper-lockfile` 仅作用于 `trust.json`
  - `dist/modes/interactive/program-status-reporter.js` & `interactive-mode.js`：OSC 7501 状态机、`/login` 与启动前弹窗阻塞上报、`SIGTERM`/`SIGHUP` 优雅退出
  - `examples/extensions/subagent/index.ts` & `README.md`：官方示例 subagent（`--mode json -p --no-session`）完整实现
  - `CHANGELOG.md`：`0.18.2` 至 `1.7.0` 关键可观测特性版本记录
- 社区多 Agent 扩展参考：
  - `pi-subagents`（进程内/异步子代理扩展）
  - `burggraf/pi-teams`（多终端窗格 Peer 团队编排与审批流）
  - `nicobailon/pi-messenger`（多 Agent 通信与 Crew 任务编排）
  - `messense/pi-parallel-agents`（并行/链式/DAG 多 Agent 编排）
