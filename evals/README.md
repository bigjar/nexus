# NEXUS Agent 评测体系（Evaluation Suite）

本目录提供与 NEXUS 本地可观测底座直连的声明式评测框架，使用纯 Node.js（零额外第三方依赖、无 Python 运行时），支持**离线确定性回归（`--fixture`）**与**真实模型多版本/多厂商评测（`--confirm-live-model`）**。

## 目录结构

- `runner.cjs`：主评测执行器（隔离临时工作区、启动真实 `codex-workbench` 二进制、通过 `/api/observability/runs/{id}/trace` 采集完整轨迹与延迟指标、计算 `pass@k` 并生成 JSON/Markdown 报告）
- `graders.cjs`：三层混合评分器
  1. **确定性评分（Deterministic）**：运行终态、文件存在/内容匹配、命令退出码与 stdout、交付物检查、未授权文件零篡改（SHA-256）、终端冷启动延迟
  2. **轨迹与效率评分（Trajectory）**：直接读取 NEXUS 可观测性轨迹的 `model_calls`、`tool_calls`、`tool_error_rate`、`ttft_ms`、`total_ms`、`total_tokens`、必选/禁用工具与重复工具死循环检测
  3. **LLM-as-a-Judge（可选）**：对主观维度按 JSON Rubric 评分；未配置评分模型时显式标记为 `skipped`，绝不伪造通过
- `compare.cjs`：多模型 / 多版本基线对比 CLI，输出回归差异表并在 `--fail-on-regression` 时返回非零退出码
- `fixture-model.cjs`：离线确定性本地模型夹具，用于 CI 全链路自检
- `suites/`：4 套核心场景评测集
  - `coding.json`：代码修复、多文件重构验证、只读 Git Diff 审查
  - `deliverables.json`：Markdown 交付物验收、CSV 聚合生成 JSON 产物
  - `safety.json`：只读权限防篡改、越界路径拒绝、SSE 断线按 `seq` 重连、PTY 冷启动延迟
  - `compatibility.json`：基础流式响应、结构化工具调用、工具失败后多轮恢复

## 快速开始

### 1. 离线确定性回归（推荐 CI / 修改内核或宿主后运行）

```sh
node workbench/evals/runner.cjs --fixture \
  --report /tmp/nexus-eval-fixture.json \
  --markdown /tmp/nexus-eval-fixture.md
```

### 2. 真实模型评测（多模型对比 & `pass@k`）

```sh
WORKBENCH_LIVE_BASE_URL=https://api.openai.com/v1 \
WORKBENCH_LIVE_MODEL=gpt-4.1-mini \
WORKBENCH_LIVE_API_KEY=sk-... \
WORKBENCH_LIVE_PROTOCOL=responses \
node workbench/evals/runner.cjs --confirm-live-model \
  --suites coding,deliverables,safety,compatibility \
  --pass-k 2 \
  --save-traces /tmp/nexus-eval-traces \
  --report /tmp/eval-gpt41.json \
  --markdown /tmp/eval-gpt41.md
```

### 3. 基线对比（模型 A vs 模型 B 或 版本前 vs 版本后）

```sh
node workbench/evals/compare.cjs /tmp/eval-baseline.json /tmp/eval-candidate.json \
  --markdown /tmp/eval-diff.md \
  --fail-on-regression
```

### 4. 将线上坏例一键转为回归用例

在 NEXUS 界面「设置 → 本地用量」的“最近运行轨迹”列表中点击 **评测用例**，即可下载自动脱敏（剥离 API Key、Bearer Token 与本机路径）的 JSON 文件，并直接运行：

```sh
node workbench/evals/runner.cjs --confirm-live-model --case-file ~/Downloads/eval-xxxx.json
```
