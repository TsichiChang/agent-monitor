# Agent Monitor

在本机观察 Claude Code、Codex、Antigravity、pi、DeepSeek Harness（Web / Desktop）、OpenClaw（本机交互式 TUI）和 Hermes（本机交互式 CLI/TUI）。各端 Adapter 把原生信号送到同一个 Unix socket，Monitor Core 按实例归约，并输出每个 Session 的聚合状态。所有输入、审批和进程管理都留给原客户端。

## 跑通一个回合

在 macOS 或 Linux 安装 Node.js 24 或更新版本。Codex 磁盘扫描和完整测试还需要 Python 3 标准库。在仓库根目录执行以下命令。安装时会把仓库的 JSON Schema 编译为本地校验器，供 Hook 直接使用。

```sh
npm ci
node bin/agent-monitor.js serve
```

在第二个终端进入同一目录，模拟三次 Claude Code 回调。示例仅向本机发送观测事件。

```sh
for event in UserPromptSubmit Stop SessionEnd; do
  printf '{"hook_event_name":"%s","session_id":"demo"}\n' "$event" |
    node bin/agent-monitor.js hook claude
done
```

第一个终端每行输出一份完整的 [MonitorSnapshot](schemas/v1/read-model.schema.json)。示例实例为 `claude:demo`，依次进入 `working`、`finished (turn_completed)` 和 `finished (exited)`。用 Ctrl-C 结束监听。只想看会话主态时，可以直接把输出交给 `jq`。

```sh
node bin/agent-monitor.js serve | jq --unbuffered -c \
  '.sessions[] | select(.archived == false) | {session_id, aggregated_state, attention_instances}'
```

### 在宿主进程中运行

命令行的 `serve` 默认只接收事件。宿主应用也可以直接调用 [`serve()`](src/serve.js)，指定要定期扫描的客户端。下面的示例在父进程关闭标准输入时停止扫描并释放 socket。

```js
import { serve } from './src/serve.js'

await serve({ parentInput: process.stdin, harnesses: ['claude', 'codex', 'agy'] })
```

内置扫描首次失败时会重试。命令行单独运行 `watch` 时，首次失败会报错退出。运行中扫描失败时，已有会话按原有存活规则处理，避免把读取失败当成空列表。

宿主也可以用 `scanners` 传入额外扫描器。每个扫描器提供客户端类型 `harness`、独立配置目录 `profile` 和异步方法 `scan({ signal, onIncomplete })`。返回值是已读到的快照数组。只读到部分会话时调用 `onIncomplete()`，避免遗漏的会话被当成已退出。不同目录各自核对会话。

同一次读取收到的批量扫描记录会合并输出。即使扫描尚未结束，已确认的会话也能显示。回合开始和结束等实时事件仍逐条输出。输出管道阻塞时，恢复后只补发最新快照。

## 接入真实客户端

`setup`、`status` 和 `uninstall` 处理 [`src/harnesses.json`](src/harnesses.json) 中标记为 `setup` 的工具。[DSH Web 与 Desktop](docs/usage/dsh.md) 分别使用 `dsh` 和 `dsh-desktop`，可以独立接入、查看状态和移除。

### 一键自动接入

在 macOS 或 Linux 的仓库根目录直接运行一键接入命令（新克隆仓库尚未执行 `npm ci` 也可直接启动）。命令会自动探测本机 `PATH` 中已安装的 **Harness**（`claude`、`codex`、`agy`、`pi`、`dsh`、`openclaw`、`hermes`），并通过 Desktop 的配置目录识别 DSH Desktop。接入程序按需安装依赖或编译校验器，预览待变更文件并在写入前备份至 `~/.agent-monitor/backups/<timestamp>/`（OpenClaw 客户端密钥文件仅在 `~/.agent-monitor/openclaw/` 托管，卸载时直接清除而不写入备份）。

```sh
npm run setup
node bin/agent-monitor.js setup --dry-run
node bin/agent-monitor.js status
node bin/agent-monitor.js uninstall
```

常用参数（均支持 `--flag value` 与 `--flag=value`）：

- `--harness <list>`：指定目标 **Harness**，可逗号分隔或多次传入（例如 `--harness claude,codex`）。
- `--dry-run`：仅展示探测结果与待变更文件摘要，不执行依赖安装或文件写盘。
- `--yes` / `-y`：跳过确认提示。未指定 `--harness` 时，`setup` 默认接入 `PATH` 中的工具和已有配置目录的 DSH Desktop，`uninstall` 默认清理已接入的工具。
- `--hook-runtime <node|bun>`（仅 `setup`）：指定写入 Hook 与状态栏配置的执行器，默认使用当前 `node` 绝对路径；指定 `bun` 时需本机 `PATH` 存在 `bun`。
- `--sync`（仅 `setup`）：按下方约定对 `claude` / `codex` 的 `SessionStart`、`UserPromptSubmit`、`Stop`、`SessionEnd` 移除 `async` 并追加 `--sync`。

合并写入会保留已有其他配置项与自定义 Hook 组，重复执行 `setup` 保持幂等；`uninstall` 仅精准移除受管条目并在修改或删除前自动备份。若需手动配置或了解各端细节，可继续查看下表与各端文档。

### 手动配置与各端说明

