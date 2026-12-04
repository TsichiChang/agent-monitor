# Google Antigravity（`agy`）可观测信号与多 Agent 生命周期调研报告

> **工单**：[TsichiChang/agent-monitor#4](https://github.com/TsichiChang/agent-monitor/issues/4)（Wayfinder Research）  
> **调研日期**：2026-12-04  
> **调研依据**：Google Antigravity 官方文档（`antigravity.google/docs/*.md`）、Antigravity 内置技能规范（`antigravity-acp/builtin/skills/`）、Agent Client Protocol v1 官方规范（`agentclientprotocol.com/protocol/v1/*.md`）、官方 GitHub 示例仓库（`google-antigravity/antigravity-cli`），以及本机 `Antigravity ACP Server v1.5.22` 与本地持久化目录的只读 Schema 实测。

---

## TL;DR（核心结论）

1. **没有单一全能信号源，必须按运行形态采用“基线 + 增强”组合**：
   - **跨形态通用基线**：Lifecycle Hooks（`hooks.json`，支持 App / CLI / IDE / ACP 全形态）+ 本机持久化资产（`<appDataDir>/conversation_summaries.db` + `brain/<id>/.system_generated/logs/transcript.jsonl`）。
   - **最佳实时状态增强**：
     - 交互式 CLI（`agy` TUI）：`statusLine`（或 `title`）自定义脚本每 `≤300ms` 收到完整 JSON 状态快照，是被动模式下**唯一**原生暴露 `agent_state`、`tool_confirmation_pending`、`task_count`、`subagents[]` 的推送源。
     - ACP 宿主集成（`agy acp`）：ACP v1 JSON-RPC 2.0 事件流可精确观测工具状态、权限审批（`session/request_permission`）、问答表单（`elicitation/create`）、取消（`session/cancel`）及子会话（`subagent_update`），但 stdio 管道归宿主独占，仅当宿主协作转发时可供外部 Monitor 消费。
     - Antigravity App（`v2.35.0+`）：新增本机 Connect HTTP+JSON `ConversationService` API，但实测在独立 `agy acp v1.5.22`（`isJetski=false`）中返回 `HTTP 404`，且其端口随机并依赖 CSRF token，无法作为零侵入跨形态主通道。
2. **核心状态盲区**：
   - `hooks.json` **不存在** `PermissionRequest` / `AskQuestion` / `SubagentStart` / `SubagentStop` 独立事件，且公共负载**不含 `parentConversationId`**；仅靠 Hooks 无法区分“受控工具等待人工审批”与“长耗时工具执行中”（但 `PreToolUse(ask_question)` 可直接推断进入问答等待）。
   - Antigravity 是强异步架构，必须区分**回合结束但仍有后台任务/子 Agent/定时器运行**（`Stop.fullyIdle == false`、`conversation_summaries.db.not_fully_idle == 1`）与**真正空闲**（`fullyIdle == true`）。
   - `transcript.jsonl` 是**按步骤追加的不可变快照**：当 `run_command` 超时转后台后，原 `GENERIC` 行永久保留 `status: "RUNNING"`，任务结束以新的 `SYSTEM_MESSAGE` 行追加，**不可**仅凭历史行存在 `"RUNNING"` 判定当前仍在运行。
3. **多 Agent 拓扑高度异构**：包含 **Native Subagents**（`invoke_subagent`，独立 `conversationId`，最多 10 层嵌套）、**Dynamic Workflows**（`run_workflow`，隐藏主会话而非子会话）、**Native Swarm**（`/swarm`，4 态成员 `working / waiting / stopped / killed` + 共享消息板 `#seq` 与频道）、以及复用 Subagent 原语的 **`/boost` & `/teamwork`**。其中 Swarm 成员在 Quota 耗尽失败后，`swarm status` 仍报 `waiting` 且不会自动重试。
4. **中途接入（Mid-stream Attach）可行但有精度边界**：通过扫描多 `<appDataDir>` 下的 `conversation_summaries.db`（WAL 模式普通只读连接）+ `transcript.jsonl` 尾部水位（+ 可选 Swarm `plan.json` / `view.json`），可零侵入重建全部多 Agent 父子树与粗粒度状态；但在无 `statusLine`/ACP 实时流时，无法确定性地恢复“是否正停在权限审批弹窗”。

---

## 一、可用信号源清单与可靠性（Q1）

### 1.0 Antigravity 运行形态与 `<appDataDir>` 路径分布

Antigravity 共享同一套底层 Language Server / Trajectory 引擎，但不同产品形态使用独立的 `<appDataDir>` 持久化根目录（来源：[Hooks 文档](https://antigravity.google/docs/hooks.md#common-input-fields)、本机实测）：

| 运行形态 | 典型入口 | 默认 `<appDataDir>` | 共享配置目录 |
| --- | --- | --- | --- |
| **Antigravity App（2.0）** | 独立 Electron 桌面应用 | `~/.gemini/antigravity/` | `~/.gemini/config/` + `<workspace>/.agents/` |
| **Antigravity CLI（TUI）** | `agy` 交互终端 | `~/.gemini/antigravity-cli/` | `~/.gemini/config/` + `~/.gemini/antigravity-cli/settings.json` |
| **Antigravity CLI（Headless）** | `agy -p` / `--input-format stream-json` | `~/.gemini/antigravity-cli/` | 同 CLI |
| **Antigravity CLI（ACP Server）** | `agy acp`（Zed / JetBrains / Xcode / Android Studio / T3 Code） | `~/.gemini/antigravity-cli/` 或宿主覆写 `$ANTIGRAVITY_APP_DATA_DIR`（如 T3 Code 隔离目录） | 同 CLI（受宿主环境变量影响） |
| **Antigravity IDE / Extensions** | 独立 IDE / VS Code / JetBrains 插件 | `~/.gemini/antigravity-ide/`（独立 IDE） | `~/.gemini/config/` + `<workspace>/.agents/` |
| **Antigravity Python SDK** | `pip install google-antigravity` | `LocalAgentConfig(app_data_dir=..., save_dir=...)` | 代码内显式配置 |

> **工程启示**：非托管 Monitor 在本机自动发现 Antigravity 会话时，不能硬编码单一目录，必须同时监测标准目录（`~/.gemini/antigravity{,-cli,-ide}`）并支持注册宿主自定义 `<appDataDir>`（或由 Hook 的 `transcriptPath` 动态反推）。

---

### 1.1 一手信号源全景对比表

| 信号源 | 传输 / 载体 | 推/拉模式 | 适用形态 | 被动非托管可行性 | 契约稳定性 | 核心优势与短板 |
| --- | --- | --- | --- | --- | --- | --- |
| **1. Lifecycle Hooks (`hooks.json`)** | 子进程 `stdin`/`stdout` JSON（camelCase） | 同步推（阻塞主循环） | App / CLI / IDE / ACP | **高**（配置全局 `~/.gemini/config/hooks.json` 即可） | **高**（公开文档化契约） | 跨形态统一；带 `conversationId`、`stepIdx`、`toolCall.id`、`Stop.fullyIdle`、`terminationReason`；**缺审批事件与 `parentConversationId`** |
| **2. CLI `statusLine` / `title` 脚本** | 子进程 `stdin` JSON（snake_case） | 节流推（`≤300ms` 状态变更触发） | 仅 CLI 交互 TUI | **中高**（需写入 `settings.json`，可能与用户已有配置冲突） | **高**（公开文档化 Schema） | **唯一**原生推送 `agent_state`、`tool_confirmation_pending`、`task_count`、`subagents[]`；仅限 CLI TUI；`subagents[]` 缺 `conversation_id` |
| **3. ACP 事件流 (`agy acp`)** | JSON-RPC 2.0 over `stdio` | 实时推 + 双向请求 | 仅 ACP 客户端模式 | **低**（管道归编辑器独占；仅宿主协作转发可用） | **高**（ACP v1 开放标准） | 运行态与交互态覆盖最全（含 `request_permission`、`elicitation/create`、`subagent_update`、`session/load`） |
| **4. Headless `stream-json`** | NDJSON over `stdout` | 实时推 | 仅 `agy -p` / `stream-json` | **低**（管道归调用方独占） | **高**（公开文档化 Schema） | 结构化输出 `step_update` 与 `subagent_info`（含子 `conversation_id`）；无交互审批态 |
| **5. `ConversationService` HTTP API** | Connect HTTP+JSON（`localhost:<random>` + CSRF） | 拉（轮询） | **仅 Antigravity App**（`v2.35.0+`；实测 `agy acp v1.5.22` 返回 404） | **低**（端口随机且 CSRF 仅注入子 shell） | **中高**（内置 `conversations` 技能文档化） | 提供 `parentConversationId` / `rootConversationId` 与 3 态 `runState`；无法区分 `wait_input` |
| **6. `transcript.jsonl` / `transcript_full.jsonl`** | 本机 JSONL 文件 | 文件监听 / 增量读取 | App / CLI / IDE / ACP | **极高**（零配置只读） | **中**（文件路径公开，行内字段为半公开格式） | 跨形态持久化轨迹，含 `step_index`、`type`、`status`、`tool_calls`、`error`；但后台任务 `RUNNING` 行不原地更新，无审批等待事件 |
| **7. `conversation_summaries.db`** | SQLite WAL 数据库 | 只读查询 / WAL 监听 | App / CLI / IDE / ACP | **高**（零配置只读；需注意 WAL 读法） | **中低**（内部持久化表，非公开 API） | **最完整本机拓扑索引**：含 `parent_conversation_id`、`nesting_depth`、`status`、`not_fully_idle`、`killed`、`step_count` |
| **8. `agy conversations list` CLI** | 只读子命令文本输出 | 拉（轮询） | CLI / App | **高**（官方只读保证） | **高**（公开 CLI 命令） | 准确区分会话是否被存活进程打开（`STATUS=active|idle`），适合做 Liveness 校验 |
| **9. Sidecars & Swarm 视图文件** | `sidecar.json` / `plan.json` / `view.json` | 托管后台进程 / 文件监听 | App（Sidecar）；App+CLI（Swarm 视图） | **中**（Sidecar 仅 App；视图文件仅 `/swarm`） | **中**（文档化 Schema，但视图由 LLM 写入） | Sidecar 可充当 App 内常驻转发器；`plan.json`/`view.json` 补充 Swarm 人类可读摘要，非权威状态机 |
| **10. Python SDK Hooks/Streams** | 进程内 Python 异步回调 | 进程内实时推 | 仅 Python SDK | **仅限 SDK 内集成** | **高**（公开 SDK API） | 最丰富进程内事件（含 `@hooks.on_interaction` 拦截 `ask_question`、`@hooks.on_compaction`） |

---

### 1.2 核心信号源深度拆解

#### 1. Lifecycle Hooks（`hooks.json`）
- **来源**：[Official Hooks Docs](https://antigravity.google/docs/hooks.md)、内置 `<appDataDir>/builtin/skills/agy-customizations/docs/hooks.md`、[CLI Changelog v1.5.4](https://antigravity.google/docs/changelog.md)。
- **加载位置**：全局 `~/.gemini/config/hooks.json`、工作区 `<repo>/.agents/hooks.json`、插件根目录 `plugins/<name>/hooks.json`（注意：官方明确指出 `~/.gemini/antigravity-cli/settings.json` 中定义的 hooks **不会被加载**）。
- **支持的 6 个事件**：`SessionStart`、`PreInvocation`、`PostInvocation`、`PreToolUse`、`PostToolUse`、`Stop`。
- **公共 `stdin` 负载（camelCase / protojson，CLI `v1.5.4+` 补全）**：
  ```json
  {
    "conversationId": "ec33ebf9-0cba-4100-8142-c61503f6c587",
    "workspacePaths": ["/workspace/project"],
    "transcriptPath": "<app_data_dir>/brain/<conversationId>/.system_generated/logs/transcript.jsonl",
    "artifactDirectoryPath": "<app_data_dir>/brain/<conversationId>",
    "modelName": "gemini-3.6-flash-medium",
    "lastUserInput": "...",
    "hookEventName": "PreToolUse",
    "cwd": "/workspace/project"
  }
  ```
- **事件特有关键字段**：
  - `PreToolUse`：`toolCall: {id, name, args}`、`stepIdx`。支持正则 `matcher`（`""` 或 `"*"` 匹配全部工具；工具名为当前活跃名如 `read_file`/`edit_file`/`write_file`/`run_command`/`call_mcp_tool`/`mcp_<server>_<tool>`/`invoke_subagent`/`swarm`/`ask_question`）。
    - **只读透传契约**：Hook 必须输出 JSON 到 `stdout`。对于被动观测 Hook，在 `PreToolUse` 中返回 `{"decision": "allow"}` 表示**放行并交由后续 Hook 或默认权限策略决定**（与 `"auto_approve"` 严格区分，不会绕过用户审批！）。
  - `PostToolUse`：`toolCall: {id, name, args}`（`id` 与 `PreToolUse` 匹配）、`stepIdx`、`error`（工具失败时非空）。注意：**不包含工具原始返回内容**。
  - `PreInvocation` / `PostInvocation`：`invocationNum`（0-indexed）、`initialNumSteps`。
  - `Stop`：`executionNum`、`terminationReason`（9 个枚举值：`NO_TOOL_CALL`、`MAX_INVOCATIONS`、`MAX_FORCED_INVOCATIONS`、`MAX_TOKEN_BUDGET_EXCEEDED`、`ERROR`、`USER_CANCELED`、`TERMINAL_STEP_TYPE`、`TERMINAL_CUSTOM_HOOK`、`INJECTED_RESPONSE`）、`error`、**`fullyIdle`**（布尔必填：`true` 表示全部后台命令与异步任务结束，`false` 表示仍有后台任务存活）、`continuationActive`。
- **关键限制**：仅支持 `type: "command"`，且**同步阻塞 Agent 循环**（默认超时 30s）；无 async hook，无 HTTP hook。被动监控脚本必须极快返回（如写本地 UDS/FIFO 后立即退出）。

#### 2. CLI `statusLine` 与 `title` 实时状态脚本
- **来源**：[Status Line Customization](https://antigravity.google/docs/cli/statusline.md)、[Terminal Title Customization](https://antigravity.google/docs/cli/title.md)、[官方 `statusline.sh`](https://github.com/google-antigravity/antigravity-cli/blob/main/examples/statusline/statusline.sh)。
- **机制**：在 `~/.gemini/antigravity-cli/settings.json` 中配置 `statusLine`（可设 `"stack_with_default": true` 避免覆盖默认状态栏）或 `title`。**每当 Agent 状态变化时**，CLI 以 `sh -c` / `cmd /c` 调用脚本并向 `stdin` 灌入最新完整 JSON 快照。限流为**至多每 300ms 一次**，单次超时 5s，连续失败 30 次后在当前会话禁用。
- **关键观测字段**：
  - 身份与路径：`conversation_id`（`session_id`）、`conversation_title`、`transcript_path`、`cwd`、`workspace: {current_dir, project_dir}`、`product: "antigravity"`、`version`、`model: {id, display_name, effort}`、`agent: {name}`、`cycle_mode`（`accept-edits` / `auto` / `plan`）。
  - **高精度运行态**：
    - `agent_state`：`idle` | `working` | `tool_use` | `reviewing` | `authenticating` | `initializing` | `error`（官方 `statusline.sh` 示例亦兼容 `thinking`）。
    - **`tool_confirmation_pending`**（bool）：当前正弹出工具确认对话框时为 `true`（否则省略）。
    - `pending_input_count`（int）：排队待投递的用户消息数。
    - `task_count`（int）：运行中的后台任务数（含后台 shell、`/schedule` 定时器、`/run-workflow`）。
    - `subagents`（array）：当前运行及已完成的子 Agent 列表，每项为 `{name, role, status: "running" | "completed"}`（**注意不含 `conversation_id`**）。
  - 附带指标：`artifact_count`、`sandbox: {enabled}`、`context_window`、`quota`、`cost`。

#### 3. Agent Client Protocol（`agy acp`）
- **来源**：[Antigravity ACP Guide](https://antigravity.google/docs/ide/extensions/acp.md)、[ACP v1 Prompt Turn](https://agentclientprotocol.com/protocol/v1/prompt-turn.md)、[ACP v1 Tool Calls](https://agentclientprotocol.com/protocol/v1/tool-calls.md)、[ACP v1 Elicitation](https://agentclientprotocol.com/protocol/v1/elicitation.md)、[ACP v1 Subagents](https://agentclientprotocol.com/protocol/v1/subagents.md)、[CLI Changelog v1.5.8–v1.5.16](https://antigravity.google/docs/changelog.md)，以及本机 `Antigravity ACP Server v1.5.22` 启动日志实测。
- **本机实测 `initialize` 能力声明（`Antigravity ACP Server v1.5.22`）**：
  ```json
  {
    "protocolVersion": 1,
    "agentCapabilities": {
      "loadSession": true,
      "promptCapabilities": { "image": true, "audio": false, "embeddedContext": true },
      "sessionCapabilities": { "resume": {}, "close": {}, "load": {}, "list": {}, "additionalDirectories": {} },
      "auth": { "logout": {} },
      "_meta": { "antigravity": { "tier": true, "systemPrompt": { "append": true } } }
    },
    "agentInfo": { "name": "Antigravity ACP Server", "version": "1.5.22" }
  }
  ```
- **核心可观测事件**：
  - `session/update` 通知：`agent_thought_chunk`、`agent_message_chunk`、`tool_call`（`status: pending|in_progress|completed|failed`、`toolCallId`、`name`、`kind`、`title`）、`tool_call_update`、`plan` / `plan_update`、`usage_update`（CLI `v1.5.8+`）、`session_info_update`、`current_mode_update`、`config_option_update`、`compaction_update`、`notice`。
  - **显式人工等待请求**（双向 JSON-RPC request，Agent 挂起等待 Client response）：
    - `session/request_permission`：工具权限审批（`allow_once` / `allow_always` / `reject_once` / `reject_always` / `cancelled`）。
    - `elicitation/create`：`mode: "form"`（对应 `ask_question` 结构化提问）或 `mode: "url"`（带外敏感/OAuth 交互，伴随 `elicitation/complete` 通知）。不支持表单的客户端回退为聊天文本。
  - **回合与后台语义（`agy acp v1.5.15–v1.5.16` 关键修复）**：
    - `session/prompt` 返回 `stopReason`（`end_turn`、`max_tokens`、`max_turn_requests`、`refusal`、`cancelled`）。
    - `v1.5.15+`：若有**非 daemon** 后台任务或子 Agent 仍在运行，`session/prompt` 回合保持开启直到其唤醒主会话并收尾；daemon 任务（如 dev server）允许回合立即结束。且回合结束后由后台任务唤醒产生的回复、工具调用和权限请求也会立即推送给客户端。
    - `v1.5.16+`：子 Agent 与 Workflow Agent 发起的权限请求与提问表单会转发给 ACP 客户端并路由回子 Agent。
    - `session/cancel` 与 `session/close` 同步终止进行中工具调用、挂起权限请求及关联子 Agent / 后台任务。

#### 4. Headless NDJSON 流（`agy -p --output-format stream-json`）
- **来源**：[Headless Mode Docs](https://antigravity.google/docs/cli/headless.md)。
- **三类事件**：
  1. `init`：`conversation_id`、`init: {cwd, tools[], permission_mode, model?, agent?, json_schema?}`（流首发射一次）。
  2. `step_update`：`conversation_id`、`step_index`、`state`（`ACTIVE` | `DONE`）、`step_type`（`user_input` | `agent_response` | `tool` | `checkpoint`）、`tool_name`、`text_delta`、`duration_seconds`、`usage`、`tool_info: {name, parameters, output, error?}`、**`subagent_info: {subagents: [{type_name, role, conversation_id, log_uri, workspace_uris}]}`**。
  3. `result`：`conversation_id`、`status`（7 个枚举值：`SUCCESS` | `ERROR` | `CANCELED` | `INTERRUPTED` | `INVALID` | `WAITING` | `RUNNING`）、`error`、`num_turns`、`duration_seconds`、`usage`、`structured_output?`。
- **注意**：Headless 模式下无交互确认弹窗，未授权工具会被策略 soft-deny 并在 `stderr` 打印提示，进程仍可能以 `exit 0` 继续完成。

#### 5. Local `ConversationService`（Connect HTTP+JSON）
- **来源**：内置 `<appDataDir>/builtin/skills/conversations/SKILL.md`、[App Changelog v2.35.0](https://antigravity.google/docs/changelog.md)，及本机 `agy acp v1.5.22` 实测。
- **端点与鉴权**：`POST http://$ANTIGRAVITY_LS_ADDRESS/product.v1.ConversationService/<Method>`，头包含 `Connect-Protocol-Version: 1` 与 `x-antigravity-csrf-token: $ANTIGRAVITY_CSRF_TOKEN`。
- **查询接口**：`ListConversations`（支持 `projectId`、`parentConversationId`、`tags`、`includeArchived`；**默认隐藏归档与子会话**）与 `GetConversation`。
- **返回结构**：
  - `id`
  - `metadata`: `{createTime, projectId, environmentId, parentConversationId, rootConversationId, tags}`
  - `annotations`: `{title, tags, archived, pinned, starred, conversationGroupId}`
  - `state`: `{summary, runState: "RUN_STATE_IDLE" | "RUN_STATE_RUNNING" | "RUN_STATE_CANCELLING", updateTime}`
- **本机实测限制**：在独立 `Antigravity ACP Server v1.5.22`（`isJetski=false`）中，尽管子 shell 环境变量存在 `ANTIGRAVITY_LS_ADDRESS` 和 `ANTIGRAVITY_CSRF_TOKEN`，调用 `POST /product.v1.ConversationService/GetConversation` 返回 **`HTTP/1.1 404 Not Found`**。结合 Changelog 可确认该 API 主要由 **Antigravity App**（`v2.35.0+`）挂载，不可假定 CLI/ACP 环境可用。

#### 6. 本机持久化资产（`<appDataDir>`）
本机只读实测（`antigravity-acp` 与 `~/.gemini/antigravity-cli`）确认目录布局高度一致：
```text
<appDataDir>/
├── conversation_summaries.db{,-wal,-shm}     # 全量会话摘要与父子拓扑索引（SQLite WAL）
├── conversations/<conv_id>.db{,-wal,-shm}    # 单会话完整 protobuf 轨迹库（SQLite WAL）
├── annotations/<conv_id>.pbtxt               # 用户注解文本 proto（如 title）
├── brain/<conv_id>/
│   ├── .system_generated/
│   │   ├── logs/
│   │   │   ├── transcript.jsonl              # 紧凑轨迹 JSONL（超长字段标记 truncated_fields）
│   │   │   ├── transcript_full.jsonl         # 完整轨迹 JSONL
│   │   │   └── chunks/{transcript,transcript_full}/00000000.jsonl
│   │   ├── steps/<step_idx>/output.txt       # 截断工具输出原文
│   │   └── swarm/plan.json                   # （可选）Swarm coordinator 写入的规划摘要
│   ├── swarm_view/view.json                  # （可选）Swarm narrator 写入的实时视图
│   └── scratch/                              # 临时文件
├── log/                                      # acp-server-<ts>-<pid>.log / cli-<ts>.log
├── cli.log -> log/cli-<ts>.log               # CLI 最新日志软链
└── settings.json
```

- **`transcript.jsonl` 实测 Schema**：
  - 每行对应一个 `step_index`（单调递增整数）：
    - 公共字段：`step_index`、`source`（`USER_EXPLICIT` | `MODEL` | `SYSTEM`）、`type`（实测观察到 `USER_INPUT`、`PLANNER_RESPONSE`、`GENERIC`、`SYSTEM_MESSAGE`、`ERROR_MESSAGE`）、`status`（`RUNNING` | `DONE` | `ERROR`）、`created_at`（RFC 3339 UTC）。
    - `PLANNER_RESPONSE` 附加：`model`、`input_tokens`、`cache_read_tokens`、`output_tokens`、`thinking`、`tool_calls: [{name, args}]`。
    - `GENERIC`（工具结果）附加：`content`、`error?`、`truncated_fields?`。
  - **关键实测陷阱**：当 `run_command` 超过 `WaitMsBeforeAsync` 转入后台任务后，`transcript.jsonl` 立刻写入一条 `type: "GENERIC", status: "RUNNING"` 记录；当后台任务最终完成后，系统追加一条新的 `type: "SYSTEM_MESSAGE", status: "DONE"` 记录，**但原先的 `GENERIC` 行不会被原地回写为 `DONE`**！此外，CLI `v1.2.4` 之前存在终端 `ERROR` 步骤漏写 bug（现已修复）。
- **`conversation_summaries.db` 实测 Schema**：
  ```sql
  CREATE TABLE `conversation_summaries` (
    `conversation_id` text PRIMARY KEY,
    `title` text NOT NULL DEFAULT "",
    `preview` text NOT NULL DEFAULT "",
    `step_count` integer NOT NULL DEFAULT 0,
    `last_modified_time` datetime NOT NULL,
    `workspace_uris` text NOT NULL,
    `status` text NOT NULL DEFAULT "",               -- 实测值: CASCADE_RUN_STATUS_IDLE / CASCADE_RUN_STATUS_RUNNING
    `source` text NOT NULL DEFAULT "",
    `project_id` text NOT NULL DEFAULT "",
    `agent_name` text NOT NULL DEFAULT "",
    `parent_conversation_id` text NOT NULL DEFAULT "",
    `nesting_depth` integer NOT NULL DEFAULT 0,
    `battle_id` text NOT NULL DEFAULT "",
    `winning_conversation_id` text NOT NULL DEFAULT "",
    `not_fully_idle` numeric NOT NULL DEFAULT false, -- 0 / 1：是否存在未完结后台任务/子Agent
    `killed` numeric NOT NULL DEFAULT false,         -- 0 / 1：是否已被终止
    `last_user_input_time` datetime NOT NULL,
    `last_user_input_step_index` integer NOT NULL DEFAULT -1,
    `app_data_dir` text NOT NULL DEFAULT "",
    `raw_summary` blob,
    `group_id` text NOT NULL DEFAULT ""
  );
  ```
- **`conversations/<id>.db` 实测 Schema**：包含 `trajectory_meta`（`trajectory_id`, `cascade_id`, `trajectory_type`, `source`）、`steps`（`idx`, `step_type` int, `status` int, `has_subtrajectory`, `metadata`/`error_details`/`permissions`/`task_details`/`render_info`/`step_payload` protobuf blobs）、`executor_metadata`、`parent_references`。因载荷为内部二进制 protobuf，不建议第三方向外强依赖解析其 blob，仅可作为内部持久化机制参考。
- **`agy conversations list`**：官方明确为**严格只读**（不修改文件与时间戳），输出 `ID`、`SIZE`、`MODIFIED`、`STATUS`（`active` 表示被另一 CLI 或 App 进程打开，否则 `idle`）、`TITLE`（来源：[CLI Managing Conversations](https://antigravity.google/docs/cli/conversations.md#listing-saved-conversations)）。

#### 7. Sidecars（`sidecar.json`）与 Python SDK
- **Sidecars**（[Sidecars Docs](https://antigravity.google/docs/sidecars.md)）：仅 **Antigravity App** 支持，位于 `~/.gemini/config/sidecars/<id>/sidecar.json` 或插件内，需在 `~/.gemini/config/config.json` 显式开启。运行数据落盘 `~/.gemini/antigravity/sidecar_data/<id>/{data,logs,events}/`。Sidecar 是托管后台进程（`command` 或 `builtin: "schedule"`），可用 `agentapi new-conversation` / `send-message` 驱动会话，但**本身不订阅全局会话事件流**；可作为 App 内常驻守护进程来承接 Hooks 推送与本地文件监听。
- **Python SDK**（[SDK Lifecycle Docs](https://antigravity.google/docs/sdk/lifecycle.md)）：提供 10 个进程内装饰器（`on_session_start`, `on_session_end`, `pre_turn`, `post_turn`, `pre_tool_call_decide`, `post_tool_call`, `on_tool_error`, `on_interaction`, `on_compaction`, `stop`）及 `response.thoughts` / `response.tool_calls` 异步迭代器。仅适用于用户自写 SDK 应用时主动接入。

---

## 二、完整运行态覆盖与盲区矩阵（Q2）

### 2.1 运行态覆盖矩阵

图例：`●` 精确原生信号 | `◐` 间接/部分推断（需组合信号） | `○` 盲区（该源不可观测）

| 运行态 | Hooks (`hooks.json`) | CLI `statusLine` | ACP v1 流 (`agy acp`) | `ConversationService` (App) | `conversation_summaries.db` + `transcript.jsonl` | 精确识别方式与备注 |
| --- | --- | --- | --- | --- | --- | --- |
| **初始化 / 认证中** | `◐` `SessionStart`（仅会话启动） | `●` `agent_state: initializing \| authenticating` | `●` `initialize` / `-32000 Auth required` | `○` | `○` | CLI 可直接读 `agent_state`；其他形态仅可见首条记录创建 |
| **会话空闲 (`idle`)** | `●` `Stop` 且 `fullyIdle: true` | `●` `agent_state: idle` 且 `task_count==0` 且无 `running` 子 Agent | `●` `session/prompt` 返回 `stopReason`（且无后台运行） | `◐` `RUN_STATE_IDLE`（不含后台细分） | `●` `status=CASCADE_RUN_STATUS_IDLE` 且 `not_fully_idle=0` | **必须校验 `fullyIdle==true` / `not_fully_idle==0`**，否则可能实为后台等待态 |
| **思考 / 模型推理 (`working: thinking`)** | `●` `PreInvocation` → `PostInvocation` | `●` `agent_state: working`（及示例 `thinking`） | `●` `agent_thought_chunk` / `agent_message_chunk` | `◐` `RUN_STATE_RUNNING` | `◐` `CASCADE_RUN_STATUS_RUNNING`；推理结束后写入 `PLANNER_RESPONSE` | `PreInvocation` 触发即精确进入推理态 |
| **工具调用执行 (`working: tool_use`)** | `●` `PreToolUse` → `PostToolUse`（按 `toolCall.id` 配对） | `●` `agent_state: tool_use` | `●` `tool_call` / `tool_call_update(in_progress -> completed)` | `◐` `RUN_STATE_RUNNING` | `◐` `PLANNER_RESPONSE.tool_calls` 写出后等待 `GENERIC` 落盘 | Hook 中无法单独排除等待审批的阻塞期（见盲区 1） |
| **等待回答 `ask_question` (`wait_input: question`)** | `◐` `PreToolUse(name=="ask_question")` → `PostToolUse` | `◐` `agent_state: tool_use` / `reviewing`（依赖具体渲染） | `●` `elicitation/create(mode="form")` | `○`（仍显示 `RUN_STATE_RUNNING`） | `◐` 尾部 `PLANNER_RESPONSE` 含 `ask_question` 且无后续 `GENERIC` | **高可靠组合**：`PreToolUse(ask_question)` 几乎 100% 等价于等待用户回答直到对应 `PostToolUse` |
| **等待权限审批 (`wait_input: permission`)** | `○` **核心盲区**（无 `PermissionRequest` 事件） | `●` **`tool_confirmation_pending: true`**（含主/子冒泡） | `●` **`session/request_permission`**（含子会话 `sessionId`） | `○`（仍显示 `RUN_STATE_RUNNING`） | `○`（审批未决时不写 JSONL） | App / IDE 中外部被动观测存在**硬盲区**；CLI 可靠依赖 `statusLine`，ACP 可靠依赖 `request_permission` |
| **等待 Artifact 评审 (`wait_input: artifact_review`)** | `◐` `PreToolUse(write_file/edit_file)` 中 `ArtifactMetadata.RequestFeedback == true` | `●` `agent_state: reviewing` | `◐` 视客户端与模式而定 | `○` | `◐` 检查 `tool_calls` 参数 `RequestFeedback: true` | 需结合 `artifactReviewPolicy`（默认 `asks-for-review`，`always-proceed` 则不等待） |
| **等待外部敏感输入（URL / `request_secret`）** | `◐` 若经宿主 MCP（如 `mcp_*_request_secret`），可由 `PreToolUse` 名称推断 | `○` | `●` `elicitation/create(mode="url")` → `elicitation/complete` | `○` | `◐` 依赖工具名启发式 | 原生 Antigravity 用 ACP URL elicitation；`request_secret` 属第三方宿主（如 T3 Code）MCP 工具 |
| **等待后台任务 / 子 Agent / 定时器 / Swarm 板 (`waiting_background`)** | `●` `Stop(fullyIdle: false)`；以及 `PreToolUse(swarm_wait)` | `●` `agent_state: idle` 且 (`task_count > 0` 或存在 `subagents[].status=="running"`) | `●` `v1.5.15+` 保持 `session/prompt` 未返回；子会话 `subagent_update(running)` | `◐` 粗粒度 `IDLE/RUNNING` | `●` `not_fully_idle == 1` | **必须作为显式运行态或子态建模**，区别于彻底完成 |
| **上下文压缩 (`compacting`)** | `○`（仅 Python SDK 有 `@hooks.on_compaction`） | `○` | `●` `compaction_update(in_progress -> completed)` | `○` | `◐` `transcript` 出现 checkpoint / 摘要步 | 仅 ACP（Client 声明 `session.compaction`）与 SDK 可精确实时观测 |
| **用户取消 / 中断 (`cancelled` / `interrupted`)** | `●` `Stop(terminationReason: "USER_CANCELED")` | `◐` 回到 `idle` | `●` `session/cancel` → `stopReason: "cancelled"` | `●` 过渡态 `RUN_STATE_CANCELLING` → `IDLE` | `◐` 回到 `IDLE`（非正常强杀会残留 `RUNNING`） | Headless `result.status` 额外区分 `CANCELED` 与 `INTERRUPTED`（SIGINT） |
| **工具级错误 vs 回合失败 / Quota 耗尽** | `●` `PostToolUse.error`（工具级）；`Stop(terminationReason: "ERROR" \| "MAX_*", error)`（回合级） | `●` `agent_state: error` + `quota` 剩余量 | `●` `tool_call_update(failed)` / JSON-RPC error / `subagent_update(idle, stopReason:"error")` | `○`（仅回落 `RUN_STATE_IDLE`） | `●` `GENERIC(status="ERROR", error)`、`ERROR_MESSAGE` 行 | **Swarm Quota 陷阱**：worker 因 quota 失败后 `swarm status` 仍报 `waiting` |
| **正常回合完成 / 会话关闭 / 被强杀** | `●` `Stop(terminationReason: "NO_TOOL_CALL", fullyIdle: true)`（**无 `SessionEnd` hook**） | `◐` `idle`（进程退出后停止回调） | `●` `stopReason: "end_turn"` / `session/close` | `◐` `RUN_STATE_IDLE` | `●` `killed == 1`（被 kill 的子 Agent）；`agy conversations list` 从 `active` 变 `idle` | `hooks.json` **无 `SessionEnd` 事件**（仅 Python SDK 有），会话关闭需依赖进程/活跃状态检测 |

---

### 2.2 五大关键盲区与组合推断规则

1. **Hook-only 下的“审批等待 vs 长耗时执行”盲区**：
   - **成因**：`hooks.json` 仅有 `PreToolUse` 与 `PostToolUse`，没有独立 `PermissionRequest` 事件。受控工具（`run_command`、`edit_file`、`write_file`、`call_mcp_tool`）在 `PreToolUse` 返回 `"allow"` 后，若命中 `Ask` 策略，会阻塞在审批 UI，期间不再发射任何 Hook，直到用户批准并执行完毕（或拒绝报错）后才触发 `PostToolUse`。
   - **组合解法**：
     - **CLI TUI**：结合 `statusLine` 的 `tool_confirmation_pending: true` 与 `agent_state: "reviewing"`，可 100% 消除该盲区。
     - **ACP 模式**：若宿主转发 `session/request_permission` 与 `elicitation/create`，可 100% 消除该盲区。
     - **App / IDE（纯被动无宿主合作）**：对 `ask_question`（及 `RequestFeedback: true` 的 Artifact 写操作）可通过 `PreToolUse` 参数精确识别为 `wait_input`；对普通受控工具，若持续超过阈值仍无 `PostToolUse`，**不可武断标为 `wait_input`**（可能是合法长编译），应保持 `working`（或标注可信度低的推断提示）。
2. **`fullyIdle: false` / `not_fully_idle: 1` 的异步挂起态**：
   - Antigravity 鼓励 Agent 启动后台命令（`run_command` 超时转 task）、异步子 Agent（`invoke_subagent`）、动态工作流（`run_workflow`）与非 daemon 定时器（`schedule`）后**主动结束当前回合**等待系统事件唤醒（见系统指令 `<messaging>` 与 [Schedule Docs](https://antigravity.google/docs/commands/schedule.md)）。
   - 此时主 Agent 触发 `Stop` hook（`terminationReason: "NO_TOOL_CALL"`），但 **`fullyIdle: false`**，同时 `conversation_summaries.db` 中 `not_fully_idle = 1`。如果协议只看 `Stop` 事件就把状态切为 `finished` / `idle`，会导致严重误报（用户以为任务结束了，其实后台子 Agent/构建正在跑，稍后会再次唤醒主会话）。
   - 注意 `IsDaemon: true`（例如 dev server 或 Swarm `@monitor` 的 `*/3 * * * *` cron）：官方文档明确说明 `IsDaemon: true` 不会阻止会话进入 `fullyIdle: true`（`<appDataDir>/builtin/skills/swarm_monitor/SKILL.md`）。
3. **`transcript.jsonl` 的 `status: "RUNNING"` 永久残留陷阱**：
   - 本机实测证实：步骤 30 的 `run_command` 在超时转入后台任务后，`transcript.jsonl` 写入 `{"step_index": 30, "type": "GENERIC", "status": "RUNNING", ...}`；即便该任务完成后系统已追加 `SYSTEM_MESSAGE` 通知并继续推进到步骤 77，第 30 行仍为 `"RUNNING"`。
   - **规则**：解析 `transcript.jsonl` 时**绝不可**扫描历史行中是否包含 `status == "RUNNING"` 来判断会话是否忙碌，而应结合末尾步骤、`SYSTEM_MESSAGE` 完成事件及 `conversation_summaries.db` 的 `status` / `not_fully_idle` 综合判定。
4. **Swarm Worker 的 Quota 耗尽静默挂起**：
   - 内置 `<appDataDir>/builtin/skills/native_swarm/SKILL.md` 明确记录：当 worker 因模型配额耗尽导致回合失败时，`swarm{action:"status"}` **依然将其状态报告为 `waiting`**，且不会在配额恢复后自动重启。被动 Monitor 必须通过该 worker 自身的 `Stop(terminationReason: "ERROR", error)` 或 `transcript.jsonl` 尾部 `ERROR_MESSAGE` 才能发现其处于失败/受阻态。
5. **非正常终止（`SIGKILL` / 终端强关 / 崩溃）无终结 Hook**：
   - 异常崩溃不会触发 `Stop` hook，且 `hooks.json` 本身没有 `SessionEnd` 事件。必须依赖第四节的 Liveness 探活兜底。

---

## 三、多 Agent 拓扑与关联标识（Q3）

Antigravity 存在 **4 类多 Agent 编排机制**（来源：[Custom Subagents](https://antigravity.google/docs/subagents.md)、[Dynamic Workflows](https://antigravity.google/docs/dynamic-workflows.md)、[Swarm](https://antigravity.google/docs/swarm.md)、[Teamwork](https://antigravity.google/docs/teamwork.md)、内置技能 `native_swarm` / `run-workflow` / `swarm_monitor` / `swarm_narrator` / `swarm_pane`）：

| 机制 | 触发工具 / 命令 | 底层实体模型 | 拓扑形态 | 原生状态集合 | 协作通信方式 |
| --- | --- | --- | --- | --- | --- |
| **Native Subagents** | `invoke_subagent`, `define_subagent`, `send_message`, `manage_subagents` | 独立子会话（独立 `conversationId`） | 树形（最大嵌套 **10 层**）+ 任意已知 ID 点对点消息 | 文档 3 态：`Running` / `Idle` / `Killed`；CLI `/agents` 4 态：`running` / `done` / `error` / `killed` | `send_message(Recipient=<convId>)` 自动唤醒 Idle 子 Agent |
| **Dynamic Workflows** | `run_workflow`（`/run-workflow`） | Python 编排脚本 + 隐藏主会话（**"main agents, not subagents"**） | 父会话 → Workflow Task → Phase 分组 → `parallel` / `pipeline` 子 Agent | UI 态：`Running` / `Idle` / `Needs approval` / `Canceled` / finished | 子 Agent 间互不可见；通过 `finish` 工具返回 JSON Schema 给 Python 脚本 |
| **Native Swarm** | `/swarm` + `swarm`, `post_message`, `read_board`, `swarm_wait` | Coordinator 会话 + 命名 Worker 独立会话（+ `narrator` / `monitor`） | 混合拓扑：创建关系为树（Worker 可 `add` helper，但 `kill` **不级联**）；通信为共享板网状/频道图 | 引擎 4 态：`working` / `waiting` / `stopped` / `killed`（UI 折叠为 Active / Standing by / Retired） | 共享有序消息板（`#seq` + channels `main`/`#<ch>`）与 `@name` / `@<group>` / `@#channel` / `@all` 唤醒 |
| **`/boost` & `/teamwork`** | `/boost`, `/teamwork` | 高层编排器，底层复用 Subagent 会话模型 | 多层角色树（`/boost`: Orchestrator→Coordinator→Workers；`/teamwork`: Sentinel→Project Orchestrator→Explorers/Workers/Critic/Challenger/Auditor/Success Auditor） | 同 Subagent 生命周期 | Subagent 消息 + 专用目录工作区 Artifact（`~/teamwork_projects/{PROJECT_NAME}`） |

---

### 3.1 Native Subagents 标识、关联与信号暴露

- **实体 ID 与元数据**：
  - 每个子 Agent 拥有全局唯一的 `conversationId`（UUID），并可带有 `TypeName`（如 `self`、`research`、`browser` 或自定义 `.agents/agents/<name>.md`）、`Role`（2–5 词角色名，如 `"Codebase Researcher"`）、`Workspace`（`inherit` | `branch` | `share`）、`Model`（`inherit` | `flash_lite` | `flash` | `pro`）。
  - 严格限制最大嵌套深度为 **10 层**（`nesting_depth` ∈ `[0, 10]`）。
- **父子关联标识来源（跨源对比）**：
  1. **`conversation_summaries.db`（最完整本机源）**：直接存储 `conversation_id`、`parent_conversation_id`、`nesting_depth`、`agent_name`、`status`、`not_fully_idle`、`killed`。
  2. **`ConversationService`（仅 App `v2.35.0+`）**：`metadata.parentConversationId` + `metadata.rootConversationId`。注意 `ListConversations` 默认过滤子会话，需按 `parentConversationId` 逐层查询展开整棵树。
  3. **父会话 `transcript.jsonl`**：`PLANNER_RESPONSE.tool_calls` 记录 `invoke_subagent` 的 `Role` / `TypeName` / `Workspace` / `Model`；对应 `GENERIC` 结果包含返回的 `conversationId`（系统指令 `<conversation_transcript>` 明确说明 `grep invoke_subagent transcript.jsonl` 即可定位子会话）。
  4. **Headless `stream-json`**：`step_update.subagent_info.subagents[]` 直接给出 `[{type_name, role, conversation_id, log_uri, workspace_uris}]`。
  5. **ACP v1（客户端声明 `subagents: {}` 时）**：父会话上的 `subagent_update`（外层 `params.sessionId` = parent，内层 `update.sessionId` = child，`title`, `description`, `cwd`, `state: {state: "running"|"requires_action"|"idle"|"unknown", stopReason?, error?}`）；跨会话通信由 `session_message`（`senderSessionId`, `recipientSessionId`）显式暴露。
  6. **CLI `statusLine`**：`subagents[]` 暴露 `{name, role, status: "running" | "completed"}`，但**缺失 `conversation_id`**，无法单独做跨源精确 ID Join（需结合 `conversation_summaries.db` 按 `agent_name`/时间关联）。
  7. **Lifecycle Hooks（核心关联缺口）**：子 Agent 独立触发全部 6 个 Hook 事件，负载携带子 Agent 自己的 `conversationId` 和 `transcriptPath`，**但公共负载中不含 `parentConversationId`**！
     - **关联解法**：监听父会话 `PreToolUse`/`PostToolUse` 的 `invoke_subagent`（或新 `conversationId` 首次触发 `SessionStart` 时查询 `conversation_summaries.db` 的 `parent_conversation_id`）即可完成秒级父子绑定。
- **状态转换与权限冒泡**：
  - `Idle` 子 Agent 被 `send_message` 唤醒后会再次触发 `PreInvocation` → `...` → `Stop`（保留上下文，**不会**再次触发 `SessionStart`）。
  - `manage_subagents(Action="kill"|"kill_all")` 或 UI/CLI 按 `K` 终止子 Agent 后，其 `killed` 置 `1`、临时 worktree 被清理、不可再唤醒，历史 `transcript.jsonl` 保留；且会级联终止其下级子线程。
  - **权限冒泡**：子 Agent 遇到需要审批的工具时，审批会冒泡到主 UI / CLI 状态栏（CLI 按 `Alt+J` 跳转、`Ctrl+K` 快速批准；ACP `v1.5.16+` 直接以子会话 `sessionId` 发出 `session/request_permission` / `elicitation/create`）。

---

### 3.2 Dynamic Workflows（`run_workflow`）拓扑与可观测边界

- **运行机制**（来源：内置 `<appDataDir>/builtin/skills/run-workflow/SKILL.md`、[Dynamic Workflows Docs](https://antigravity.google/docs/dynamic-workflows.md)）：
  - 主会话调用 `run_workflow(Script | ScriptPath, Description, Args?, Cwd?, WaitMsBeforeAsync?)`，在独立后台 `python3` 进程中执行编排脚本（环境变量/全局常量含 `CONVERSATION_ID`, `STEP_INDEX`, `WORKSPACES`）。
  - 编排原语：`phase(name)`（声明阶段）、`log(*args)`、`agent(prompt, schema, role, type_name, workspace, model)`（`await agent(...)` 一次性运行；`a = agent(...); await a(...)` 多轮持久运行直到 `del a` 或 workflow 结束）、`parallel(items, fn)`（并发，**任一失败即取消同组其他 agent**）、`pipeline(items, fn)`（串行）、`call_tool(name, **args)`（不可向用户提问，需审批且未预授则直接拒绝）、`await trajectory(...)`。
- **关键拓扑语义差异**：
  - 官方明确指出：*"Workflow agents are main agents, not subagents. They are hidden from the conversation list and reachable from the workflow step."*
  - 每个 workflow agent 独立持有对话并受权限策略约束（需要审批时会暂停等待用户在其卡片对话中批准；CLI `Alt+J` / `Ctrl+K` 与 ACP `v1.5.16+` 均支持转发其审批与提问）。
  - 停止父会话会级联停止所有运行中的 workflow agents。
- **被动可观测盲区**：
  - 父会话仅将整个 workflow 表现为一条 `run_workflow` 步骤（以及 1 个运行中后台任务：`task_count` +1、`Stop.fullyIdle == false`、`not_fully_idle == 1`）。
  - `phase(name)` 分组与 `parallel`/`pipeline` 阶段树保存在父会话 `conversations/<id>.db` 的二进制 protobuf payload 中，Hooks 与 `transcript.jsonl` **不直接暴露内部 phase 切换事件**。各 workflow agent 自身会正常触发 Hooks 与生成 `transcript.jsonl`，但其与父 `run_workflow` 步骤的归属关系需要结合 `conversation_summaries.db`（`parent_conversation_id` / 创建时间窗）关联。

---

### 3.3 Native Swarm（`/swarm`）拓扑、消息板与 4 态成员生命周期

- **来源**：工具声明 `swarm`、内置 `<appDataDir>/builtin/skills/native_swarm/SKILL.md`、`swarm_monitor/SKILL.md`、`swarm_narrator/SKILL.md`、`swarm_pane/SKILL.md`、[Swarm Docs](https://antigravity.google/docs/swarm.md)。
- **实体标识体系（双层 ID）**：
  1. **逻辑花名册名（Roster Name）**：`coordinator`（用户主会话）、命名 worker（小写 `[a-z0-9-_]`，最长 24 字符，不可为 `all` / `coordinator` / `coordinator-*`）、分片组 `<name>-1..k`（由 `add{n}` 或 `add{tasks}` 批量创建）、特殊系统角色 `narrator`（或 `narrator-N`）与 `monitor`（或 `monitor-N`）。被 `kill` 的名字永久不可复用。
  2. **底层会话 ID（`conversationId`）**：每个成员对应独立 Antigravity 会话（`workspace: "inherit" | "share" | "branch"`，可选 `fork: "<member>"|"coordinator"` 继承历史上下文）。
- **拓扑特征（创建树 + 消息板同级图）**：
  - **非级联创建树**：不仅 `coordinator` 可以 `swarm{action:"add"}`，**任意 worker 也可以 `add` 自己的 helpers**；worker 只能 `kill` 自己添加的 helpers，`coordinator` 可 `kill` 任意 worker；**关键语义：kill 某个 worker 不会级联 kill 它添加的 helpers**（与 Subagent 的级联终止不同！）。
  - **同级协作图（Peer Board Graph）**：所有成员通过共享消息板（单调递增序号 `#seq`）协作，支持 `main` 与自定义频道 `#<channel>`（`swarm{action:"channel", op:"create"|"subscribe"|"unsubscribe"|"list"|"archive"}`）。寻址与唤醒机制包括 `@name`、`@<group>`、`@#channel`、`@all`（均作为唤醒门铃）。
- **精确 4 态成员状态机**（`swarm{action:"status"}` & `read_board{status: true}`）：
  - **`working`**：成员正在执行回合（思考、调工具、等模型）。
  - **`waiting`**：成员调用 `swarm_wait{since, mentions_only}` 休眠在消息板上，零 token 消耗，等待匹配消息唤醒（`read_board{status: true}` 还可看到 `parked on`、`read #seq`、`last post #seq`）。
  - **`stopped`**：会话未加载（例如语言服务器重启后）；任何 `@name` 提及消息可自动将其复活并转为 `working`。
  - **`killed`**：永久移除并删除独立工作区（`share`/`branch`），不可复活；在 `read_board{status: true}` 中从活表剔除并计入头部统计。
  - *(注：UI 面板将 4 态折叠展示为 Active / Standing by / Retired；当成员因 Quota 耗尽失败时，引擎仍报 `waiting` 而非独立 `error` 态。)*
- **外部被动观测路径**：
  - **无公开独立 Board HTTP API**：消息板状态由 Language Server 内部托管。
  - **可观测组合信号**：
    1. **Hooks 捕获控制面**：监听各会话 `PreToolUse` / `PostToolUse` 匹配 `swarm|post_message|swarm_wait|read_board`：
       - `swarm{action:"add", name, n, tasks, fork, workspace, channels}` → 获知新成员名、工作区隔离、fork 来源及分片组；
       - `swarm{action:"kill", name}` → 获知成员永久退出；
       - `swarm{action:"model", name, model}` → 获知模型切换；
       - `post_message{channel, text}` → 提取 `@mention` 同级交互边及 `[done]` / `[stall]` 标记；
       - `swarm_wait{since, mentions_only}` → 精确标识成员进入 `waiting`（板休眠）态！
    2. **本机持久化索引**：`conversation_summaries.db` 提供成员底层 `conversation_id`、`parent_conversation_id`、`status`、`killed`。
    3. **辅助视图文件（非权威、仅作富摘要补充）**：
       - `<appDataDir>/brain/<coordinator_conv_id>/.system_generated/swarm/plan.json`（含 `goal`, `tasks: {<roster>: <desc>}`, `threads[]`）；
       - `<appDataDir>/brain/<narrator_conv_id>/swarm_view/view.json`（含 `as_of_seq`, `updated_at`, `headline`, `phase`, `attention[]` [`decision|failure|review|stuck|quota|error|fyi`], `workstreams[]` [`queued|active|blocked|review|done|failed`], `now: {<roster>: <short_status>}`）。

---

### 3.4 推荐的跨数据源多 Agent 拓扑关联策略

| 关联需求 | 首选关联键 | 降级关联方式 |
| --- | --- | --- |
| **确定会话父子关系** | `conversation_summaries.db.parent_conversation_id`（或 App `ConversationService.metadata.parentConversationId`） | 扫描父 `transcript.jsonl` 中的 `invoke_subagent` 结果 `conversationId`；或 ACP `subagent_update(outer sessionId -> update.sessionId)` |
| **将 Hook 事件绑定到父节点** | 用 Hook 提供的 `conversationId` 查 `conversation_summaries.db` 内存缓存（未命中时即时回查 SQLite） | 结合父会话 `PreToolUse/PostToolUse(invoke_subagent)` 时间窗匹配 |
| **将 Swarm Roster Name 绑定到 `conversationId`** | `coordinator` = 发出首次 `swarm{action:"add"}` 的 `conversationId`；worker 侧结合 `conversation_summaries.db` 的 `agent_name` + `parent_conversation_id` + `PreToolUse(post_message/swarm_wait)` 映射 | 读取 `plan.json` / `view.json` 校验花名册全集 |
| **区分顶层会话聚合状态** | 结合主会话 `status` + `not_fully_idle` + 全部存活子/Swarm 会话独立状态机 | 特别注意：**排除** `narrator` / `monitor`（与 `IsDaemon: true` 定时任务）对“是否仍在等待任务完成”的干扰 |

---

## 四、中途接入（Mid-stream Attach）与失联/僵尸状态兜底（Q4）

### 4.1 分形态中途接入可行性矩阵

| 形态 | 发现已有活跃会话 | 重建历史拓扑 | 重建当前运行态 | 恢复正在等待的审批/提问 | 与实时流无损衔接 |
| --- | --- | --- | --- | --- | --- |
| **Antigravity CLI（TUI）** | **可行**（`conversation_summaries.db` + `agy conversations list`） | **可行**（`parent_conversation_id` + `transcript.jsonl`） | **高保真**（下次 `statusLine` `≤300ms` 推送全量快照即自愈） | **可行**（`statusLine` 携带 `tool_confirmation_pending`） | **极佳**（`statusLine` 全量快照 + Hooks 按 `stepIdx` 衔接） |
| **Antigravity App（2.0）** | **可行**（`conversation_summaries.db`；若在 App 内部则亦可调 `ConversationService`） | **可行**（`parent_conversation_id` / `rootConversationId` + `plan.json`） | **中保真**（可还原 `IDLE`/`RUNNING`/`not_fully_idle`/`killed`） | **盲区**（无法重建已弹出的权限审批卡；仅 `ask_question` 可从 `transcript.jsonl` 尾部推断） | **良好**（Hooks 下一次事件按 `stepIdx` 衔接） |
| **Antigravity ACP（宿主集成）** | **可行**（`session/list`） | **可行**（`session/load` 重放 + `conversation_summaries.db`） | **高保真**（`v1.5.15+` 修复 `session/load` 完整历史重放） | **可行**（`v1.5.15+` 修复 `session/load` 挂载运行中会话时保留并下发活跃 permission/question prompts） | **极佳**（ACP 宿主内原生续流；外部无权限直接 attach 已有 stdio 进程） |
| **Antigravity IDE** | **可行**（`~/.gemini/antigravity-ide/conversation_summaries.db`） | **可行** | **中保真**（同 App） | **盲区**（同 App） | **良好**（同 App） |

---

### 4.2 非托管 Monitor 中途接入（Bootstrap）四步法

1. **Step 1：多根目录发现**
   - 枚举标准 `<appDataDir>`（`~/.gemini/antigravity`、`~/.gemini/antigravity-cli`、`~/.gemini/antigravity-ide`）以及用户/宿主额外配置的自定义目录（或由 Hook 首包 `transcriptPath` 自动注册新 `<appDataDir>`）。
2. **Step 2：冷启动拓扑与活跃度快照**
   - 对每个 `<appDataDir>` 以只读模式查询 `conversation_summaries.db`：
     - 拉取近期活跃或非彻底空闲会话（`status = 'CASCADE_RUN_STATUS_RUNNING' OR not_fully_idle = 1 OR last_modified_time >= now() - window`）及其整棵 `parent_conversation_id` 关联树。
     - 直接构建每个 Agent 实例的节点属性：`conversation_id`、`parent_conversation_id`、`nesting_depth`、`agent_name`、`workspace_uris`、`killed`、`not_fully_idle`、`step_count`。
   - **SQLite WAL 工程关键点（本机实测验证）**：
     - Antigravity 对 `conversation_summaries.db` 与 `conversations/<id>.db` 均开启 **WAL 模式**（伴生 `-wal` / `-shm` 文件）。
     - **严禁在需要实时快照时使用 `immutable=1`**！本机实测表明 `immutable=1` 会直接跳过未 checkpoint 的 `-wal` 帧（实测导致读取到 10 分钟前的旧 `step_count`）。
     - 正确做法：在非写限制沙箱的本机 Monitor 进程中以普通只读模式（`mode=ro`，允许 SQLite 映射 `-shm` 与读取 `-wal`）并设置合理 `busy_timeout`（如 `500ms`）读取；若受权限隔离无法写 `-shm`，可原子拷贝 `.db` + `-wal` + `-shm` 到临时目录后再只读打开。
3. **Step 3：尾部轨迹精细化补齐与水位标记**
   - 对所有非 `killed` 且处于 `RUNNING` / `not_fully_idle=1` 的会话，读取 `<appDataDir>/brain/<conversation_id>/.system_generated/logs/transcript.jsonl` 尾部若干行：
     - 记录断点水位 `(conversation_id, last_step_index, byte_offset)`。
     - 若末行是 `PLANNER_RESPONSE` 且包含 `tool_calls` 而尚无对应 `GENERIC` 结果：
       - 若 `tool_calls` 含 `ask_question` → 初始状态置为 `wait_input (question)`；
       - 若含 `swarm_wait` → 初始状态置为 `waiting_background (swarm_board)`；
       - 否则置为 `working (tool_use)`（并标记 `approval_visibility: unknown`，待 `statusLine` 或 `PostToolUse` 收敛）。
     - 若存在 `brain/<id>/.system_generated/swarm/plan.json` 或 `swarm_view/view.json`，补充读取以恢复 Swarm 花名册与分组摘要。
4. **Step 4：实时流合流与幂等去重**
   - 启动 `transcript.jsonl` 文件尾随（基于 `byte_offset` + `step_index`）并接收本机转发的 Hooks / `statusLine` 事件。
   - **幂等去重键**：
     - 工具调用事件：`(conversation_id, step_idx, tool_call_id, phase[pre|post])`；
     - 轨迹步骤事件：`(conversation_id, step_index, type, status)`（忽略 `step_index <= snapshot_last_step_index` 的重复回放，但允许同 `step_index` 从 `RUNNING` → `DONE/ERROR` 推进）；
     - `statusLine` 快照：单调时间戳覆盖当前瞬时态（因其天然是全量状态投影）。

---

### 4.3 失联与僵尸状态兜底（Liveness / Stale Detection）

在非托管约束下，必须解决“进程崩溃 / 终端强杀 / `SIGKILL` 导致数据库与内存状态永久卡在 `working`”的问题，同时**不能误杀合法长耗时或后台等待会话**：

| 探测机制 | 数据来源 | 判定逻辑 | 适用场景与防误杀要点 |
| --- | --- | --- | --- |
| **1. 官方活跃会话查询** | `agy conversations list`（只读） | 若 Monitor 中某会话为 `working`/`wait_input`，但 `agy conversations list` 显示其 `STATUS` 从 `active` 变为 `idle`（或不再活跃） | 适用于 CLI / App；官方严格只读且零侵入，可作为低频（如每 15–30s）权威核验 |
| **2. PID / 进程表探活** | `acp-server-<ts>-<pid>.log` 文件名及首行 PID；或本机进程扫描（`agy` / Antigravity LS） | `kill -0 <pid>` 失败（`ESRCH`）→ 该 ACP Server 承载的会话立即从活跃态降级为 `disconnected / stale` | 精确、无延迟、零误杀；特别适合 ACP 模式 |
| **3. WAL / Transcript 活跃度 + 租约超时** | `conversation_summaries.db-wal`、`conversations/<id>.db-wal`、`transcript.jsonl` 的 `mtime` + 最近 Hook / `statusLine` 时间戳 | 仅当 **同时满足**：(a) 超过宽限期无任何事件与文件更新，**且** (b) 对应进程已不在或 `agy conversations list` 为 `idle` → 标为 `stale / crashed` | **严禁仅凭静默时间直接判死**！Antigravity 中长编译、`schedule` 定时器、`swarm_wait` 休眠与人工审批均可能合法静默 10–60 分钟以上 |
| **4. Swarm 停滞（Stall）区分** | 监控 `@monitor` 在 board 发布的 `[stall]` 消息或所有非 `monitor/narrator` 成员同时 `waiting`/`stopped` 且无 `[done]` | 记为 Swarm 级别 `stalled` / `attention_required`，而非进程崩溃 | 与“进程僵死”完全不同：此时成员均存活但逻辑死锁或 Quota 耗尽 |

---

## 五、对 `agent-monitor` 协议设计的直接启示

对照 Map Issue #1 的初始状态机假设（`idle -> working -> wait input -> finished`）与架构约束，Antigravity 的一手事实给出了 5 条必须纳入协议设计的硬约束：

1. **状态机必须区分 `idle`（彻底空闲）与 `waiting_background`（等待异步后台/子 Agent/消息板）**：
   - Antigravity 的 `Stop.fullyIdle == false`、`conversation_summaries.db.not_fully_idle == 1`、`swarm_wait` 以及 `schedule` 定时器证明，单 Agent 回合结束后经常处于“等待外部异步事件唤醒”而非“任务彻底结束”。若强行折叠进 `idle` 或 `finished`，顶层聚合状态会产生大量假完成误报。
2. **`wait_input` 需细分原因并允许“部分可观测 / 不确定度”标记**：
   - 至少存在 4 类人工阻塞：`permission_approval`、`question`（`ask_question` / ACP `form`）、`artifact_review`（`RequestFeedback`）、`external_auth_or_secret`（ACP `url` / 宿主 MCP）。
   - 在 App/IDE 纯 Hook 模式下 `permission_approval` 存在客观盲区，协议应支持声明当前 Adapter 的能力位（如 `can_observe_permission_wait: bool`），避免消费端误以为无 `wait_input` 事件即代表无需人工介入。
3. **错误与取消需要独立终态或终结原因（`termination_reason`）**：
   - Hooks `Stop.terminationReason`（`USER_CANCELED` / `ERROR` / `MAX_INVOCATIONS` / `MAX_TOKEN_BUDGET_EXCEEDED`）、Headless `result.status`（`CANCELED` / `INTERRUPTED` / `ERROR`）与 ACP `stopReason`（`cancelled` / `max_tokens` / `refusal`）均清晰区分正常完成、人工中断与异常失败；另外 `killed`（被永久销毁）与 `stale/disconnected`（失联兜底）需要独立表达。
4. **多 Agent 拓扑需同时支持“父子派生边”与“同级协作边”，且支持非级联销毁与辅助角色标记**：
   - Subagent 与 Workflow 是树形派生（且 Workflow agent 是隐藏主会话），Swarm 则叠加了共享消息板（channels + `@mention` 同级边）、4 态成员（含可复活的 `stopped`）、非级联 `kill`，以及 `narrator` / `monitor` 这类“常驻但不代表业务仍在忙碌”的辅助角色（顶层聚合状态计算必须允许忽略辅助/daemon 角色）。
5. **推荐的 `agy` Adapter 分层落地策略**：
   - **L0（零配置冷启动与兜底）**：只读 `conversation_summaries.db`（WAL 模式）+ `transcript.jsonl` 尾部监听 + `agy conversations list` / PID 探活。
   - **L1（跨形态通用实时推送）**：在 `~/.gemini/config/hooks.json` 注册极轻量非阻塞观测 Hook（覆盖全部 6 事件，对 `PreToolUse` 立即输出 `{"decision":"allow"}` 并异步将事件写入本机转发通道）。
   - **L2（形态专属高精度增强）**：
     - CLI TUI：接入 `statusLine`（`stack_with_default: true`）或 `title` 补齐 `tool_confirmation_pending` 与实时 `agent_state`；
     - ACP 宿主（如 T3 Code / 编辑器插件）：宿主侧直接将 ACP `session/update`、`session/request_permission`、`elicitation/create`、`subagent_update` 翻译并转发到 `agent-monitor`。

---

## 六、一手参考来源索引

1. **Google Antigravity 官方文档（`https://antigravity.google/llms.txt` 索引）**：
   - Hooks 规范：`https://antigravity.google/docs/hooks.md`
   - CLI Status Line 规范：`https://antigravity.google/docs/cli/statusline.md`
   - CLI Terminal Title 规范：`https://antigravity.google/docs/cli/title.md`
   - CLI Headless / Stream-JSON 规范：`https://antigravity.google/docs/cli/headless.md`
   - CLI Reference（命令、参数、`settings.json`）：`https://antigravity.google/docs/cli/reference.md`
   - CLI Managing Conversations（`agy conversations list/clean/compact`）：`https://antigravity.google/docs/cli/conversations.md`
   - CLI ACP & 编辑器集成：`https://antigravity.google/docs/cli/acp.md`、`https://antigravity.google/docs/ide/extensions/acp.md`
   - CLI Agents 面板与 Schedule：`https://antigravity.google/docs/cli/commands/agents.md`、`https://antigravity.google/docs/commands/schedule.md`
   - Sidecars & Automations：`https://antigravity.google/docs/sidecars.md`
   - Custom Subagents：`https://antigravity.google/docs/subagents.md`
   - Dynamic Workflows（`/run-workflow`）：`https://antigravity.google/docs/dynamic-workflows.md`
   - Swarm（`/swarm`）：`https://antigravity.google/docs/swarm.md`
   - Teamwork（`/teamwork`）：`https://antigravity.google/docs/teamwork.md`
   - Permissions & Sandbox：`https://antigravity.google/docs/permissions.md`
   - Remote Control：`https://antigravity.google/docs/remote-control.md`
   - Python SDK Lifecycle & Subagents：`https://antigravity.google/docs/sdk/lifecycle.md`、`https://antigravity.google/docs/sdk/subagents.md`
   - 官方 Changelog（覆盖 App v2.31–v2.38、CLI v1.0–v1.5.16、SDK v0.1.x）：`https://antigravity.google/docs/changelog.md`
   - 官方 CLI Statusline 示例脚本：`https://github.com/google-antigravity/antigravity-cli/blob/main/examples/statusline/statusline.sh`
2. **Antigravity 内置技能规范（第一方运行时内置文档）**：
   - `builtin/skills/conversations/SKILL.md`（`product.v1.ConversationService` Connect HTTP+JSON 契约）
   - `builtin/skills/agy-customizations/docs/hooks.md` & `plugins.md`（Hooks / Plugins 加载优先级与 protojson 契约）
   - `builtin/skills/run-workflow/SKILL.md`（`run_workflow` Python 原语与隐藏主会话语义）
   - `builtin/skills/native_swarm/SKILL.md`、`swarm_monitor/SKILL.md`、`swarm_narrator/SKILL.md`、`swarm_pane/SKILL.md`（Swarm 4 态、消息板、频道、停滞监控与 `plan.json` / `view.json` Schema）
   - `builtin/skills/automation/SKILL.md`（`sidecar.json` 定时自动化与 `agentapi`）
3. **Agent Client Protocol（ACP v1）官方规范**：
   - Prompt Turn & Stop Reasons：`https://agentclientprotocol.com/protocol/v1/prompt-turn.md`
   - Tool Calls & Permissions：`https://agentclientprotocol.com/protocol/v1/tool-calls.md`
   - Elicitation（Form / URL）：`https://agentclientprotocol.com/protocol/v1/elicitation.md`
   - Subagents（`subagent_update` & `session_message`）：`https://agentclientprotocol.com/protocol/v1/subagents.md`
   - Session Setup（`load` / `resume`）& Cancellation：`https://agentclientprotocol.com/protocol/v1/session-setup.md`、`https://agentclientprotocol.com/protocol/v1/cancellation.md`
4. **本机只读实测验证（2026-12-04，已脱敏）**：
   - `Antigravity ACP Server v1.5.22`：`initialize` 能力声明、`acp-server-<ts>-<pid>.log` 格式、`ConversationService/GetConversation` 返回 `HTTP 404` 验证；
   - `<appDataDir>/conversation_summaries.db`、`conversations/<id>.db` SQLite WAL Schema 与 `immutable=1` 读法差异实测；
   - `<appDataDir>/brain/<id>/.system_generated/logs/transcript.jsonl` 字段结构与后台任务 `status: "RUNNING"` 不原地回写行为实测。
