# 接入 Codex

在仓库根目录执行 `npm ci`，再用 Node.js 24 或更高版本运行 `node bin/agent-monitor.js serve`。在同一用户下按需接入以下来源。每个线程统一使用 `codex:<完整线程 ID>`，直接父节点以派生记录为准。

## 转发命令 Hook

在受信任的 Codex `hooks.json` 中合并需要的事件。用 `node -p process.execPath` 和仓库绝对路径替换示例中的两处路径。按 Codex 的提示核对并信任命令。

```json
{
  "hooks": {
    "SessionStart": [{ "hooks": [{ "type": "command", "async": true, "command": "/absolute/path/to/node /absolute/path/agent-monitor/bin/agent-monitor.js hook codex" }] }],
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "async": true, "command": "/absolute/path/to/node /absolute/path/agent-monitor/bin/agent-monitor.js hook codex" }] }],
    "Stop": [{ "hooks": [{ "type": "command", "async": true, "command": "/absolute/path/to/node /absolute/path/agent-monitor/bin/agent-monitor.js hook codex" }] }],
    "SessionEnd": [{ "hooks": [{ "type": "command", "async": true, "command": "/absolute/path/to/node /absolute/path/agent-monitor/bin/agent-monitor.js hook codex" }] }]
  }
}
```

按同一格式可增加 `SubagentStart`、`SubagentStop`、`Interrupt`、`PreToolUse`、`PostToolUse`、`PreModelRequest`、`PostModelRequest`、`PreCompact`、`PostCompact`。命令从标准输入读取单个原生 JSON 对象。旧版 `notify` 的 `agent-turn-complete` 可由宿主转到相同的标准输入。Hook 保留原有审批决定，单独的 `PermissionRequest` 可能由 Guardian 自动处理。采样失败只代表一次尝试。

同一线程优先选能收到 `turn/completed` 的镜像报告回合结束。纯 Hook 接入时可选 `Stop`、`SubagentStop`，其他 Hook 可能继续本轮工作。多个来源重复报告完成可能重复触发分类。

`codex exec` 退出时可能跳过尚未完成的异步 `Stop`。此时监控器可通过 `SessionEnd` 确认实例退出。需要单独观察回合完成时，可为 `SessionStart`、`UserPromptSubmit`、`Stop` 和 `SessionEnd` 省略 `async`，对应命令改用 `hook codex --sync`，将同步上报限制在 50 毫秒内。同步发送 `UserPromptSubmit` 还能让回合开始先于模型采样事件到达。

实测 Codex CLI 0.177.3 的 `exec` 遇到 HTTP 400 时，Hook 只能确认退出。需要区分失败时，已有 app-server 宿主可镜像 `turn/completed`。当原生错误码为 `other` 时，监控显示 `error (unknown)`，错误正文留在宿主。

## 只读接收已有客户端的 app-server 消息

镜像从成功的 `spawnAgent` 或新版 `subAgentActivity(kind=started)` 直接关联父子线程。即使主回合已经结束，子线程的待审批请求仍会让整个会话显示 `waiting_input`。开启 `multi_agent_v2` 时，宿主应一并转发 `item/started` 和 `item/completed`，同一次派生只关联一次。

将宿主已有的双向 JSON-RPC 流复制到 `node bin/agent-monitor.js mirror codex` 的标准输入，每行一个原始对象。每个进程对应一次 app-server 启动。保留数字和字符串请求 ID 的原始类型。原客户端负责订阅、查询和响应，只转发确实交给人处理的审批请求。下面是可直接回放的例子。

```sh
node bin/agent-monitor.js mirror codex <<'JSON'
{"method":"thread/status/changed","params":{"threadId":"demo","status":{"type":"active","activeFlags":["waitingOnUserInput"]}}}
{"method":"item/tool/requestUserInput","id":0,"params":{"threadId":"demo","turnId":"t","itemId":"ask","isBlocking":false,"questions":[]}}
{"method":"serverRequest/resolved","params":{"threadId":"demo","requestId":0}}
{"method":"thread/closed","params":{"threadId":"demo"}}
JSON
```

中途接入时，宿主可按 `thread/loaded/list` 的分页结果提供每个驻留线程的 `thread/read` 响应。需要区分最近回合结果时，同时复制 `thread/turns/list` 的首屏降序请求及响应，推荐 `limit: 1`、`itemsView: "notLoaded"`。仅收到等待标记时，快照保留未知项。明确阻塞由 `serverRequest/resolved` 按线程和请求 ID 逐项解除。收齐当前状态后重连会回放驻留快照。已观察的线程变为 `notLoaded` 时，镜像重新核对当前驻留范围，由 Monitor Core 结合其他来源判断是否失联。避免保存原始镜像日志，原始消息可能包含对话、工具参数和输出。

## 读取磁盘中的活跃会话

运行 `node bin/agent-monitor.js scan codex` 执行一次扫描，或用 `node bin/agent-monitor.js watch codex` 持续核对。默认目录为 `$CODEX_HOME` 或 `~/.codex`。扫描依赖 Python 3 标准库。macOS 使用 `F_GETLK` 查询独占写锁，Linux 通过 `/proc/locks` 匹配设备和 inode。macOS 的 flock 查询返回 PID -1，因此省略进程指纹。

扫描只读打开 `state_5.sqlite` 和可用的 `thread_history_1.sqlite`，从投影记录的字节位置补读当前 Rollout。历史文件和父子关系本身只提供上下文。磁盘来源无法确认实时审批、提问或重试，后台任务也需要独立的等待证据。

- 写锁可能早于索引记录出现。部分线程缺少索引或暂时读不到回合时，`scan` 和 `watch` 以 `scope: "partial"` 发送可读会话。只有本次确认的会话会延长有效期。重连后仍按部分扫描回放，避免把没读到的会话当成已退出。
- 下次完整扫描时，Monitor Core 会对缺失的会话核对其他活跃来源。`scan` 和 `watch` 按配置目录分别核对，不会相互清除会话。
- 写锁目录或主库不可用、所有活跃线程都无法读取时，扫描失败。首次运行命令会报错退出。已在运行的 `watch` 暂停心跳和回放，按原间隔重试。能识别失败线程时，会保留上次状态和时间并报告一次 `turn_boundary`，表示暂时无法确认回合是否结束。

模块导出 `hook(input)`、`createDaemonObserver()` 和异步 `scan({ home, onIncomplete })`。可选回调 `onIncomplete` 会报告未能读取的实例编号。隔离测试可把 `home` 指向临时 Codex 目录。每个镜像使用独立的观察器，调用 `observe(input)` 得到增量消息，调用 `snapshots()` 取得重连快照。直接使用观察器时，传入 `onCoverageLost: () => connection.sync()`，并让连接的 `snapshots` 回调读取观察器缓存。命令行默认接收完整镜像。宿主只能复制部分请求时，在集成代码中用 `createDaemonObserver({ complete: false })`，快照会省略全量阻塞列表。发送前由共享传输层校验、脱敏并截断摘要。
