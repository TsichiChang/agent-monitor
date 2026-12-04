# Claude Code (`claude`) 可观测信号与多 Agent 生命周期调研

- **关联工单**：`TsichiChang/agent-monitor#2`（Map：`#1`）
- **调研范围**：非托管、单向只读被动观测前提下的 Claude Code 一手信号源、运行态覆盖矩阵、多 Agent 拓扑与关联标识、中途接入（Mid-stream Attach）快照重建及 Liveness/Stale 探活机制
- **基准版本与一手依据**：
  - 官方文档（`code.claude.com/docs/en/`）：[Hooks reference](https://code.claude.com/docs/en/hooks.md)、[Create custom subagents](https://code.claude.com/docs/en/sub-agents.md)、[Orchestrate teams of Claude Code sessions](https://code.claude.com/docs/en/agent-teams.md)、[Manage multiple agents with agent view](https://code.claude.com/docs/en/agent-view.md)、[Manage sessions](https://code.claude.com/docs/en/sessions.md)、[Explore the .claude directory](https://code.claude.com/docs/en/claude-directory.md)、[Monitoring (OpenTelemetry)](https://code.claude.com/docs/en/monitoring-usage.md)、[Customize your status line](https://code.claude.com/docs/en/statusline.md)、[Message your other Claude Code sessions](https://code.claude.com/docs/en/cross-session-messaging.md)、[Tools reference](https://code.claude.com/docs/en/tools-reference.md)、[Run agents in parallel](https://code.claude.com/docs/en/agents.md)、[Mods events & reference](https://code.claude.com/docs/en/plugins/mods/events.md)
  - 一手官方类型声明：[anthropics/claude-code `mods/types/claude-code.d.ts`](https://github.com/anthropics/claude-code/blob/main/mods/types/claude-code.d.ts)
  - 本机实测验证：`claude --version` 实测版本 `2.1.336 (Claude Code)`，只读检查 `claude --help`、`claude agents --json --all` 输出结构及 `~/.claude/` 目录与 JSONL Schema（不含任何个人 Prompt、Token、密钥或 PII）

---

## 核心结论摘要

1. **没有单一信号源能同时做到“零盲区 + 实时推送 + 冷启动可重建”**。Claude Code 必须采用**双通道融合架构**：
   - **实时推模式主干**：Settings **Hooks**（34 个生命周期事件，支持 `command` / `http` / `mcp_tool` / `prompt` / `agent` 五类处理器；`command` 可设 `async: true` 零阻塞推送，或直接用 `http` Hook 推送到本机转发端点）。
   - **冷启动快照与盲区兜底**：官方支持的 **`claude agents --json --all`** CLI 接口（聚合交互式与后台会话，直接输出内部 `status: busy|waiting|idle`、`waitingFor` 及后台 `state: working|blocked|done|failed|stopped`）+ **`~/.claude/sessions/<pid>.json`** 状态注册文件 + **Transcript JSONL**（主会话与 `subagents/agent-<id>.{jsonl,meta.json}`）+ OS PID/UDS 探活。
2. **三大关键原生盲区必须重点防范**：
   - **用户中断（`Esc` / `Ctrl-C`）**：标准 Hooks 中 `Stop` **不触发**，取消运行中的工具**不触发** `PostToolUseFailure`，`Esc` 还会立即中止未完成的 `PostToolUse` Hook。仅能通过 `sessions/<pid>.json`（`busy -> idle`）、`claude agents --json` 轮询或 Transcript 补齐（若安装进程内 Plugin Mod，则 `session.stop` 是唯一实时推送信号）。
   - **思考与流式输出 / 重试中**：标准 Hooks 无 `ThinkingStart`/`ModelRequestStart`；`MessageDisplay` 仅在文本行流式渲染时触发（不含 `thinking` 块或纯 `tool_use` 响应）；限流/529 **重试期间**不触发 `StopFailure`（仅在重试耗尽回合失败后触发），重试进度只能从 Transcript 的 `system(subtype="api_error")` 或 OTel `claude_code.api_error` 获取。
   - **进程强杀/崩溃（SIGKILL / OOM / 终端关闭）**：`SessionEnd` 不触发，且 `~/.claude/sessions/<pid>.json` 会残留在磁盘直到下次启动清理，必须依赖 PID + `procStart` 指纹及 UDS 套接字探活。
3. **多 Agent 关联存在“层级扁平化”与“字段分裂”**：
   - 标准 Hooks 携带 `session_id` + `agent_id` + `agent_type`，但**不携带 `parent_agent_id`**（仅 OTel Spans/Events 和 Plugin Mods 提供 `parent_agent_id`）。对于嵌套子代理（默认最大深度 3 层），需借助 `PreToolUse(Agent)`/`PostToolUse(Agent)` 的 `tool_use_id` 与 `subagents/agent-<id>.meta.json`（含 `toolUseId`、`spawnDepth`、`finished`）完成父子关联。
   - Agent Teams（实验特性）存在 **In-process**（共享主进程 PID 与 `session_id`，每次收消息触发 `SubagentStart`，结束触发 `TeammateIdle`）与 **Split-pane**（tmux/iTerm2 独立进程，各自拥有 PID 与 `sessions/<pid>.json`，通过 `~/.claude/teams/session-<sid[:8]>/config.json` 与 `inboxes/*.json` 关联）两套完全不同的进程拓扑。
4. **中途接入（Mid-stream Attach）整体可行，但存在确定性边界**：
   - 借助 `claude agents --json --all` + `~/.claude/sessions/<pid>.json`，可**确定性**重建所有存活交互式/后台会话的粗粒度运行态（`busy` / `waiting` + `waitingFor` / `idle` / `done` / `failed` / `stopped`）与 `pid`/`sessionId`/`cwd`。
   - 结合 `subagents/agent-*.meta.json`（`finished` 字段）、主 Transcript `turn_duration`（`pendingBackgroundAgentCount`）和 `teams/session-<sid[:8]>/config.json`，可**较好地**重建活跃子代理与团队拓扑；但因 Transcript **异步落盘延迟**、`--no-session-persistence` / `CLAUDE_CODE_SKIP_PROMPT_HISTORY` 禁用落盘以及崩溃残留 `meta.json` 缺少 `finished: true`，瞬态工具执行中状态与深层嵌套父子边在冷启动瞬间存在一定启发式不确定性。

---

## 问题 1：可用信号源清单、Schema 与推/拉特性

Claude Code 面向外部被动观测共暴露 **6 类一手信号源**（按官方稳定性与推荐优先级排序）。

### 1.1 总览对比矩阵

| 信号源 | 传输模式 | 实时性 | 官方契约稳定性 | 适用场景与核心价值 | 主要限制 / 关闭条件 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **1. Settings Hooks**（`command` / `http` / `mcp_tool`） | **推模式（Push）**（stdin JSON 或 HTTP POST） | 毫秒级（事件驱动） | **稳定（一等官方契约）** | 主干实时状态迁移、工具/权限/子代理/团队/压缩事件 | `claude --bare` 跳过用户与插件 Hooks；交互式未信任目录前挂起；无中断/思考/重试中事件 |
| **2. `claude agents --json [--all]` CLI** | **拉模式（Pull / 轮询快照）** | 取决于轮询间隔（进程启停开销约数百 ms） | **稳定（官方明确推荐给外部脚本）** | 中途接入冷启动快照、交互式 + 后台会话统一状态（含 `waitingFor`） | 每次调用需拉起 CLI 子进程；不单独列出进程内 Subagents / In-process Teammates |
| **3. 本地状态与注册文件**（`~/.claude/sessions/<pid>.json`、`jobs/`、`teams/`、`tasks/`） | **拉模式 / 文件监听（FS Watch + Poll）** | 毫秒~秒级（随状态变更更新） | **内部实现（不稳定，文档明确提示不要依赖 `jobs/` 文件结构）** | 低开销读取 `pid`/`procStart`/`status`/`statusUpdatedAt`/`messagingSocketPath`、发现 Agent Teams 拓扑与邮箱 | 字段可能随版本变化；`sessions/<pid>.json` 崩溃时会残留；`jobs/` 文档明确标注非稳定接口 |
| **4. Transcript JSONL**（`projects/<proj>/<sid>.jsonl` 与 `subagents/agent-<id>.{jsonl,meta.json}`） | **拉模式 / Tail（增量追尾）** | 异步落盘（官方文档明确提示可能滞后于内存状态） | **内部格式（不稳定，文档明确提示版本间可变更）** | 补充重试（`api_error`）、回合耗时（`turn_duration` 含 `pendingBackgroundAgentCount`）、子代理元数据（`toolUseId`/`spawnDepth`/`finished`） | 异步写入滞后；`CLAUDE_CODE_SKIP_PROMPT_HISTORY=1` 或 `claude -p --no-session-persistence` 时不写入 |
| **5. 辅助推流：OpenTelemetry（OTel）与 `statusLine`** | **推模式（OTel 批量推送；statusLine 300ms 防抖 stdin 推送）** | OTel 默认 5s 批次（可调至 1s）；statusLine 300ms 防抖 | **稳定（OTel Logs/Metrics 稳定，Traces 为 Beta；statusLine 稳定）** | OTel 唯一暴露 `parent_agent_id`、`api_error` 重试与 `tool.blocked_on_user` 事后耗时；`statusLine` 推送上下文/模型/PR/worktree | OTel 需用户开启 `CLAUDE_CODE_ENABLE_TELEMETRY=1` 且项目 `.claude/settings.json` 不能开启；`statusLine` 仅在助理消息/压缩/权限模式切换等节点触发，空闲静默 |
| **6. 进程内 Plugin Mods**（`hooks/register.js`） | **进程内同步/异步回调（In-process Push）** | 零进程开销、微秒级 | **官方扩展机制（类型见 `claude-code.d.ts`）** | 唯一可实时捕获 `session.state`、`session.stop`（用户中断）、`turn.step`（流式思考/文本/工具参数）、`agent.spawn`/`agent.report` | 需以 Claude Code Plugin 形式安装，受组织 `built-in guard` 策略限制，且超出纯外部“无侵入”边界 |

> 一手来源：[Hooks reference](https://code.claude.com/docs/en/hooks.md)、[Agent view (`claude agents --json`)](https://code.claude.com/docs/en/agent-view.md)、[Sessions (`Where transcripts are stored`)](https://code.claude.com/docs/en/sessions.md)、[Explore `.claude` directory](https://code.claude.com/docs/en/claude-directory.md)、[Monitoring (OTel)](https://code.claude.com/docs/en/monitoring-usage.md)、[Status line](https://code.claude.com/docs/en/statusline.md)、[Mods reference](https://code.claude.com/docs/en/plugins/mods/reference.md)。

---

### 1.2 信号源一：Settings Hooks 全集与 Schema（34 个事件）

Claude Code 在终端 CLI、IDE 扩展、Desktop App 及云端会话中触发同一套 Hook 事件（[Hooks reference](https://code.claude.com/docs/en/hooks.md)）。

#### 处理器类型与关键机制
- **5 种处理器**：`command`（stdin 接收 JSON）、`http`（POST JSON 到指定 URL，`Content-Type: application/json`）、`mcp_tool`、`prompt`（单轮 LLM 评估）、`agent`（实验性，多轮工具验证）。
- **被动观测推荐方式**：
  - `type: "http"` 直接 POST 至本机 `agent-monitor` 转发端点（免去每次事件 fork shell 进程开销，但需注意 `SessionStart` 仅支持 `command` 和 `mcp_tool`，不支持 `http`；`Setup` 仅支持 `command`）。
  - 或 `type: "command"` 搭配 `"async": true`（后台非阻塞执行，不拖慢 Claude Code，且官方不对 `async: true` 强制超时；但 `claude -p` 退出时会杀掉仍在运行的 async hook）。
- **重要前置条件与跳过边界**：
  - **Workspace Trust**：交互式会话在用户确认目录信任弹窗前，会**暂扣所有 settings 文件中的 Hooks**（包括 `~/.claude/settings.json`）；`-p` / Agent SDK 默认视为已信任。
  - **`--bare` 模式**：跳过用户/项目/本地 settings 与已安装插件的 Hooks（仅内置与组织 managed plugins 生效）。
  - **企业管控**：`allowManagedHooksOnly` 会屏蔽非 managed 的用户/项目/插件 Hooks；`allowedHttpHookUrls` 会限制 `http` Hook 目标地址。
  - **环境变量注入**：Hook 子进程继承父环境，但 Claude Code 会剥离 `OTEL_*`；若开启跨会话消息，会向所有 Hook（含 `SessionStart`）注入 `CLAUDE_CODE_MESSAGING_SOCKET` 与 `CLAUDE_CODE_MESSAGING_TOKEN`。

#### 公共输入字段（Common Input Fields）
所有 Hook 事件均在基础 JSON 中携带以下公共字段（视事件类型部分可选，[Hooks reference §Common input fields](https://code.claude.com/docs/en/hooks.md)）：

| 字段 | 类型 | 说明与关联价值 |
| :--- | :--- | :--- |
| `session_id` | `string` | 当前会话唯一 UUID（跨整个会话稳定，`/clear` 后生成新 ID） |
| `prompt_id` | `string` | 当前处理中的用户 Prompt UUID，与 OTel `prompt.id` 严格一致；首次用户输入前不存在 |
| `transcript_path` | `string` | 主会话 Transcript JSONL 绝对路径（**官方警告：异步写入，Hook 触发时可能滞后于内存状态**） |
| `cwd` | `string` | Hook 触发时的当前工作目录 |
| `scratchpad_dir` | `string?` | 会话临时工作目录路径（v2.1.257+，非 claude.ai/非第一方 API 时缺失） |
| `permission_mode` | `string?` | `"default"`（Manual 模式也报 `"default"`）、`"plan"`、`"acceptEdits"`、`"auto"`、`"dontAsk"`、`"bypassPermissions"` |
| `effort` | `{ level: string }?` | 当前生效推理深度（`low`/`medium`/`high`/`xhigh`/`max`），含子代理或 skill 覆盖 |
| `hook_event_name` | `string` | 触发的事件名 |
| `agent_id` | `string?` | **多 Agent 核心标识**：Hook 在子代理或 In-process Teammate 内触发时存在；主会话中缺省 |
| `agent_type` | `string?` | 子代理类型名（如 `"Explore"`、`"general-purpose"`、自定义名或插件命名空间 `"my-plugin:reviewer"`）或 `--agent` 值；子代理内优先报子代理类型 |

#### 全部 34 个 Hook 事件清单与事件特有字段

| 分类 | 事件名 | Matcher 过滤字段 | 关键特有输入字段 | 支持 `http` | 观测价值与边界说明 |
| :--- | :--- | :--- | :--- | :---: | :--- |
| **会话生命周期** | `SessionStart` | `source`（`startup`\|`resume`\|`clear`\|`compact`\|`fork`） | `source`, `model?`, `agent_type?`, `session_title?`,（resume/fork v2.1.251+ 含 `seconds_since_last_response`, `context_tokens`, `prompt_cache_likely_expired`, `estimated_cache_write_usd`） | 否（仅 `command`/`mcp_tool`） | 会话启动/恢复/清空/压缩后/分叉锚点；唯一可能带初始 `model` 的 Hook |
| | `Setup` | `trigger`（`init`\|`maintenance`） | `trigger` | 否（仅 `command`） | 仅 `--init-only` 或 `-p --init`/`--maintenance` 触发 |
| | `SessionEnd` | `reason`（`clear`\|`resume`\|`logout`\|`prompt_input_exit`\|`other`） | `reason` | 是 | 正常退出触发，共享默认 **1.5s** 超时预算（最高 60s）；**崩溃/SIGKILL 不触发** |
| **回合与流式** | `UserPromptSubmit` | 无 | `prompt`, `session_title?` | 是 | **进入 `working` 的核心信号**；除用户输入外，也对定时任务(`/loop`)、**后台子代理回传通知**、**跨会话消息**触发 |
| | `UserPromptExpansion` | `command_name` | `expansion_type`（`slash_command`\|`mcp_prompt`）, `command_name`, `command_args`, `command_source`, `prompt` | 是 | 用户直接键入 `/skill` 展开前触发（补齐 `PreToolUse(Skill)` 盲区） |
| | `MessageDisplay` | 无 | `turn_id`, `message_id`（非 API `msg_` ID）, `index`, `final`, `delta` | 是 | **流式文本展示信号**（仅限助理可见文本行，纯工具调用或 `thinking` 不触发；`-p`/SDK 模式仅整条完成后发 1 次） |
| | `Stop` | 无 | `stop_hook_active`, `last_assistant_message`, **`background_tasks[]`**, **`session_crons[]`** | 是 | 主 Agent 正常回合结束；**用户中断不触发**，API 失败改发 `StopFailure`；可通过 `background_tasks` 区分“完全空闲”与“等待后台任务唤醒” |
| | `StopFailure` | `error`（11 种枚举） | `error`（`rate_limit`\|`authentication_failed`\|`oauth_org_not_allowed`\|`account_on_hold`\|`billing_error`\|`invalid_request`\|`model_not_found`\|`server_error`\|`max_output_tokens`\|`cloud_credential_error`\|`unknown`）, `error_details?`, `last_assistant_message?` | 是 | 回合因 API 错误终止（HTTP 529 归入 `server_error`）；仅在重试耗尽后触发 |
| **工具与权限** | `PreToolUse` | `tool_name`（含 `mcp__<srv>__<tool>`） | `tool_name`, `tool_input`, `tool_use_id`, `mcp_server?`（v2.1.274+） | 是 | 工具调用前（不含 `EndConversation`、`@` 文件引用、Skill 注入 shell 命令及参数 schema 校验失败）；匹配 `AskUserQuestion`/`ExitPlanMode` 可立即感知提问/计划审批阻塞 |
| | `PreSkillShellCommand` | `tool_name`（`Bash`\|`PowerShell`） | `tool_name`, `tool_input.command`, `tool_use_id`, `command_name`, `command_source`, `invoked_by` | 是 | v2.1.332+，Skill 加载时的 `` !`cmd` `` 注入命令执行前触发 |
| | `PermissionRequest` | `tool_name` | `tool_name`, `tool_input`, `mcp_server?`, `permission_suggestions?`（**无 `tool_use_id`**） | 是 | **即时权限阻塞信号**（0 延迟）；**不覆盖沙盒网络请求审批**（需用 `Notification(permission_prompt)`）；子代理需审批时亦携带 `agent_id` 触发 |
| | `PermissionDenied` | `tool_name` | `tool_name`, `tool_input`, `tool_use_id`, `reason` | 是 | Auto mode 分类器拒绝工具调用时触发（不覆盖用户手动点拒或 `deny` 规则拒绝） |
| | `PostToolUse` | `tool_name` | `tool_name`, `tool_input`, `tool_response`, `tool_use_id`, `duration_ms?` | 是 | 工具成功后触发；`Agent` 工具的 `tool_response.status` 区分 `"completed"`（前台）与 `"async_launched"`（后台），并携带 `agentId`；`Esc` 中断时会取消未完成的 Hook |
| | `PostToolUseFailure` | `tool_name` | `tool_name`, `tool_input`, `tool_use_id`, `error`, `is_interrupt?`, `duration_ms?` | 是 | 已开始执行的工具失败后触发；**手动取消运行中的工具不触发此事件**，权限拒绝和 schema 校验失败亦不触发 |
| | `PostToolBatch` | 无 | `tool_calls[]`（每项含 `tool_name`, `tool_input`, `tool_use_id`, `tool_response`） | 是 | 一批并行工具全部结束、下次模型请求发出前触发一次 |
| **交互与通知** | `Notification` | `notification_type`（14 种枚举） | `message`, `title?`, `notification_type` | 是 | 关键类型：`permission_prompt`（**延迟 ~6s**，覆盖沙盒网络请求）、`idle_prompt`（**延迟 ~60s**，无后台代理运行且非限流等待时）、`elicitation_dialog`/`elicitation_url_dialog`（**延迟 ~6s**）、`elicitation_complete`/`elicitation_response`、`agent_needs_input`/`agent_completed`（Agent View 打开时，或 teammate 终端设置/auto mode 计费提示）、`quota_auto_resume_fired`/`stale`/`disabled`（v2.1.234+）、`auth_success`/`auth_storage_failure`、`plugin_notification` |
| | `Elicitation` | `mcp_server_name` | `mcp_server_name`, `message`, `mode?`（`form`\|`url`）, `url?`, `elicitation_id?`, `requested_schema?` | 是 | MCP Server 请求用户表单/URL 认证时立即触发（进入 `wait input`） |
| | `ElicitationResult` | `mcp_server_name` | `mcp_server_name`, `action`（`accept`\|`decline`\|`cancel`）, `mode?`, `elicitation_id?`, `content?` | 是 | 用户响应 MCP Elicitation 后触发（退出 `wait input`） |
| **多 Agent 与任务** | `SubagentStart` | `agent_type` | `agent_id`, `agent_type` | 是 | Subagent 派生、恢复，以及 **In-process Teammate 每次处理新消息**时触发；内置 `web-fetch` 子代理仅触发 managed settings 中的 Hook |
| | `SubagentStop` | `agent_type` | `stop_hook_active`, `agent_id`, `agent_type`, `agent_transcript_path`, `last_assistant_message`, `background_tasks[]`, `session_crons[]`（后两项为父会话作用域） | 是 | 子代理结束响应；**注意：内部代理（prompt suggestions、`/btw`）也会触发，此时 `agent_type` 可能为空字符串 `""`** |
| | `TeammateIdle` | 无 | `teammate_name`, `team_name`（已废弃）, `agent_id?`（v2.1.290+，仅 In-process Teammate） | 是 | Agent Team 成员回合结束即将进入空闲时触发 |
| | `TaskCreated` | 无 | `task_id`, `task_subject`, `task_description?`, `teammate_name?`, `team_name`（已废弃）, `agent_id?`（v2.1.290+） | 是 | `TaskCreate` 创建共享任务时触发 |
| | `TaskCompleted` | 无 | `task_id`, `task_subject`, `task_description?`, `teammate_name?`, `team_name`（已废弃）, `agent_id?`（v2.1.290+） | 是 | `TaskUpdate` 标完成或 Teammate 带进行中任务结束回合时触发 |
| **上下文与环境变更** | `PreCompact` | `trigger`（`manual`\|`auto`） | `trigger`, `custom_instructions` | 是 | 上下文压缩开始前触发（含自动压缩与 idle compaction） |
| | `PostCompact` | `trigger`（`manual`\|`auto`） | `trigger`, `compact_summary` | 是 | 上下文压缩完成后触发 |
| | `PreModelSwitch` | 目标模型规范名 | `from_model`, `to_model`, `requested_model`, `source`, `context_tokens`, `prompt_cache_warm`, `cache_ttl`, `estimated_cache_write_usd`, `pricing` | 是 | v2.1.251+，用户/客户端请求切换模型前触发（不含自动回退） |
| | `PostModelSwitch` | 目标模型规范名 | 同上，追加 `source: "auto" \| "resume"` | 是 | v2.1.251+，模型实际变更后触发（含自动回退与恢复） |
| | `InstructionsLoaded` | `load_reason` | `file_path`, `memory_type`, `load_reason`, `globs?`, `trigger_file_path?`, `parent_file_path?` | 是 | 异步观测 `CLAUDE.md`/`.claude/rules/*.md` 加载 |
| | `ConfigChange` | `source` | `source`, `file_path?` | 是 | 配置文件热变更 |
| | `CwdChanged` | 无 | `old_cwd`, `new_cwd` | 是 | 主会话 shell 命令切换工作目录后 |
| | `DirectoryAdded` | `source`（`slash_command`\|`register_repo_root`） | `directory`, `source` | 是 | `/add-dir` 或 SDK 动态增加目录 |
| | `FileChanged` | 字面文件名列表（`\|` 分隔） | `file_path`, `event`（`change`\|`add`\|`unlink`） | 是 | 文件系统监听回调 |
| | `WorktreeCreate` | 无 | `name` | 是 | 创建隔离工作树（替换默认 git 逻辑） |
| | `WorktreeRemove` | 无 | `worktree_path` | 是 | 清理 `WorktreeCreate` 创建的工作树（不适用于 subagent 结束） |

---

### 1.3 信号源二：`claude agents --json [--all]` 官方快照接口（Pull）

官方文档（[Agent view §List sessions as JSON & §Read session state from a script](https://code.claude.com/docs/en/agent-view.md)）明确指出：**`claude agents --json` 是从外部脚本或监控程序读取会话状态的官方支持接口**（而非直接解析 `~/.claude/jobs/`）。

- **调用方式**：
  - `claude agents --json`：返回所有存活会话（**同时包含 `kind: "interactive"` 终端会话与 `kind: "background"` 后台会话**）及虽已退出进程但仍处于 `working`/`blocked` 逻辑状态的后台会话。
  - `claude agents --json --all`：额外包含已完成的后台会话（`done` / `failed` / `stopped`）。
  - 可附加 `--cwd <path>` 按目录过滤。
- **JSON 数组元素 Schema**（官方文档 + 本机 `claude v2.1.336` 实测验证）：

| 字段 | 出现时机 | 取值与含义 |
| :--- | :--- | :--- |
| `cwd` | 总是存在 | 会话工作目录 |
| `kind` | 总是存在 | `"interactive"`（普通终端会话）或 `"background"`（`claude --bg` / Agent View 后台会话） |
| `startedAt` | 总是存在 | 启动时间戳（Unix 毫秒） |
| `sessionId` | 设置后存在 | 完整会话 UUID（可与 Hooks `session_id` 及 Transcript 文件名直接对齐） |
| `name` | 设置后存在 | 自定义名、AI 标题或交互式默认显示名（如 `<dir>-3f`） |
| `id` | 仅 `background` | 8 位短 ID（对应 `~/.claude/jobs/<id>/`） |
| `state` | 仅 `background` | `"working"` \| `"blocked"` \| `"done"` \| `"failed"` \| `"stopped"` |
| `pid` | 进程存活时 | 操作系统进程 ID |
| `status` | 进程存活时 | **`"busy"` \| `"waiting"` \| `"idle"`**（与 `claude-code.d.ts` 中核心 `SessionState.status` 完全对应） |
| `waitingFor` | `status === "waiting"` 时 | **`"permission prompt"` \| `"input needed"` \| `"sandbox request"` \| `"worker request"` \| `"dialog open"`**（`claude-code.d.ts` 中还包含 `"goal proposal"`） |

- **关键语义细节**（来自 `agent-view.md` 与 `claude-code.d.ts#L18263`）：
  - `status: "busy"` 涵盖“主回合运行中”**或**“存在运行中的后台子代理”（但仅有后台 shell 命令运行时 `status` 仍为 `"idle"`，除非无头运行 stdin 已关闭）。
  - 后台会话回合正常结束等待下一条指令时，`state` 为 `"done"` 而非 `"blocked"`；`"blocked"` 严格表示需要人工介入（提问、权限/沙盒决策、登录过期等）。

---

### 1.4 信号源三：本地磁盘状态、锁与注册表文件（Pull / FS Watch）

路径默认位于 `~/.claude/`（若设置 `CLAUDE_CONFIG_DIR` 则整体迁移至该目录，[Explore `.claude` directory](https://code.claude.com/docs/en/claude-directory.md)）。

| 路径 | 写入者与生命周期 | 结构/字段（经本机 v2.1.336 与官方文档核验） | 观测价值与风险 |
| :--- | :--- | :--- | :--- |
| `~/.claude/sessions/<pid>.json` | 每个存活 Claude Code 进程写 1 个；正常退出时删除，崩溃残留由下次启动清理 | 实测字段：`pid`, `sessionId`, `cwd`, `startedAt`, `procStart`（如 `"Sat Nov 28 05:24:00 2026"`）, `version`, `kind`（`interactive` 等）, `entrypoint`（`cli` 等）, `pidDomain`（`darwin` 等）, `messagingSocketPath`, `peerProtocol`, `peerFeatures`, `name`, `nameSource`, `nameSince`, **`status`**（`idle`/`busy`/`waiting`）, **`updatedAt`**, **`statusUpdatedAt`**（等待态附带 `waitingFor`） | **极低开销的本地实时状态源**，可直接通过 `fs.watch` / 读文件获得与 `claude agents --json` 同源的实时状态，并利用 `pid` + `procStart` 做防复用探活；但属内部文件，未承诺向后兼容 |
| `~/.claude/sessions/<pid>.<hash>.key` | 同上 | 本机跨会话消息认证密钥文件 | 仅作存在性辅助，**严格禁止读取内容** |
| `/tmp/cc-socks-<uid>/...`（或 `messagingSocketPath` 指定路径；Windows 为 Named Pipe） | 启用跨会话消息的会话（含 `-p`，不含 `--bare`）绑定 | Unix Domain Socket | 可用于确认进程 IPC 通道存活（结合 OS 进程表） |
| `~/.claude/daemon/roster.json`、`~/.claude/daemon.lock`、`~/.claude/daemon.log` | Agent View 后台 Supervisor 守护进程 | `roster.json` 记录存活后台会话；`daemon.lock` 记录守护进程锁；官方提供 `claude daemon status` CLI 查询 | 监控后台会话宿主健康状态 |
| `~/.claude/jobs/<id>/state.json` & `timeline.jsonl` | 后台会话（`claude --bg` / Agent View） | 实测 `state.json` 含 `state`, `detail`, `tempo`, `inFlight`, `fan`, `children`, `sessionId`, `cwd`, `updatedAt`, `firstTerminalAt` 等 | **官方文档明确声明非稳定接口**，应优先调用 `claude agents --json --all` |
| `~/.claude/teams/{team-name}/config.json` | Agent Teams 启用时自动生成；`{team-name}` 固定为 `session-<sessionId前8字符>`；Lead 正常退出时删除 | 含 `members[]`（每项含成员 `name`、`agentId`、`agentType` [Lead 恒为 `team-lead`]、会话 ID、tmux pane ID 等运行态） | **发现 Agent Team 成员拓扑与 Split-pane 映射的唯一磁盘锚点** |
| `~/.claude/teams/{team-name}/inboxes/{agent-name}.json` | Agent Teams 邮箱 | JSON 消息数组（普通文本与 `shutdown_request`/`plan_approval_response` 等结构化协议消息） | 监听团队内部消息投递与唤醒时机 |
| `~/.claude/tasks/{team-name}/` | 共享任务列表（会话结束后保留至 `cleanupPeriodDays`） | 每任务独立文件，带文件锁防竞争；状态：`pending` / `in_progress` / `completed` 及依赖关系 | 追踪团队任务认领与阻塞关系 |
| `~/.claude/shell-snapshots/` | Bash 工具环境快照（正常退出删除，崩溃残留） | Shell 环境变量/别名快照文件 | 仅作崩溃残留辅助线索 |

---

### 1.5 信号源四：Transcript JSONL 文件体系（Pull / Tail）

官方文档明确警告：**Transcript JSONL 属于内部持久化格式，随版本变化，且采用异步写入机制（写入可能滞后于内存状态）**（[Sessions](https://code.claude.com/docs/en/sessions.md)、[Hooks reference](https://code.claude.com/docs/en/hooks.md)）。

#### 目录与路径约定
- **主会话 Transcript**：`~/.claude/projects/<project>/<session-id>.jsonl`
  - `<project>` 为工作目录路径中所有非字母数字字符替换为 `-`；若超过 200 字符则截断至 200 字符并追加全路径哈希。若同时设置了 `CLAUDE_CONFIG_DIR` 与 `CLAUDE_CODE_PROJECT_DIR_NAME`（v2.1.234+），则直接使用自定义目录名。
  - 若发生覆盖或重置，旧文件可能被移为 `<session>.orphaned-<ts>-<suffix>.jsonl` 或 `<session>.jsonl.superseded-<ts>`。
- **子代理 Transcript 与元数据**：`~/.claude/projects/<project>/<session-id>/subagents/`
  - 对话日志：`agent-<agentId>.jsonl`（与主会话相同 JSONL 格式，记录带 `isSidechain: true` 与 `agentId`）
  - 结构化元数据 Sidecar：`agent-<agentId>.meta.json`（官方文档在 [Subagents §Message a subagent by name after a restart](https://code.claude.com/docs/en/sub-agents.md) 中明确提及该文件）
- **大输出溢出与 MCP 任务**：`projects/<project>/<session-id>/tool-results/`、`mcp-tasks/`。
- **关闭条件**：设置 `CLAUDE_CODE_SKIP_PROMPT_HISTORY=1`（全模式生效）、`claude -p --no-session-persistence` 或 TS Agent SDK `persistSession: false` 时，**完全不写 Transcript**。

#### 实测 Transcript JSONL 记录类型与关键状态字段（Claude Code v2.1.336）

通过本机 50 份主会话与 4 份子代理 JSONL 的只读结构聚合（不含内容）：

| `type` | 关键 `subtype` / 结构字段 | 状态观测价值 |
| :--- | :--- | :--- |
| `user` | `uuid`, `parentUuid`, `timestamp`, `sessionId`, `agentId?`, `isSidechain`, `promptId`, `promptSource`（`typed`\|`sdk`\|`system`）, **`turnOrigin`**（`human`\|`peer`\|`sdk`\|`task_notification`）, `message.content[]`（`text`\|`tool_result`）, `toolUseResult?`, `permissionDecision?`, `toolDenialKind?`（`automode-blocked`\|`user-rejected`）, `isCompactSummary?` | 区分人类输入、跨会话 peer 消息与后台子代理完成通知（`task_notification`）；解析工具结果、权限拒绝原因及压缩摘要 |
| `assistant` | `uuid`, `parentUuid`, `timestamp`, `agentId?`, `isSidechain`, `message.content[]`（`thinking`\|`text`\|`tool_use`）, **`message.stop_reason`**（`tool_use`\|`end_turn`\|`stop_sequence`）, `thinkingDurationMs?`, `toolInputStreamMs?`, `isApiErrorMessage?`, `apiErrorStatus?`, `apiErrorType?`, `apiErrorIsTransient?` | 每条内容块独立落盘一条记录（[OTel doc §assistant_response](https://code.claude.com/docs/en/monitoring-usage.md) 明确证实：“An API response is persisted as one transcript entry per content block”）；通过 `tool_use` 块与后续 `user(tool_result)` 是否配对可推断未完成工具调用 |
| `system` | `subtype: "api_error"` → **`retryAttempt`, `maxRetries`, `retryInMs`, `source`（`request_retry`）** | **弥补 Hooks 盲区**：精确观测限流/瞬态 API 错误的每一次退避重试！ |
| | `subtype: "turn_duration"` → **`durationMs`, `messageCount`, `pendingBackgroundAgentCount`** | 标记主回合结束，并直接暴露当时仍在运行的后台子代理数量 |
| | `subtype: "compact_boundary"` → `logicalParentUuid`, `compactMetadata`（`trigger`, `preTokens`, `postTokens`, `durationMs`） | 主会话与子代理上下文压缩边界（[Subagents §Auto-compaction](https://code.claude.com/docs/en/sub-agents.md) 官方文档列出） |
| | `subtype: "stop_hook_summary"` → `hookCount`, `preventedContinuation`, `stopReason` | 记录 Stop Hook 执行及是否阻止回合停止 |
| | `subtype: "permission_retry"` / `"local_command"` / `"away_summary"` | 权限重试、本地斜杠命令（如 `/clear`）、离开摘要 |
| `queue-operation` | `operation`（`enqueue`\|`dequeue`\|`remove`）, `commandUuid`, `timestamp` | 用户在 Claude 工作期间排队消息的入队/出队操作 |
| `attachment` | `attachment.type`（`hook_success`, `agent_listing_delta`, `auto_mode`, `remote_session_change`, `queued_command`, `file`, `instructions` 等） | 内部上下文注入与 Hook 成功标记 |
| 元数据行 | `mode`, `ai-title`, `custom-title`, `last-prompt`, `cost-state`, `tools-used`, `file-history-snapshot`, `api-request` / `api-request-shape` / `api-request-blob` | 会话模式、标题、开销与原始请求记录（注意：仅 `api-request` 写入时代表模型请求已发出，可用于辅助判断 thinking/API 等待） |

#### 子代理 Sidecar：`agent-<agentId>.meta.json` 实测 Schema（v2.1.336）
```json
{
  "agentType": "general-purpose",
  "isBuiltIn": true,
  "toolUseId": "toolu_...",
  "spawnDepth": 1,
  "requestShape": "background",
  "requestNonInteractive": true,
  "model": "...",
  "worktreePath": "...",
  "spawnedWithWorktree": true,
  "worktreeBranch": "...",
  "finished": true
}
```
> 关键发现：`finished: true` 在子代理正常完成时写入，未完成（运行中或进程异常终止）的样本中该键缺省；`toolUseId` 直接指向父会话中发起该子代理的 `Agent` 工具调用 ID，`spawnDepth` 直接给出嵌套层级。

---

### 1.6 信号源五与六：OpenTelemetry、`statusLine` 与 Plugin Mods（可选增强通道）

- **OpenTelemetry（[Monitoring](https://code.claude.com/docs/en/monitoring-usage.md)）**：
  - 推模式批量导出（Logs 默认 5s、Metrics 默认 60s、Beta Traces 默认 5s，可通过 `OTEL_LOGS_EXPORT_INTERVAL=1000` 缩短）。
  - 导出事件：`claude_code.user_prompt`、`claude_code.assistant_response`、`claude_code.tool_decision`（含 `decision: accept|reject`、`source: config|hook|user_permanent|user_temporary|user_abort|user_reject`、`classifier_verdict`）、`claude_code.tool_result`、`claude_code.api_request`、`claude_code.api_error`（含 `attempt`、`status_code`）、`claude_code.api_refusal`、`claude_code.permission_mode_changed`、`claude_code.auth`。
  - **独特拓扑价值**：Traces（`claude_code.llm_request` / `claude_code.tool`）与 Events（v2.1.310+ `tool_decision`）同时携带 **`agent_id`**、**`parent_agent_id`**、**`workflow.run_id`**、**`prompt.id`**、**`tool_use_id`**、**`event.sequence`**。
  - **局限**：需要开启 `CLAUDE_CODE_ENABLE_TELEMETRY=1`（且项目级 `.claude/settings.json` 无法开启）；所有 Span（包括 `claude_code.tool.blocked_on_user`）仅在**结束后**才上报，无法用于实时进入 `waiting` 态的即时告警。
- **Status Line（[Customize your status line](https://code.claude.com/docs/en/statusline.md)）**：
  - 推模式（stdin JSON，300ms 防抖），在会话启动、收到新助理消息、`/compact` 结束、权限模式切换、Vim 模式切换、限流窗口重置或可选 `refreshInterval`（最低 1s）时执行。
  - 提供 `session_id`、`session_name`、`prompt_id`、`transcript_path`、`model`、`workspace`、`worktree`、`pr`（number/url/review_state）、`rate_limits`、`context_window`、`effort`、`thinking.enabled`。
  - **局限**：不含运行态字段（无 busy/waiting/idle）；空闲等待后台子代理期间静默；权限弹窗期间会暂时隐藏。
- **Plugin Mods（[Mods events](https://code.claude.com/docs/en/plugins/mods/events.md) & [`claude-code.d.ts`](https://github.com/anthropics/claude-code/blob/main/mods/types/claude-code.d.ts)）**：
  - 进程内 JS 中间件钩子，暴露极细粒度原语：
    - `session.state` → `{ status: 'busy' | 'waiting' | 'idle', waitingFor?: 'permission prompt' | 'input needed' | 'dialog open' | 'goal proposal' | 'sandbox request' | 'worker request' }`
    - `session.stop` → `{ isTurnRunning, source: 'user' | 'session' | 'system', via: 'terminal' | 'client' }`（**唯一实时用户中断推送信号**）
    - `turn.step` → 流式 chunk（`kind: 'thinking' | 'text' | 'tool' | 'input' | 'stop' | 'engine'`）
    - `agent.spawn` → 含 `tool_use_id`、`parentAgentId?`、`background`、`fork`、`isTeammate?`、`workflow?: { runId, agentIndex }`、`resume?: { agentId }`
    - `agent.report` → 含 `agentId`、`parentAgentId?`、`copiedTo?`、`status: 'completed' | 'failed' | 'stopped'`
  - **权衡**：观测完备度最高，但需分发/安装 Claude Code Plugin（且企业 Team/Enterprise 会话可能受内置 guard 拦截），适合作为可选增强适配器，而非零侵入最低依赖。

---

## 问题 2：完整运行态覆盖与盲区矩阵

下表逐项核验 Issue #2 要求的 **12 个运行态** 在 Claude Code 各一手信号源上的可观测性、精确度与盲区：

| # | 运行态 | 推荐首要信号（Push） | 辅助/兜底信号（Pull / 增强） | 覆盖评级 | 延迟、信号盲区与关键陷阱 |
| :-: | :--- | :--- | :--- | :-: | :--- |
| 1 | **启动（Startup / Resume / Fork / Clear）** | `SessionStart`（`source: startup\|resume\|clear\|compact\|fork`） | `~/.claude/sessions/<pid>.json` 创建；`claude agents --json` 出现新项；`statusLine` 首次触发 | **高** | 1) `SessionStart` 不支持 `http` Hook，须用 `command` 或 `mcp_tool`；2) 交互式未信任目录前 Hooks 被暂扣；3) `--bare` 模式跳过用户/插件 Hooks；4) `model` 字段在 `/clear` 或恢复场景可能缺省 |
| 2 | **思考 / 流式输出（Thinking / Streaming）** | `UserPromptSubmit` 进入工作态；`MessageDisplay`（文本行增量 `delta` + `index` + `final`） | Transcript `api-request`（发出请求）与 `assistant`（按块异步落盘 `thinking`/`text`）；OTel `llm_request`（事后）；Mod `turn.step`（实时 chunk） | **中（思考盲区）** | **核心盲区**：标准 Hooks **无 `ModelRequestStart` 或 `ThinkingStart`**；`MessageDisplay` **仅在可见文本流式输出时触发**，Extended Thinking 阶段及纯工具调用响应完全静默（且 `-p`/SDK 模式仅整条完成后发 1 次）；`MessageDisplay` 的 `message_id` 与 Transcript `msg_` ID 不可关联 |
| 3 | **工具调用（Tool Execution）** | `PreToolUse` → `PostToolUse` / `PostToolUseFailure` / `PostToolBatch`；`PreSkillShellCommand` | Transcript `assistant(tool_use)` → `user(tool_result)`；OTel `tool_result` / `claude_code.tool.execution` | **高（有边缘豁免）** | **豁免盲区**：1) `EndConversation` 工具跳过 `PreToolUse`/`PostToolUse`；2) `@file` 引用直接拼入 Prompt，不触发 `PreToolUse(Read)`（除非设置 `CLAUDE_CODE_DISABLE_FILE_MENTIONS=1`）；3) Skill 注入的 `` !`cmd` `` 仅触发 `PreSkillShellCommand`（v2.1.332+）不触发 `PreToolUse`；4) 未知工具或参数 Schema 校验失败返回 `tool_use_error`，不触发 `PreToolUse` 也不触发 `PostToolUseFailure` |
| 4 | **权限审批阻塞（Permission Approval Wait）** | `PermissionRequest`（0 延迟）；`Notification(permission_prompt)`（~6s 延迟，补齐沙盒网络审批） | `sessions/<pid>.json` & `claude agents --json`（`status: "waiting"`, `waitingFor: "permission prompt" \| "sandbox request"`）；Mod `session.state` | **高（需双信号互补）** | 1) `PermissionRequest` **缺失 `tool_use_id`**（仅含 `tool_name` + `tool_input`），并发工具调用时需按 `tool_name` + `tool_input` 关联，且**不触发于沙盒网络请求审批**；2) `Notification(permission_prompt)` 在终端会话约延迟 **6 秒**且每次按键重置计时（用户一直打字时不触发）；3) 审批结束并无独立 `PermissionResolved` Hook：通过后续 `PostToolUse`/`PostToolUseFailure`（同意）或用户拒绝后的下一次 `MessageDisplay`/`Stop`（拒绝，拒绝**不触发** `PermissionDenied`，`PermissionDenied` 仅属 Auto Mode 分类器）间接解除阻塞态；4) OTel `tool.blocked_on_user` 仅在审批结束后上报 |
| 5 | **AskUserQuestion / ExitPlanMode / MCP 提问阻塞（Input Wait）** | `PreToolUse` 匹配 `AskUserQuestion` / `ExitPlanMode`；MCP 交互用 `Elicitation` → `ElicitationResult`；`Notification(elicitation_dialog \| elicitation_url_dialog \| agent_needs_input)` | `sessions/<pid>.json` & `claude agents --json`（`status: "waiting"`, `waitingFor: "input needed" \| "dialog open" \| "goal proposal" \| "worker request"`）；Mod `session.state` | **高** | 1) `AskUserQuestion` 和 `ExitPlanMode` 在交互式终端中阻塞于 `PreToolUse` 与 `PostToolUse`/`PostToolUseFailure` 之间（无独立“用户正在看问题”的专门 Hook）；2) 若用户配置了 `askUserQuestionTimeout`（`60s`/`5m`/`10m`），超时会自动关闭对话框继续执行（触发 `PostToolUse`）；3) `Notification(elicitation_dialog)` 同样有 ~6s 无按键防抖；4) 后台会话需终端附着才能处理的斜杠命令（如 `/mcp`）与跨会话消息审批弹窗，标准 Hooks 仅在 Agent View 打开时发 `agent_needs_input`，常规终端需靠 `sessions/<pid>.json` 的 `waitingFor` 感知 |
| 6 | **等待子代理 / 后台任务（Waiting on Subagent / Background Task）** | 前台子代理：`PreToolUse(Agent)` + `SubagentStart` → `SubagentStop` + `PostToolUse(Agent)`；后台子代理：`PostToolUse(Agent, status="async_launched")` + `Stop` 载荷中的 **`background_tasks[]`** / **`session_crons[]`**；子代理完成触发 `SubagentStop` + 父会话 `UserPromptSubmit` | `sessions/<pid>.json`（有运行中后台子代理时保持 `status: "busy"`；仅有后台 shell 时为 `"idle"`）；Transcript `system(turn_duration).pendingBackgroundAgentCount`；`subagents/agent-<id>.meta.json` | **高** | 1) **极易误判为 `idle`**：主回合响应完毕触发 `Stop`，但此时后台子代理仍在跑！必须检查 `Stop` 载荷的 `background_tasks[]`（及 `session_crons[]`），同时 `Notification(idle_prompt)` 在有后台代理运行时会被 Claude Code 主动抑制；2) `UserPromptSubmit` 会因后台子代理完成回传通知而触发，适配器不能把它与人类输入混淆（需结合 Transcript `turnOrigin: "task_notification"` 或 `SubagentStop` 时序判别） |
| 7 | **限流 / 重试（Rate-limit / Retry）** | 限流自动续跑：`Notification(quota_auto_resume_fired \| quota_auto_resume_stale \| quota_auto_resume_disabled)`（v2.1.234+）；重试耗尽：`StopFailure(error="rate_limit" \| "server_error")` | **Transcript JSONL `system(subtype="api_error")`**（实时记录 `retryAttempt`, `maxRetries`, `retryInMs`, `source: "request_retry"`）；OTel `claude_code.api_error` & `gen_ai.request.attempt`；`statusLine` 的 `rate_limits.*` | **中（重试中 Hook 盲区）** | **核心盲区**：1) API 429/529 发生瞬态退避重试期间，**标准 Hooks 不会触发任何事件**（`StopFailure` 仅在所有重试耗尽、回合异常终止时才发；HTTP 529 报为 `server_error`）；2) 必须 tail 主/子代理 Transcript 的 `system(api_error)` 或消费 OTel `api_error` 才能实时展示“正在退避重试（Attempt X/Y）”；3) 触发 claude.ai 额度等待时 `idle_prompt` 不会发，仅有等恢复/超时/取消时的 `quota_auto_resume_*` 通知 |
| 8 | **上下文压缩（Context Compaction）** | `PreCompact`（`trigger: manual\|auto`）→ `PostCompact`（`trigger`, `compact_summary`）→ `SessionStart(source="compact")` | Transcript `system(subtype="compact_boundary")`（含 `preTokens`, `postTokens`, `durationMs`）；`statusLine` 在 `/compact` 完成后刷新 | **高** | 覆盖完整；需注意**子代理也会独立自动压缩**（写入子代理 JSONL 的 `compact_boundary`，`PreCompact`/`PostCompact` 在子代理内是否触发取决于配置，压缩后若子代理再次触发 `SubagentStart` 会重新注入上下文）；若 `PreCompact` 被其他 Hook 阻止，不会有 `PostCompact` |
| 9 | **回合结束待命（Turn-end Idle）** | `Stop`（检查 `stop_hook_active` 与 `background_tasks.length === 0`）；`Notification(idle_prompt)`（约 60s 后无输入确认） | `sessions/<pid>.json` & `claude agents --json`（`status: "idle"`；后台会话 `state: "done"`）；Transcript `assistant(stop_reason="end_turn")` + `system(turn_duration)` | **高** | 1) 若存在其他 `Stop` Hook 返回 `decision: "block"` 或 `additionalContext`（最多连续阻断 8 次），Claude 会继续工作而不会进入 `idle`——此时需观察紧随其后的 `PreToolUse`/`MessageDisplay` 或 Transcript `stop_hook_summary.preventedContinuation`；2) `Notification(idle_prompt)` 延迟高达 ~60s 且一旦用户开始打字即取消，只能作二次确认而非主状态迁移触发器 |
| 10 | **用户中断 / Ctrl-C / Esc（User Interrupt）** | **标准 Hooks 完全盲区**（无原生事件） | `sessions/<pid>.json` / `claude agents --json` 发生 `busy -> idle`（无 `Stop`/`StopFailure`）；Transcript 中断 `tool_result` 或缺失 `turn_duration`；**Mod `session.stop`**（`isTurnRunning`, `source`, `via`） | **低（标准 Hooks 盲区）** | **最关键的状态机卡死风险**：官方文档明确注明——1) `Stop` Hook **不在用户中断时运行**；2) 取消运行中的工具**不触发 `PostToolUseFailure`**；3) 工具运行期间按 `Esc` 会立即取消 `PostToolUse` Hook（`Ctrl+Enter` 仅给 10s 预算）；4) 若仅监听 Hooks，用户按 `Esc`/`Ctrl-C` 后 Monitor 会**永久卡死在 `working` / `tool_running` 态**！必须结合 `sessions/<pid>.json` 状态监听或 Mod `session.stop` 兜底 |
| 11 | **异常崩溃 / 强杀（Error / Crash）** | API 回合报错：`StopFailure`；工具报错：`PostToolUseFailure`；**进程崩溃/SIGKILL/OOM：无推信号** | OS 进程探活（`kill(pid, 0)` + `procStart` 校验）；UDS `messagingSocketPath` 探测；后台会话用 `claude agents --json --all`（`state: "failed" \| "stopped"`）与 `claude daemon status` | **中（API 错高，进程崩溃盲区）** | 进程被 `SIGKILL`/OOM/终端强制关闭时，`SessionEnd` 不触发，`~/.claude/sessions/<pid>.json` 与 `shell-snapshots/` 会残留磁盘，必须依赖周期性 Liveness 探活判定崩溃并清理僵尸态 |
| 12 | **会话退出（Session Exit）** | `SessionEnd`（`reason: clear\|resume\|logout\|prompt_input_exit\|other`） | `~/.claude/sessions/<pid>.json` 被删除；进程退出；后台会话 `claude agents --json --all` 变为 `stopped` 或 `pid` 消失 | **高（正常退出）** | `SessionEnd` 默认总超时预算仅 **1.5s**（可通过 settings 单 hook `timeout` 或 `CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS` 提至 60s），若转发脚本冷启动慢会被强杀导致丢事件；`/clear` 和 `/resume` 也会触发 `SessionEnd` 随后立刻在同一进程内触发新 `SessionStart` |

