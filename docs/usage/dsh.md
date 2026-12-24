# 分别接入 DeepSeek Harness Web 和 Desktop

在 AgentDeck 的「设置 → 接入 Agent」中，分别点击「DeepSeek Harness Web」或「DeepSeek Harness Desktop」旁的「接入」。只需接入要使用的一端。两端复用同一个只读插件，各自加载自己的配置。

| 客户端 | `--harness` | 相对 `DSH_HOME` 的配置路径 | 生效方式 |
| --- | --- | --- | --- |
| Web | `dsh` | `profiles/web/cordis.patch.yml` | 下次运行 `dsh web` 时生效，去掉先前加载监控插件的 `--patch` |
| Desktop | `dsh-desktop` | `profiles/desktop/cordis.patch.yml` | 完全退出并重新打开应用，无需安装命令行工具 |

## 用独立仓库配置接入

使用 AgentDeck 时无需执行以下命令。独立使用时，在仓库根目录执行 `npm ci`，选择需要的一端。以下以 Desktop 为例，接入 Web 时把 `dsh-desktop` 换成 `dsh`。

```sh
node bin/agent-monitor.js setup --harness dsh-desktop --dry-run
node bin/agent-monitor.js setup --harness dsh-desktop --yes
node bin/agent-monitor.js status --harness dsh-desktop
node bin/agent-monitor.js serve
```

两端共用一个监听进程，无需启动 `watch`。插件从 `profileContext.name` 识别客户端，使用 `agents` 和 `typertGateway` 读取状态。自定义了 `DSH_HOME` 或 `AGENT_MONITOR_SOCKET` 时，接入程序、监听进程和 DSH 必须使用相同的值。

接入程序将插件的绝对路径登记到所选客户端的配置文件中，`DSH_HOME` 默认为 `~/.dsh`。首次使用前也可以指定客户端进行配置。已有文件在写入前备份到 `~/.agent-monitor/backups/`。再次接入会保留同一条记录，移动仓库后重新运行接入命令即可更新路径。

## 移除或临时停用

运行 `node bin/agent-monitor.js uninstall --harness dsh-desktop --yes` 移除 Desktop 的受管项。改用 `--harness dsh` 只移除 Web 的受管项。重启对应客户端后生效。其他插件、注释和自定义配置会保留。如果目标是符号链接、YAML 无效、同名插件已存在或受管项被手动编辑，程序会报告冲突或错误并跳过写入。请核对对应配置并解决冲突后再试。

临时停用 Web 插件可以运行 `AGENT_MONITOR_DISABLED=1 dsh web`。如果只想试用一次，可以跳过持久接入，在本仓库目录记下 `patch="$PWD/src/adapters/dsh.patch.yml"`，切换到工作目录后运行 `dsh web --patch "$patch"`。

## 核对上报内容

Web 会话使用 `dsh:<session.id>`，Desktop 使用 `dsh-desktop:<session.id>`。即使两端目录和原生 ID 都相同，监控仍分别显示会话。只有 `header.origin` 为 `subagent` 时才按 `parentSession` 汇入父会话。

普通分支独立上报。旧版会话头保留 `parentSession` 时，插件用同一客户端的 `forked_from` 标明直接来源。只有 `isSeeded` 标记时，插件上报 `role: "fork"`，不猜测来源。继承的记录以及分支创建时补写的结束标记不会产生完成提醒。

| 服务端信号 | 监控状态 |
| --- | --- |
| 加载插件时已有的 Agent 或 `agent/created` | 运行中为 `working`，其余为 `idle` |
| `turn/start` | `working` |
| 网关仍在等待 `approval/request` 或 `user-questions/request` | `waiting_input`，区分审批和提问 |
| `turn/end` | 正常完成为 `finished`，取消为 `idle`，失败、策略拦截和超出输出上限为 `error`。忽略恢复或分叉产生的历史标记 |
| `agent/error` | `error`，同一回合只报告一次 |
| 可选的 `sessionStatus.follow` | 当前会话本轮成功完成且 DSH 确认已读时上报 `metadata.completion_read: true`。保留原完成时间，下一轮重置。不会调用 `mark` 修改 DSH。 |
| `agent/disposed` 或卸载插件 | 结束实例。正常完成一个回合时实例仍在线 |

插件每 250 毫秒从 `getPendingRemoteEvents()` 读取 Agent ID 和事件名。同一类型的最后一项消失才清除该类提醒。网关临时不可读时保留上次状态。两次采样之间就结束的请求可能不会显示，请在 DSH 中核对和处理请求。

插件只上报标识、工作目录、父子关系、时间与状态信息。它不接管审批或提问，不转发对话、工具参数、答案和错误原文。监控进程重启时，插件会重连并补发内存快照。DSH 服务重启后，插件只能重建当前活跃状态，不读取历史对话来补报已结束的回合。

可用 `node --test test/dsh.test.js test/dsh-setup.test.js` 验证配置备份、安装卸载、并发会话、子代理、审批、提问、断线恢复和隐私边界。
