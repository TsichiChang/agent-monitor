# 接入 Google Antigravity

在仓库根目录用 Node.js 24 或更高版本执行 `npm ci`，再运行 `node bin/agent-monitor.js serve`。交互式 CLI 推荐组合使用 Hook 和状态栏。已有 ACP 宿主可单独镜像回合和人工请求。同一会话只选一个来源报告回合起止，以免重复通知。

## 配置 Hook 和状态栏

将下例合入工作区 `.agents/hooks.json` 或全局 `~/.gemini/config/hooks.json`。把示例中的 Node 和仓库路径换成本机绝对路径。工具类事件需要 `matcher` 包装，其他事件直接填写命令。

```json
{
  "agent-monitor": {
    "SessionStart": [{"command": "/absolute/path/to/node /absolute/path/to/agent-monitor/bin/agent-monitor.js hook agy"}],
    "PreInvocation": [{"command": "/absolute/path/to/node /absolute/path/to/agent-monitor/bin/agent-monitor.js hook agy"}],
    "PostInvocation": [{"command": "/absolute/path/to/node /absolute/path/to/agent-monitor/bin/agent-monitor.js hook agy"}],
    "PreToolUse": [{"matcher": "*", "hooks": [{"command": "/absolute/path/to/node /absolute/path/to/agent-monitor/bin/agent-monitor.js hook agy"}]}],
    "PostToolUse": [{"matcher": "*", "hooks": [{"command": "/absolute/path/to/node /absolute/path/to/agent-monitor/bin/agent-monitor.js hook agy"}]}],
    "Stop": [{"command": "/absolute/path/to/node /absolute/path/to/agent-monitor/bin/agent-monitor.js hook agy"}]
  }
}
```