| 客户端 | 实时信号 | 启动时已有的会话 |
| --- | --- | --- |
| [Claude Code](docs/usage/claude.md) | Settings Hooks | `scan claude` 或 `watch claude`，读取 `claude agents --json --all` |
| [Codex](docs/usage/codex.md) | Hooks 或已有宿主转发的 app-server 消息 | `scan codex` 或 `watch codex`，核对系统写锁和线程记录 |
| [Antigravity](docs/usage/agy.md) | Hooks、CLI 状态栏或已有宿主转发的 ACP 消息 | `scan agy` 或 `watch agy`，按活跃列表核对会话库 |
| [DSH Web](docs/usage/dsh.md) | Web 配置自动加载只读插件，也支持临时 `--patch` | 读取当前 Agent 和待处理请求，重连时发送快照 |
| [DSH Desktop](docs/usage/dsh.md) | 完全退出并重新打开应用，Desktop Host 自动加载插件 | 单独上报桌面会话和待处理请求 |
| [pi](docs/usage/pi.md) | 在 pi 中加载只读 Extension | 从扩展内存发送快照，断线后自动重连 |
| OpenClaw（本机交互式 TUI） | `openclaw tui --local` / `chat` 由托管只读插件直报；默认 `openclaw tui` 经显式启用的本机 Gateway WS 只读订阅（过滤 IM/WebChat/Cron/Heartbeat，含权威 `exec.approval` 审批态） | 连接本机 Gateway 时通过 `sessions.list` 与审批列表对账活跃 `mode: "tui"` 会话 |
| Hermes（本机交互式 CLI/TUI） | 单目录纯 Python 标准库只读插件（`$HERMES_HOME/plugins/agent-monitor/`），自动静默跳过 Gateway、Cron 与非交互一次性命令 | 进程内常驻连接维护活跃会话，断线重连后补发快照 |

- 在 Hook 配置中使用 Node 和脚本的绝对路径。用 `node -p process.execPath` 确认 Node 路径。`hook` 和 `statusline` 读取单次标准输入，观测端离线时直接退出。`AGENT_MONITOR_DISABLED=1` 可临时停用 Adapter。
- Claude 和 Codex 的异步 Hook 默认预算为 200 毫秒。`claude -p` 和 `codex exec` 可能在异步回调前退出。需要观察完整回合时，在 `SessionStart`、`UserPromptSubmit`、`Stop`、`SessionEnd` 的宿主配置中移除 `async`，并在对应命令末尾加 `--sync`，例如 `node bin/agent-monitor.js hook codex --sync`。同步回调和 agy 的预算为 50 毫秒。高负载下，超时的回调会丢弃本次上报。
- `scan` 执行一次。`watch` 首次接入后每 5 秒重新扫描一次。每个配置目录独立核对活跃会话。可在另一个终端运行 `node bin/agent-monitor.js watch codex`。
- `mirror codex` 和 `mirror agy` 从标准输入读取宿主转发的双向 JSON-RPC 消息副本，每行一个对象。原客户端继续处理原始流和审批。同一实例选一个来源报告回合起止，其他来源用于补充缺失信号。
- 纯 Hook 从下一条可见事件开始观察。来源只能推测时，查看实例的 `confidence` 和 `blind_spots`。例如 Codex 的 `PermissionRequest` 也可能由其他 Hook 自动处理，单独看到它会保留原状态。

进程启动耗时受操作系统调度和运行时安装方式影响，整个同步命令偶尔会超过 50 毫秒。需要稳定跟踪审批时，优先使用已有宿主的常驻镜像或 pi 扩展。若本机已有 Bun，也可只用它运行 `hook` 和 `statusline`。下面的命令在 macOS 上用 Bun 1.4.5 验证过。两项参数分别关闭自动读取工作目录的环境文件和自动安装依赖。安装、监听和扫描仍使用 Node.js。

```sh
/absolute/path/to/bun --no-env-file --no-install /absolute/path/to/agent-monitor/bin/agent-monitor.js hook agy
```

## 选择传输路径

所有进程使用同一用户、同一条路径。显式指定 `AGENT_MONITOR_SOCKET` 时用独立目录中的绝对路径。默认依次选用 `$XDG_RUNTIME_DIR/agent-monitor/ingest.sock` 和 `$HOME/.agent-monitor/ingest.sock`。目录权限为 `0700`，socket 为 `0600`。入口单向接收 UTF-8 NDJSON，单帧含换行最多 64 KiB。状态只保存在内存中。

## 在应用中读取状态

命令行默认按客户端的明确事件判断回合结果。嵌入应用时，可以给 [MonitorCore](src/core.js) 传入自己的 `classify(excerpt, context)`，返回 `waiting_input` 或 `finished`，也可返回 Promise。只有实时回合结束并附带摘录时才调用。默认 5 秒超时，判定失败时按正常回合完成处理。

下面的例子在仓库根目录下用 ES 模块运行。每个 socket 同时只运行一个监听器。`tick()` 驱动探活、分类超时和会话归档，`core.snapshot()` 返回独立的规范快照。读取活跃会话时筛选 `archived === false`。

```js
import { MonitorCore } from './src/core.js'
import { probeProcess } from './src/process.js'
import { listen } from './src/transport.js'

const core = new MonitorCore({ probe: probeProcess })
const endpoint = await listen(core)
const timer = setInterval(() => core.tick(), 100)
process.once('SIGINT', async () => {
  clearInterval(timer)
  await endpoint.close()
  console.log(core.snapshot())
})
```

## 验证实现

```sh
npm test
npm run conformance
```

[主规范](docs/spec/README.md)定义六态、拓扑、探活和传输。[各端映射](docs/spec/adapters/README.md)说明各来源的能力与盲区。[一致性向量](conformance/v1/README.md)使用虚拟时钟、探活结果和分类结果验证行为。测试默认使用本地输入和临时 socket。
