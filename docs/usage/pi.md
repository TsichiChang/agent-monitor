# 接入 pi

在仓库根目录用 Node.js 24 或更高版本执行 `npm ci`，再运行 `node bin/agent-monitor.js serve`。在另一个终端进入仓库，保存扩展的绝对路径，然后在工作目录启动 pi。

```sh
extension="$PWD/src/adapters/pi.js"
cd /absolute/path/to/project
pi -e "$extension"
```

要让 pi 每次启动都加载扩展，可在 `~/.pi/agent/extensions/agent-monitor.js` 中写入下行，把路径换成仓库的实际位置。临时停用时设置 `AGENT_MONITOR_DISABLED=1`。

```js
export { default } from '/absolute/path/to/agent-monitor/src/adapters/pi.js'
```

扩展在 pi 1.10.0 的 `session_start` 后按 `pi:<pid>:<sessionId>` 建立独立连接。`--no-session` 使用内存会话 ID。切换会话会结束旧实例，`/reload` 沿用原实例并恢复已知结果。监控端重启后，扩展自动重连并发送当前快照。退出时尽力发送终态。断线期间若 pi 已退出，监控端可能只能确认进程失联。

## 识别回合和弹窗

- 一轮从首个 `agent_start` 持续到 `agent_settled`，覆盖工具、自动续跑和排队输入。手动 `!`、`!!` 命令保持 Agent 原状态。只有最终助手回复的文本可进入摘录，传输层会尝试脱敏并保留末尾最多 4096 字节。
- TUI 和 RPC 的 `confirm` 默认记为审批，`select`、`input`、`editor` 记为提问。pi 将嵌套弹窗合并为一次交互，关闭结果记为 `unknown`。单独的 `custom` 可能只是进度界面，需宿主确认有人等待操作。
- 扩展只能看到部分登录、信任、自定义界面和重试过程。缺少实时观察者的会话会被跳过。旧版本缺少 `agent_settled` 时，宿主可补报最终结果。详见[信号映射](../spec/adapters/pi.md)。

## 从已有 SDK 宿主补充证据

使用 SDK 时调用 `session.bindExtensions(...)` 触发扩展启动。下面的代码接在已有会话上，重试来自会话订阅。宿主直接释放会话且缺少 `session_shutdown` 时，用保存的 ID 通知扩展停止续租。

```js
import { observePiSession } from '/absolute/path/to/agent-monitor/src/adapters/pi.js'

const id = session.sessionManager.getSessionId()
const unsubscribe = session.subscribe(event => {
  if (event.type === 'auto_retry_start' || event.type === 'auto_retry_end') {
    observePiSession(id, event)
  }
})
// 宿主执行原有的会话释放流程时
unsubscribe()
session.dispose()
await observePiSession(id, { type: 'session_disposed' })
```

宿主只提交已核实的信号。下表的 `type` 是传给 `observePiSession(id, event)` 的事件名，宿主仍负责原有的输入、审批和超时处理。

| 事件 | 宿主提供的字段 |
| --- | --- |
| `pending_ui_requests` | `requests` 为完整待人工响应的 RPC 请求数组。接管前先发送该表，空表填 `[]`，扩展随后跳过外层弹窗。 |
| `extension_ui_request`、`extension_ui_response` | 沿用原始 `id`。需人工应答的请求加 `human: true`，可用 `purpose` 指定阻塞类别。原响应中的选择值仅用于确认已回答。确认超时关闭后发送 `extension_ui_closed` 和同一 `id`。 |
| `human_prompt`、`human_prompt_end` | 自定义交互使用稳定的 `id`。开始时带 `kind`，取 `permission_approval`、`user_question` 或 `auth_or_trust`，关闭时可带协议中的 `resolution`。 |
| `topology` | 直接提供已核实的 `parent_instance_id` 或 `group_id` 等拓扑字段和 `link_confidence`。共享 PID、共同目录和分叉历史单独保留。 |
| `subagent_wait_start`、`subagent_wait_end` | 同步等待用 `toolCallId` 配对，开始时可附 `childInstanceIds`。对应的原生工具结束事件也能解除等待。 |
| `collaboration_wait` | 在收束前提供 `reason: 'waiting_peer'` 或 `'waiting_subagent'`，表示本轮停下后只等异步回调。 |
| `background_tasks` | 每次提供全量 `tasks` 数组。等待的有限任务需带 `id`、`finite: true` 和 `awaited: true`，可附 `label` 和 UTC `startedAt`。子代理标记 `agent: true`，全部结束发送空数组。 |
| `run_result`、`session_cancelled` | 缺少收束事件时用 `outcome` 提供 `completed`、`aborted` 或 `error`，失败可附 `kind` 和 `fatal`。确认取消整个实例时发送 `session_cancelled`。 |

## 独立宿主按会话转发

已有 RPC 或 JSON 宿主可单独使用下例作为回合上报来源。每个进程和会话组合建立一个观察器。由宿主提供实际 pi 的 `pid`、`sessionId` 和已验证的可选进程指纹 `process`。向 `forward` 传入首次成功的 `get_state` 响应或 JSON 模式的 `session` 头，再传入该会话的实时事件。结束时传入确认的退出信号并调用 `await connection.close()`。

```js
import { createPiObserver } from '/absolute/path/to/agent-monitor/src/adapters/pi.js'
import { createPersistent } from '/absolute/path/to/agent-monitor/src/transport.js'

const monitor = createPiObserver({ pid, sessionId, mode: 'rpc', sourceKind: 'daemon' })
const connection = createPersistent(monitor.source, { snapshots: monitor.snapshots })
function forward(event) {
  for (const message of monitor.observe(event)) connection.send(message)
}
```

JSON 流选择 `mode: 'json'`。已有终端宿主可用独立的 `mode: 'terminal'` 观察器，向已定位的实例传入 `{ type: 'program_status', app: 'pi', state, kind }`，只校准该来源的状态。独立宿主确认进程消失后可只读获取 `crashes.json` 数组，并提交 `{ type: 'crash_log', processGone: true, sessionFile, startedAt, endedAt, records }`。只有会话文件和运行时间区间唯一匹配的 `uncaught_exception` 或 `fatal_error` 才计为崩溃。扩展自身随 pi 退出，退出后的核对依赖仍在运行的宿主。
