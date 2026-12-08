# 分端 Adapter 信号映射与降级规范（v1）

本目录用于存放四个 v1 一等公民 **Harness** 的逐项原生信号映射、标识构造、探活实现、冷启动真源读取与 **Observability Blind Spot** 降级规范：

- `claude.md` — Claude Code（`claude`）Adapter 映射规范（由 [#16](https://github.com/TsichiChang/agent-monitor/issues/16) 定稿）
- `codex.md` — OpenAI Codex CLI（`codex`）Adapter 映射规范（由 [#17](https://github.com/TsichiChang/agent-monitor/issues/17) 定稿）
- `agy.md` — Google Antigravity（`agy`）Adapter 映射规范（由 [#18](https://github.com/TsichiChang/agent-monitor/issues/18) 定稿）
- `pi.md` — pi coding agent（`pi`）Adapter 映射规范（由 [#19](https://github.com/TsichiChang/agent-monitor/issues/19) 定稿）

所有分端 Adapter 规范均严格受主规范 [`docs/spec/01`–`05`](../README.md) 与 [`schemas/v1/`](../../../schemas/v1/) 约束。
