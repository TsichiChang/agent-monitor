# 观测 Claude Code

在仓库根目录用 Node.js 24 或更高版本执行 `npm ci`，再运行 `node bin/agent-monitor.js serve`。在另一终端执行 `node bin/agent-monitor.js watch claude`，或用 `node bin/agent-monitor.js scan claude` 扫描一次。扫描调用 [`claude agents --json --all`](https://code.claude.com/docs/en/agent-view#read-session-state-from-a-script)，需要在 `PATH` 中找到 Claude Code。

## 接收实时事件

在 [Claude Code Settings Hooks](https://code.claude.com/docs/en/hooks) 中为每个事件配置同一条命令。下面演示两个事件，替换示例中的 Node 和仓库绝对路径后合并到现有配置。转发器读取标准输入，静默退出。

```json
{
  "hooks": {
    "SessionStart": [
      { "hooks": [{ "type": "command", "command": "/absolute/path/to/node /absolute/path/to/agent-monitor/bin/agent-monitor.js hook claude", "async": true }] }
    ],
    "Stop": [
      { "hooks": [{ "type": "command", "command": "/absolute/path/to/node /absolute/path/to/agent-monitor/bin/agent-monitor.js hook claude", "async": true }] }
    ]
  }
}
```

按下表补齐事件。命令收到事件时，Claude 已经在标准输入的 `hook_event_name` 中给出名称。

| 目的 | 事件 |
| --- | --- |
| 会话与回合 | `SessionStart`、`UserPromptSubmit`、`Stop`、`StopFailure`、`Interrupt`、`SessionEnd` |
| 工具与审批 | `PreToolUse`、`PermissionRequest`、`PermissionDenied`、`PostToolUse`、`PostToolUseFailure`、`PostToolBatch` |
| MCP 与压缩 | `Elicitation`、`ElicitationResult`、`PreCompact`、`PostCompact` |
| 子代理与团队 | `SubagentStart`、`SubagentStop`、`TeammateIdle` |

- [`Interrupt`](https://code.claude.com/docs/en/hooks#interrupt) 需要 Claude Code 2.1.335 或更新版本。终端 Esc 和 SDK 的中断请求都会触发主会话的 `source=user, reason=stop`。收到后立即清除本轮审批和提问，进入 `idle (user_interrupted)`。带 `agent_id` 的子代理中断会保留主会话当前状态。
- 常驻会话推荐异步 Hook。一次性 `claude -p` 进程可能在异步 Hook 送达前退出。需要同步上报的事件可省略 `async`，并使用 `hook claude --sync`。同步预算为 50 毫秒，进程启动慢时可能丢失事件，可同时运行 `watch claude` 定期核对状态。
- `StopFailure` 可以确认请求失败。实测 Claude Code 2.1.346 在 `-p` 模式收到 HTTP 400 时，只触发了 `SessionEnd(reason=other)` 作为结束信号。这时监控显示 `finished (exited)`，具体失败原因请看 Claude 的命令输出。
- `AskUserQuestion` 和 `ExitPlanMode` 由 `PreToolUse` 记录调用 ID。普通审批缺少 ID 时，用实例、提示 ID、工具名和参数的 SHA-256 摘要关联。只有 `PostToolBatch` 中具有同一提示 ID 且参数唯一匹配的调用可解除该项。重复调用、缺 ID 的 MCP 表单和缺失的手动拒绝事件等待回合结束或中断清理。
- 只发送展示字段和脱敏后的回复末尾摘录。工具参数只参与本地匹配，命令、工具输出和日志原文均留在本机。

## 核对扫描结果

扫描保留完整 `sessionId`，包括 Claude 仍标记为 `working` 或 `blocked` 的后台会话。已结束的历史记录只用于核对上次成功扫描见过的实例。命令失败或列表不完整时整次扫描报错。扫描会尝试从 Claude 配置目录的 `sessions/` 核对进程与状态时间，从 `teams/` 核对成员关系。默认目录为 `$CLAUDE_CONFIG_DIR` 或 `~/.claude`。

对已核验宿主进程的工作中会话，扫描会按需读取 `projects/` 下的子代理元数据和每份相关日志末尾最多 64 KiB。先用本轮 `Agent` 调用 ID 恢复直接子节点，再用 `parentAgentId` 找到活跃父代理，核对其日志中的 `toolUseId`，逐层恢复嵌套关系。扫描会保留本轮有明确 API 错误的失败子节点。日志缺失或调用超出读取范围时，实时 Hook 可用 `PostToolUse(Agent)` 返回的 `agentId` 补齐关系。

CLI 快照只能看到粗粒度等待原因。普通后台 shell、定时唤醒和内部辅助任务允许回合正常结束。瞬态重试、有限后台任务的实际等待关系和缺少明确归属的子代理可能无法还原。

在隔离测试里可以调用 `await scan({ command, configDir, now, fingerprint })`。四个参数都可省略，分别为 Claude 可执行文件路径、配置目录、返回 Unix 毫秒的函数和按 PID 查询进程指纹的函数。