[原生 Hook](https://antigravity.google/docs/hooks.md) 的输入用 `hookEventName` 和 `conversationId`。即使监控端离线，`PreToolUse` 也返回 `{"decision":"allow"}`，由后续 Hook 和默认策略继续判定。终止时返回 `{"decision":"stop"}`。

纯 Hook 将 `ask_question` 标记为推断提示（`confidence: "inferred"`），`pending_blockers` 保持为空。短连接用会话 ID 和 `toolCall.id` 的摘要区分提问来源。`PostToolUse` 只撤回对应提问，其他工具返回时继续等待。缺少调用 ID 的提问在同一会话中共用一个提示。漏掉回调时，由回合结束、中断、失败或新一轮开始清理。需要确认每笔人工请求时使用 ACP。

在 `~/.gemini/antigravity-cli/settings.json` 中配置[状态栏](https://antigravity.google/docs/cli/statusline.md)。`stack_with_default` 保留内建显示。已有自定义脚本时，让原脚本把同一份标准输入复制给观察命令并保留原显示输出。

```json
{
  "statusLine": {
    "type": "command",
    "command": "/absolute/path/to/node /absolute/path/to/agent-monitor/bin/agent-monitor.js statusline agy",
    "stack_with_default": true
  }
}
```

状态栏以 `conversation_id` 对齐会话，兼容 `session_id`。`tool_confirmation_pending: true` 表示可见审批弹窗，下一次工作或空闲快照会撤回提示。排队消息数、后台任务数及缺少 ID 的子代理列表都保持在本机。

## 镜像 ACP 消息

由现有宿主把同一条 ACP 连接的双向 JSON-RPC 消息按原顺序复制到 `node bin/agent-monitor.js mirror agy` 的标准输入，每行一个 JSON 对象。宿主保留原通道、审批权和对话内容的处理权。只转发实际需要人工处理的审批。示例展示一次回合和一次表单关闭。

```ndjson
{"jsonrpc":"2.0","id":1,"method":"session/prompt","params":{"sessionId":"main","prompt":[]}}
{"jsonrpc":"2.0","id":"1","method":"elicitation/create","params":{"sessionId":"main","mode":"form","message":"确认","requestedSchema":{"type":"object","properties":{}}}}
{"jsonrpc":"2.0","id":"1","result":{"action":"cancel"}}
{"jsonrpc":"2.0","id":1,"result":{"stopReason":"end_turn"}}
```

- 每条 ACP 连接使用一个 `createAcpObserver()`，调用 `observe(rpc)` 获得事件，监控连接重连时用 `snapshots()` 补报。默认按完整镜像处理，`sessionId` 须与原生会话 ID 对齐。只有宿主局部 ID 或只见部分请求时，在宿主代码中用 `createAcpObserver({ scope: 'editor', complete: false })`，生成 `agy:acp:editor:<sessionId>` 并省略全量阻塞列表。
- [权限选择](https://agentclientprotocol.com/protocol/v1/tool-calls)按请求选项配对。[URL 表单](https://agentclientprotocol.com/protocol/v1/elicitation)接受后继续等待同一 `elicitationId` 的完成通知。双向请求共用同类型同值 ID 且错误响应缺少方向时，观察端跳过这条歧义响应。
- [子会话](https://agentclientprotocol.com/protocol/v1/subagents)沿用自己的 ID，`subagent_update` 的外层会话提供直接父边。`session/load` 期间忽略历史进度，保留实时请求。子会话状态变为 `unknown` 且没有待处理请求时，镜像重新核对当前覆盖范围。Monitor Core 结合其他来源判断是否失联。直接使用观察器时，传入 `onCoverageLost: () => connection.sync()`，并让连接的 `snapshots` 回调读取观察器缓存。问答、工具正文、授权链接和用量留在原通道。

### 追踪独立 ACP 目录里的子代理

agy 1.5.25 可能只报告 `invoke_subagent` 工具调用。工具返回后子代理可以继续运行。`mirror agy` 默认从 `~/.gemini/antigravity-cli` 只读核对父子关系。若宿主用 `agy acp --gemini-dir /path/to/gemini --app-data-dir antigravity-acp` 启动，给镜像指定同一份 `conversation_summaries.db` 所在的目录。

```sh
AGENT_MONITOR_AGY_DATA_DIR=/path/to/gemini/antigravity-acp \
  node bin/agent-monitor.js mirror agy
```

从 `session/prompt` 开始转发。镜像记录已有后代，每秒核对新增或发生变化的子会话。父回合结束后，仍在运行的子代理会继续接受核对。原生 `subagent_update` 状态和挂起的人工请求优先。重启 `serve` 时保持镜像进程运行，即可恢复已观测的父子关系。

直接集成时，向 `createAcpObserver` 传入 [`childIndex: createChildIndex(dataDir)`](../../src/adapters/agy/scan.js)，定期转发 `observer.refresh()` 返回的消息。使用局部 ID 的 `scope` 模式仅采用 ACP 事件。目录不可读或镜像错过回合起点时，子代理可见性取决于原生事件。

实测 agy 1.5.25 在一次 HTTP 400 后，Hook 的 `Stop` 报告了错误，ACP 的 `session/prompt` 返回了 `end_turn`。需要区分这类失败时，优先用 Hook 报告回合结果。

## 扫描已打开的会话

`node bin/agent-monitor.js scan agy` 扫描一次，`node bin/agent-monitor.js watch agy` 持续核对。需能从 PATH 调用 [`agy conversations list --limit 0`](https://antigravity.google/docs/cli/conversations.md)。只查询列表中 `active` 的完整 ID。独立 ACP 会话执行时也可能在列表中显示为 `idle`，这类会话通过已有宿主的消息镜像接入。索引来自 `~/.gemini/` 下的 `antigravity-cli`、`antigravity`、`antigravity-ide`。扫描以只读方式打开支持 WAL 的 `conversation_summaries.db`，按需读取轨迹末尾最多 64 KiB。单独的文件、运行标志、修改时间或组名都不足以建立活跃实例或 Swarm 关系。

列表有效且没有活跃会话时返回空数组。命令失败、列表残缺、活跃 ID 缺索引、索引冲突或读取异常时抛错，调用方跳过本次全量对账。可选参数 `scan({ home, executable, dataDirs })` 分别指定 CLI 的 HOME、可执行文件和要查询的索引根目录数组。自定义目录仍需可由列表核实活跃 ID。只有 ACP 宿主能看到的会话使用镜像接入。