---

## 问题 3：多 Agent 拓扑、关联标识与异常/等待态信号

Claude Code 当前存在 **5 种并行/多 Agent 形态**（[Run agents in parallel](https://code.claude.com/docs/en/agents.md)），其中本地被动观测最核心的是 **Subagents（含后台与嵌套与 Fork）**、**Dynamic Workflows**、**Agent Teams（In-process vs Split-pane）**，以及 **Background Sessions（Agent View）+ 跨会话消息（Cross-session Messaging）**。

### 3.1 多 Agent 形态与进程/会话拓扑对照

| 形态 | 进程拓扑 | `session_id` 关系 | 节点唯一 ID | 父子 / 同级关联锚点 |
| :--- | :--- | :--- | :--- | :--- |
| **前台 Subagent**（`Agent` 工具，`CLAUDE_CODE_FORK_SUBAGENT=0` 或 `-p`/SDK 等待，或 `web-fetch`） | 同主进程（进程内独立上下文） | 共享主会话 `session_id` | `agent_id`（如 `a4d2c8f1e0b3a297`） | 父调用：`PreToolUse(Agent).tool_use_id` == `subagents/agent-<id>.meta.json.toolUseId` == `PostToolUse(Agent).tool_use_id`（且 `tool_response.agentId == agent_id`） |
| **后台 Subagent**（交互式会话自 v2.1.232/v2.1.302 起默认开启 Fork Mode，所有非 `web-fetch` 子代理默认后台启动；或 `background: true` / `Ctrl+B`） | 同主进程（后台异步循环） | 共享主会话 `session_id` | `agent_id` | 启动返回：`PostToolUse(Agent)` 立即返回 `tool_response: { status: "async_launched", agentId, outputFile, resolvedModel }`；结束后 `SubagentStop(agent_id)` + 父会话 `UserPromptSubmit` / `turnOrigin: "task_notification"` |
| **嵌套 Subagent**（默认最多 3 层，可由 `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH` 调整） | 同主进程 | 共享主会话 `session_id` | 子节点 `agent_id` | **标准 Hooks 不含 `parent_agent_id`！** 但发起 `PreToolUse(Agent)` 时，该 Hook 本身运行在父子代理上下文中，其公共字段携带父的 `agent_id` + 本次 `tool_use_id`；结合 `subagents/agent-<childId>.meta.json` 的 `toolUseId` & `spawnDepth`，可精确重建完整多层树！（OTel 与 Mod `agent.spawn` 则直接给 `parent_agent_id`） |
| **Forked Subagent**（`/subtask` 或 Fork Mode 自动派生，继承父完整上下文） | 同主进程 | 共享主会话 `session_id` | `agent_id` | `/subtask` 无 `Agent` 工具调用（`tool_use_id` 为空），仅靠 `SubagentStart`/`SubagentStop` 及 `subagents/agent-<id>.meta.json` 发现；Fork 不能再派生子 Fork |
| **Dynamic Workflow 子代理**（`Workflow` 工具执行 `.js` 编排脚本） | 同主进程 | 共享主会话 `session_id` | `agent_id` + `workflow.run_id`（`wf_...`） | OTel Spans 与 Mod `agent.spawn` 携带 `workflow.run_id` / `agentIndex`；`Stop` 载荷 `background_tasks[]` 中 `type: "workflow"` |
| **Agent Team — In-process Teammate**（`CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1`，默认显示模式） | **同 Lead 主进程** | 共享 Lead `session_id` | `agent_id` + `teammate_name`（团队内唯一名） | 团队配置：`~/.claude/teams/session-<sid[:8]>/config.json`（`members[]`）；每次收消息触发 `SubagentStart(agent_id)`；v2.1.290+ 起 `TeammateIdle`/`TaskCreated`/`TaskCompleted` 均携带 `agent_id` 与 `teammate_name`；同级通过 `inboxes/{name}.json` 与 `tasks/session-<sid[:8]>/` 协作 |
| **Agent Team — Split-pane Teammate**（`teammateMode: "auto" \| "tmux" \| "iterm2"`） | **独立 OS 子进程**（独立 `claude` 进程运行于 tmux/iTerm2 pane） | 各 Teammate 拥有独立进程与独立 `sessions/<pid>.json` | 各自 `pid`、`session_id`、`agentId`、`teammate_name`、tmux pane ID | `~/.claude/teams/session-<leadSid[:8]>/config.json` 汇总 Lead（`agentType: "team-lead"`）与全部 Teammates 的名称、ID 与 tmux pane ID；外部 tmux 套接字命名为 `claude-swarm-<lead-pid>` |
| **Background Sessions & Cross-session Peers**（`claude --bg` / Agent View / `/fork`） | 独立 OS 进程（由 Supervisor 托管） | 各自独立 `session_id`（后台另有短 `id`） | `sessionId`（+ 后台 `id`） | 同级平等会话，无父子托管关系；通过 `claude agents --json --all` 统一枚举，跨会话通信时接收端 Transcript 记为 `turnOrigin: "peer"` |

> 一手来源：[Subagents](https://code.claude.com/docs/en/sub-agents.md)、[Agent teams](https://code.claude.com/docs/en/agent-teams.md)、[Hooks reference](https://code.claude.com/docs/en/hooks.md)、[Monitoring (OTel)](https://code.claude.com/docs/en/monitoring-usage.md)、[`claude-code.d.ts`](https://github.com/anthropics/claude-code/blob/main/mods/types/claude-code.d.ts)。

### 3.2 关键 ID 与事件生命周期序列

#### 场景 A：Subagent 完整生命周期（含恢复与内部代理噪音过滤）
1. **派生与关联**：
   - 父 Agent 调用 `Agent` 工具 → 触发 `PreToolUse`（`tool_name: "Agent"`, `tool_use_id: "toolu_X"`, 公共字段含父 `agent_id` [若父为子代理]）。
   - 子代理启动 → 触发 `SubagentStart`（`session_id`, `agent_id`, `agent_type`）。注意：**`SubagentStart` 本身不含 `tool_use_id`**；需通过随后 `PostToolUse(Agent)` 的 `tool_response.agentId`（后台子代理立即返回 `status: "async_launched"`，前台在结束时返回 `status: "completed"`）或磁盘 `subagents/agent-<agentId>.meta.json` 中的 `toolUseId` 与 `toolu_X` 精确配对。
2. **运行中事件归属**：
   - 子代理内部每次调用工具，均触发同一套全局 Settings Hooks（`PreToolUse`/`PostToolUse`/`PostToolUseFailure`/`PermissionRequest`/`PermissionDenied`），并通过公共字段 **`agent_id`** + **`agent_type`** 明确归属到该子代理（[Hooks reference §Hook locations](https://code.claude.com/docs/en/hooks.md)）。
3. **完成与汇报**：
   - 子代理响应结束 → 触发 `SubagentStop`（含 `agent_id`, `agent_type`, `agent_transcript_path`, `last_assistant_message`, 父作用域的 `background_tasks`/`session_crons`）。
   - **Auto Mode 特例（v2.1.271+）**：子代理通过 `SubagentHandback` 工具回传报告，`last_assistant_message` 仅含简短结束语，实际报告在 `PreToolUse`/`PostToolUse(SubagentHandback)` 的 `tool_input.message` 中。
   - **后台子代理结果回流**：子代理 `SubagentStop` 后，Claude Code 向父会话投递完成通知，触发父会话新一轮 `UserPromptSubmit`（并在主 Transcript 记入 `user` 记录，`turnOrigin: "task_notification"`）。
4. **恢复（Resume）**：
   - 父 Agent 或其他子代理通过 `SendMessage(to: agentId | name)` 唤醒已完成/已停止的子代理 → **沿用同一个 `agent_id`**，再次触发 `SubagentStart` → 运行 → `SubagentStop`（状态机须支持 `finished -> working` 再激活，并去重节点创建）。
5. **噪音过滤（极其重要！）**：
   - 官方文档（[Hooks reference §SubagentStop](https://code.claude.com/docs/en/hooks.md)）明确指出：**Claude Code 内部特性（如 Prompt Suggestions、`/btw` 侧边提问）也会触发 `SubagentStop`**，其 `agent_type` 为空字符串 `""`（或等于主会话 `--agent` 值），且通常不对应 `Agent` 工具调用。适配器应据此区分“用户/模型显式派生的业务子代理”与“内部辅助子代理”。
   - 反之，内置 **`web-fetch` 子代理**只触发 Managed Settings 中的 `SubagentStart`/`SubagentStop`，普通用户 Hooks 看不到它（仅能看到 `PreToolUse`/`PostToolUse(WebFetch)`）。

#### 场景 B：Agent Teams 生命周期（In-process vs Split-pane）
1. **建队触发**：当 `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1` 且处于交互式会话（`-p` / SDK 不生成 Teammate）时，Lead 调用 `Agent` 工具并传 `name`（非 fork 且调用本身未传 `isolation`）即启动 Teammate，自动创建 `~/.claude/teams/session-<sid[:8]>/config.json` 与 `~/.claude/tasks/session-<sid[:8]>/`。
2. **In-process 模式事件流**：
   - 每当 Teammate 收到 Lead 或其他 Teammate 的 `SendMessage` 开始一轮工作 → 触发 **`SubagentStart`**（携带 `agent_id`、`agent_type`）。
   - Teammate 内部工具调用携带 `agent_id`。
   - 创建/完成任务 → 触发 **`TaskCreated`** / **`TaskCompleted`**（v2.1.290+ 携带 `agent_id`、`teammate_name`、`task_id`、`task_subject`）。
   - 回合结束即将空闲 → 触发 **`TeammateIdle`**（携带 `teammate_name`、`agent_id`）；随后向 Lead 发送空闲通知并携带最终答复。注意：空闲 30s 后 UI 面板会隐藏其行，但 Teammate 仍存活可寻址。
3. **Split-pane 模式事件流**：
   - 每个 Teammate 是独立的 `claude` 进程，运行各自的 `SessionStart`/`UserPromptSubmit`/`PreToolUse`/`Stop`/`SessionEnd` Hooks，且拥有各自的 `sessions/<pid>.json`。
   - 跨进程拓扑必须通过读取 `~/.claude/teams/session-<leadSid[:8]>/config.json` 的 `members[]` 与共享的 `~/.claude/tasks/session-<leadSid[:8]>/` 关联为同一 Team。
   - **遗留限制**：Lead 异常退出时，Split-pane 的独立 tmux 服务器 `claude-swarm-<lead-pid>` 可能成为孤儿进程继续存活；而 In-process Teammate **不支持 `/resume` 恢复**。

### 3.3 子代理与 Teammate 进入“等待输入”或“报错”时的信号表现

| 场景 | 实际运行时行为（一手官方规则） | Monitor 可观测信号 | 顶层聚合影响 |
| :--- | :--- | :--- | :--- |
| **子代理能否主动向用户提问（`AskUserQuestion`）？** | **不能**。Claude Code 第一层工具过滤器会从所有非 Fork 子代理中强制移除 `AskUserQuestion`、`EnterPlanMode`、`EndConversation`、`ScheduleWakeup`、`Workflow`（[Subagents §Available tools](https://code.claude.com/docs/en/sub-agents.md)）。 | 不会出现子代理的 `AskUserQuestion` 阻塞（仅当子代理 `permissionMode: plan` 时保留 `ExitPlanMode`）。 | 子代理不会因主动提问阻塞 |
| **子代理触发权限审批（前台 & 后台）** | 前台与后台子代理的权限审批弹窗**均上浮至主会话终端展示**，并标明请求审批的子代理名称（[Subagents §Run subagents](https://code.claude.com/docs/en/sub-agents.md)）。 | 1) **`PermissionRequest` Hook 立即触发，且公共字段携带该子代理的 `agent_id` & `agent_type`**；<br>2) ~6s 未操作触发主会话 `Notification(permission_prompt)`；<br>3) 主会话 `sessions/<pid>.json` & `claude agents --json` 变为 `status: "waiting"`, `waitingFor: "permission prompt"`。 | **子代理节点 → `wait_input`（reason=permission）**，同时顶层会话聚合状态也应提升为 `wait_input`（需人工干预） |
| **Agent Team Teammate 触发权限审批 / 终端设置提问** | Teammate 权限弹窗上浮至 Lead 会话（Split-pane 可在各自 pane 或 Lead 处理）；Teammate 终端初始化提问（如安装 `it2`）在 Lead 终端弹出（[Agent teams §Permissions](https://code.claude.com/docs/en/agent-teams.md)）。 | 1) In-process Teammate：`PermissionRequest` 携带 `agent_id`；<br>2) 终端设置提问：延迟 ~6s 触发 `Notification(agent_needs_input)`（v2.1.248+）；<br>3) 主/子进程 `sessions/<pid>.json` 变为 `waiting`。 | 对应 Teammate → `wait_input`，顶层会话 → `wait_input` |
| **子代理遇到 API 报错（限流/5xx）** | 前台：若有部分文本输出则 `Agent` 工具返回截断结果+告警，否则工具报错 `Agent terminated early due to an API error`；后台：标记子代理失败，并向主会话投递含 API 错误详情的失败通知（[Subagents §API errors in subagents](https://code.claude.com/docs/en/sub-agents.md)）。 | 1) 重试期间：子代理 Transcript `subagents/agent-<id>.jsonl` 写入 `system(api_error)`；<br>2) 失败终止：前台触发 `PostToolUse(Agent)`（部分输出）或 `PostToolUseFailure(Agent)`；后台触发 `SubagentStop` + 父会话 `UserPromptSubmit`（通知内容含失败原因）；Mod 触发 `agent.report(status="failed")`；<br>3) **盲区**：`SubagentStop` 载荷本身**无显式 `status: "failed"` 字段**（不像 Mod `agent.report`），需检查子代理 JSONL 末尾记录（`isApiErrorMessage`）或父会话收到的 `task_notification` 文本/结果以区分成功与失败。 | 子代理节点 → `failed`（或 `error`），父会话收到通知继续处理 |
| **Teammate 遇到 API 报错** | Teammate 停止当前回合，向 Lead 发送失败通知及错误文本；若在退避重试期间收到 Lead/其他成员消息会立即唤醒重试（[Agent teams §Context and communication](https://code.claude.com/docs/en/agent-teams.md)）。 | In-process：`TeammateIdle` / `SubagentStop` + Lead 收到邮箱消息；Split-pane：该 Teammate 独立进程触发 `StopFailure`。 | Teammate 节点 → `failed` / `idle` |
| **子代理达到 `maxTurns` 或被人工停止** | 达 `maxTurns` 返回 partial 输出（v2.1.246+）；用户在 `/tasks` 按 `x` 或 SDK `stop_task` 停止的子代理不会再被 `SendMessage` 自动恢复。 | 正常结束走 `SubagentStop`；人工强停在 Mod 中为 `agent.report(status="stopped")`，标准 Hooks 需结合 `sessions/<pid>.json` / `subagents/agent-<id>.meta.json` 辅助判定。 | 子代理节点 → `stopped` / `finished` |

---

## 问题 4：中途接入（Mid-stream Attach）可行性与 Liveness / Stale 兜底

假设 `agent-monitor` 在一个或多个 Claude Code 实例已经运行数分钟、且已派生后台子代理或 Agent Team 之后才启动（或重启），此时无历史 Hook 内存事件，仅能访问**本机磁盘、CLI 快照与 OS 进程信息**。

### 4.1 冷启动快照重建算法（推荐五步流水线）

1. **Step 1 — 枚举存活与后台会话（权威主源）**：
   - 并行执行：
     - 调用 **`claude agents --json --all`**（官方稳定接口，一次获取全部存活交互式会话与全部后台会话的 `sessionId`、`pid`、`cwd`、`kind`、`status`、`waitingFor`、`state`、`startedAt`）。
     - 扫描 **`~/.claude/sessions/*.json`**（低开销补充 `procStart`、`messagingSocketPath`、`updatedAt`、`statusUpdatedAt`、`version`、`entrypoint`）。
   - 对每个带 `pid` 的记录执行 **Liveness 验证**（见 4.3 节），剔除僵尸残留文件。
2. **Step 2 — 映射主会话运行态**：
   - 对存活进程，直接采用 `status` + `waitingFor`（来自 `claude agents --json` / `sessions/<pid>.json`）：
     - `status == "waiting"` → **`wait_input`**，子原因直接映射自 `waitingFor`（`permission prompt` / `input needed` / `sandbox request` / `worker request` / `dialog open` / `goal proposal`）。
     - `status == "busy"` → **`working`**。
     - `status == "idle"` → **`idle`**（后台会话结合 `state`: `done` → `idle`/`finished`；`failed` → `failed`；`stopped` → `finished`）。
3. **Step 3 — 读取主 Transcript 尾部细化上下文（可选增强）**：
   - 按 `cwd` 编码规则定位 `~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl`，仅读取尾部若干 KB（如最后 20~50 行）：
     - 若最新有效记录为 `system(subtype="api_error")` 且 `timestamp + retryInMs > now` → 细化为 **`retrying`（限流/错误退避中）**。
     - 若最新 `assistant` 含未配对的 `tool_use` 块（无对应 `user(tool_result)`）→ 推断当前正在执行或等待审批的具体工具名（如 `AskUserQuestion`、`Bash`、`Agent`）。
     - 若最新记录为 `system(subtype="turn_duration")` 且 `pendingBackgroundAgentCount > 0` → 明确主回合已结束、正处于**等待后台子代理**态。
     - 若最新记录为 `system(subtype="compact_boundary")` 紧接无新回合 → 识别刚刚完成压缩。
4. **Step 4 — 扫描活跃子代理与构建父子拓扑**：
   - 扫描 `~/.claude/projects/<encoded-cwd>/<sessionId>/subagents/` 下的所有 `agent-*.meta.json` 与 `agent-*.jsonl`：
     - `meta.json` 中 **`finished === true`** → 判定该子代理已结束（不标为活跃，除非后续实时 Hook 收到同 `agent_id` 的 `SubagentStart` 表示被恢复）。
     - `meta.json` 中 **缺少 `finished` 字段**（且父会话存活、未在主 Transcript 中找到该 `agentId` 的完成 `task_notification` 或前台 `toolUseResult(status="completed")`）→ 判定为**疑似活跃子代理**，通过 `meta.json.toolUseId` 与 `spawnDepth` 挂载到父节点下，并读取 `agent-<id>.jsonl` 尾部推断其子状态（执行工具中 / 重试中 / 生成中）。
5. **Step 5 — 扫描 Agent Teams 拓扑**：
   - 检查 `~/.claude/teams/session-<sessionId[:8]>/config.json` 是否存在：
     - 若存在，读取 `members[]` 重建 Lead + 所有 Teammates 节点（区分 In-process 与带 tmux pane ID 的 Split-pane 成员；Split-pane 成员通过其独立进程 `sessions/<pid>.json` 关联实时状态）。
     - 读取 `~/.claude/tasks/session-<sessionId[:8]>/` 获取共享任务进度摘要（可选轻量元数据）。

### 4.2 中途接入重建能力边界矩阵

| 重建目标 | 可行性 | 确定性评估与失败条件 |
| :--- | :-: | :--- |
| **所有运行中的交互式 & 后台会话列表** | **确定性高** | `claude agents --json --all` + `sessions/<pid>.json` 覆盖标准 CLI、Desktop、后台会话；**例外**：`claude --bare` 或 `CLAUDE_CODE_SKIP_PROMPT_HISTORY` 仍会建进程，但 `--bare` 不绑定消息 socket 且可能不出现在 peer 列表，需靠 OS 进程表兜底发现 |
| **主会话粗粒度状态（`working` / `wait_input` + 具体等待原因 / `idle` / `done` / `failed`）** | **确定性高** | 由 Claude Code 进程自己维护并写入 `sessions/<pid>.json` 及 `claude agents --json`，无需回放全量历史即可精准得到当前状态与 `waitingFor` 分类 |
| **当前正在执行的瞬态工具名 / 权限弹窗对应工具详情** | **启发式（中）** | Transcript 为**异步落盘**，工具刚发起或刚弹出权限框时 `tool_use` 块可能尚未刷盘；若启用了 `--no-session-persistence` / `CLAUDE_CODE_SKIP_PROMPT_HISTORY=1` 则完全无 Transcript 可读 |
| **活跃 Subagents 列表与直接父子关系** | **中高（启发式兜底）** | 正常运行时 `subagents/agent-<id>.meta.json`（无 `finished: true`）+ `toolUseId` + 主 `turn_duration.pendingBackgroundAgentCount` 准确度很高；**盲区**：1) 若某子代理被强停或异常中止未写入 `finished: true`，会误判为活跃，需结合 `agent-<id>.jsonl` 的 `mtime` 和主会话是否处于 `idle` 做交叉校验；2) `spawnDepth >= 2` 时，所有嵌套子代理文件均平铺在同一个 `subagents/` 目录下，若父子代理的 `tool_use` 记录未解析，无法仅凭文件名得知中间父节点，必须用 `toolUseId` 在父/兄弟 JSONL 中反查定位 |
| **Agent Teams 成员与角色** | **确定性高** | `~/.claude/teams/session-<sid[:8]>/config.json` 实时持久化 `members[]` 与 tmux pane ID；但 In-process Teammate 个体的细粒度 `busy`/`idle` 状态在冷启动瞬间需靠其对应的 `subagents/` JSONL 尾部推断 |
| **历史回放与实时 Hook 流无缝衔接（去重）** | **确定性高** | 快照建立后立刻接管实时 Hook 流：以 `(session_id, agent_id)` 为实体主键；对工具事件以 `tool_use_id` 幂等去重；对状态迁移采用单调时间戳（Hook 到达时间 vs `sessions/<pid>.json` 的 `statusUpdatedAt`）以新覆盖旧（Live Hook 优先于滞后的 Transcript 尾部） |

### 4.3 非托管场景的 Liveness 与 Stale Detection 方案

由于 Claude Code 异常崩溃、被 `SIGKILL`、终端强关或休眠失联时**不会触发 `SessionEnd` Hook**，且 `~/.claude/sessions/<pid>.json` 会残留在磁盘上，Monitor 必须内置三层探活兜底：

1. **进程存在 + 启动时间防 PID 复用校验（强判活，毫秒级）**：
   - 对每个已知会话的 `pid` 执行 `kill(pid, 0)`（Linux/macOS）或进程句柄检查（Windows）。
   - 若 PID 不存在（`ESRCH`）→ 立即判定进程已死亡，将未正常收到 `SessionEnd` 的会话标记为 `crashed` / `disconnected`（后台会话则转查 `claude agents --json --all` 确认是否被 Supervisor 回收为 `done`/`stopped` 或正在重启）。
   - 若 PID 存在，核对 `ps -o lstart= -p <pid>` 与 `sessions/<pid>.json` 中的 **`procStart`** 字段（或校验命令行含 `claude`），防止 OS PID 复用造成的误判。
2. **IPC Socket 可达性探活（中频校验）**：
   - 检查 `sessions/<pid>.json` 中的 `messagingSocketPath` 文件是否存在且可探测（注意不要发送消息以免唤醒或污染会话，仅做 `stat` / 非破坏性连接探活或通过 `lsof` 确认该 PID 仍持有 socket fd）。
3. **心跳租约与假死（Stale / Hang）检测**：
   - 比较 `sessions/<pid>.json` 的 `statusUpdatedAt` / `updatedAt`、主/子 Transcript 文件的 `mtime` 以及最近一次 Hook 到达时间：
     - 若进程存活、`status == "waiting"` → 属于合法人工等待，**不应判定为 Stale**（仅展示已等待时长）。
     - 若进程存活、`status == "busy"` 且连续超过阈值（例如 5~10 分钟）既无 Hook 事件、无 `statusUpdatedAt` 变更、无 Transcript/Subagent JSONL 写入，也无活跃子进程（检查子进程树是否有长耗时 Bash/测试命令）→ 标记为 **`stale / suspected_hung`**（告警而非直接置为 `finished`）。
   - 对 Agent View 后台会话，额外通过 `claude daemon status` 检测 Supervisor 守护进程是否响应（文档注明：macOS/Linux 上 Supervisor 死后约 1 分钟内后台会话将全部停止）。
   - 对 Split-pane Agent Teams，检测 `${TMUX_TMPDIR:-/tmp}/tmux-$(id -u)/claude-swarm-<lead-pid>` 套接字与 `<lead-pid>` 存活状态，识别 Lead 已死但 Teammate 残留的孤儿团队。

---

## 对 `agent-monitor` 协议规范（Map #1）的设计启示

1. **初始四态模型（`idle -> working -> wait input -> finished`）在 Claude Code 上需要两项关键语义扩展**：
   - **`wait_input` 必须携带结构化子原因（`waiting_reason`）**：Claude Code 原生区分 `permission_prompt`、`input_needed`（`AskUserQuestion`/`ExitPlanMode`/MCP `Elicitation`）、`sandbox_request`、`dialog_open`、`goal_proposal`、`worker_request`，对用户决策优先级差异极大。
   - **必须明确区分异常/瞬态分支，或提供状态细分与错误原因**：
     - `StopFailure` / 崩溃失联需要 **`error` / `failed`**（区别于正常结束 `finished`）；
     - 限流退避重试（`system(api_error)` + `quota_auto_resume_*`）与用户中断（`Esc`/`Ctrl-C`）需要清晰的状态迁移语义，否则中断后状态机极易假死在 `working`。
2. **“等待后台子代理”要求顶层聚合与单 Agent 状态分离**：
   - 当主 Agent 触发 `Stop` 但 `background_tasks[]` 非空时，**主 Agent 本身处于等待子任务态（非真正空闲），但顶层会话聚合态仍为 `working`**（与 Claude Code 自身 `SessionState` 将存在运行中后台子代理记为 `status: "busy"` 保持一致）。
   - 当任意子代理或 Teammate 触发 `PermissionRequest`（上浮至主终端）时，**顶层会话聚合态应立即提升为 `wait_input`**。
3. **Claude Code Adapter 必须设计为“Hook Push + 本地状态/Snapshot Pull 混合适配器”**：
   - 仅靠 Settings Hooks 无法覆盖**中途接入**、**用户中断（Esc/Ctrl-C）**、**限流重试中**和**进程崩溃**；
   - 推荐默认策略：**Hooks（`http` 或 `async: true` `command`）作为实时事件主通道** + **`~/.claude/sessions/<pid>.json`（FS Watch）& `claude agents --json --all`（启动快照）作为状态真相校验与中断兜底** + **OS PID/`procStart` 定时探活** + **Transcript 尾部按需补齐（重试/子代理 `meta.json` 关联）**。
