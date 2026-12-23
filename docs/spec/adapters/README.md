# 分端 Adapter 信号映射与降级规范（v1）

分端规范说明原生信号如何映射到公共协议，以及缺少证据时如何声明观测盲区。先覆盖日常工作流。可逆的实现选择留到开发测试时确定。低频场景先沿用已有降级规则，复现问题后再根据影响和维护成本决定是否补充处理。

- [Claude Code（`claude`）Adapter 映射规范](./claude.md)（[决策记录](https://github.com/TsichiChang/agent-monitor/issues/16)）
- [OpenAI Codex CLI（`codex`）Adapter 映射规范](./codex.md)（[决策记录](https://github.com/TsichiChang/agent-monitor/issues/17)）
- [Google Antigravity（`agy`）Adapter 映射规范](./agy.md)（[决策记录](https://github.com/TsichiChang/agent-monitor/issues/18)）
- [pi coding agent（`pi`）Adapter 映射规范](./pi.md)（[决策记录](https://github.com/TsichiChang/agent-monitor/issues/19)）
- [DeepSeek Harness Web 与 Desktop 只读插件与信号映射](../../usage/dsh.md)

所有分端 Adapter 规范均严格受主规范 [`docs/spec/01`–`05`](../README.md) 与 [`schemas/v1/`](../../../schemas/v1/) 约束。
