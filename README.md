# @linhey/dsh-codex-agent

把本机 Codex Agent（`codex app-server --stdio`）包成 DSH 标准 `LlmAdapter` 的插件：DSH 里直接选择 provider `Codex`、Codex 模型（如 `GPT-6.2 Sol`）和推理强度，每次模型调用都真实驱动一个 Codex turn，由 Codex 自己执行线程、工具、审批与沙箱。

> 定位：**纯 DSH LlmAdapter**。不再提供模型工具（`codex_ask` 等）或对外服务，也不支持在 DSH 之外独立使用；无用的能力已砍掉。

> 兼容：DSH `^0.3.0-rc.5 || ^0.4.0-rc.1`（`engines.dsh`）；已在 DSH `0.4.0-rc.1` 隔离 headless profile 实测模型目录、推理强度与真实会话。

## 做什么

- 向 DSH 的 `llm` 服务注册一个 `LlmAdapter`（默认路由 `codex`）。
- `listModels` / `resolveModel` 从 Codex app-server 的 `model/list` 动态读取可见模型目录（当前 Codex 0.180 返回 25 个模型），并把每个模型公布的推理强度（`low` / `medium` / `high` / `xhigh` / `max` 等）转换为 DSH `reasoning` 元数据；默认 200,000 token 上下文窗口（可配 `contextWindow`）。目录结果缓存 5 分钟（`modelCatalogTtlMs`）。
- `stream(options)` 把 DSH 模型请求映射为 Codex turn：
  - 将 DSH 选中的 `options.model` 和 `options.reasoningEffort` 分别作为 `model` / `effort` 传给 `turn/start`，切换模型或推理强度从下一次请求生效；历史遗留的别名模型 `codex`（`modelId` 配置）不传 `model`，使用 Codex 自身配置默认值。
  - 取 `messages` 尾部连续 `user` 消息的 `text` 块作为本轮输入（Codex 自己维护 thread 历史）。
  - 按 `options.sessionId` 绑定持久 Codex thread：首次 `thread/start`，后续 `thread/resume`；状态落在 `${stateDir:-$DSH_HOME/codex-agent}/state.json`，跨 DSH / app-server 重启仍可恢复；resume 失败会自动回退新开 thread 并记录告警。
  - 带 `purpose` 的辅助请求（会话标题、摘要等）或没有 `sessionId` 的请求使用 `ephemeral: true` 的一次性 Codex thread，不写入会话绑定，也不污染持久 thread。
  - cwd 从 DSH `sessions` / `workingDirectory` 服务解析，回退 `cwd` 配置或 `process.cwd()`。
- 同一个 DSH 会话同时只允许一个 Codex turn；并发请求以 `LlmError` 失败。
- 取 Codex `final_answer` > `partial_answer` > 无 phase > 最新 agent message 作为最终回答。turn 完成后一次输出 `block-start` → `text-delta` → `block-end` → `usage` → `finish(stop)` 单个文本块（不做半截流式展示）。
- `thread/tokenUsage/updated` 的 `last` 计数映射为 DSH `TokenUsage`：`inputTokens = inputTokens - cachedInputTokens - cacheWriteInputTokens`，缓存输入/缓存写/推理 token 分别进 `cacheReadTokens` / `cacheWriteTokens` / `reasoningTokens`。
- 被打断或失败时抛 `LlmError`：取消 → `ABORTED`；超时 → `TIMEOUT`；server 退出 → `TRANSPORT`；登录/认证错误 → `AUTH`；无回答 → `EMPTY_RESPONSE`；其他 → `SERVER` / `INVALID_REQUEST`。由 DSH `LlmRuntime` 转成终端 `finish`。
- 常驻并复用 `codex app-server --stdio` 进程，按 cwd 池化，空闲或超过 `maxServers` 时回收。
- 审批桥接：`item/commandExecution/requestApproval`、`item/fileChange/requestApproval` 经 DSH `approval.request({ agent, toolName, reason, signal })` 询问用户：`allowed-once → accept`、`cancelled → cancel`、其他或无 agent/桥接失败 → `unattendedApproval`（默认 `decline`，可配 `cancel`）；`approvalPolicy: never` 时直接走无人值守决定。
- 其他 Codex 请求：权限申请返回空权限并拒绝、`requestUserInput` 返回空答案、MCP elicitation 返回 `decline`。

## 安装与使用

```sh
dsh plugin --profile desktop add link:/absolute/path/to/DSH-plugins/plugins/codex-agent
# 重启 DeepSeek Harness 后，在模型选择器里选 provider 「Codex」、具体模型与「推理」强度
```

也可在 profile 的 `cordis.patch.yml` 里固定默认模型：

```yaml
- id: agent-default-model
  config:
    provider: codex
    model: gpt-6.2-sol
```

安装前确认本机 Codex 可用：

```sh
codex --version
codex app-server --stdio   # 能等待 JSON-RPC 输入即可
```

## 配置

`cordis.patch.yml` 默认值（均可覆盖）：

| 项 | 默认 | 说明 |
| --- | --- | --- |
| `provider` | `codex` | 注册到 DSH 的 provider 路由名 |
| `modelId` / `modelName` | `codex` / `Codex` | 读取 Codex 模型目录失败时的回退模型 ID / 显示名；正常时模型目录来自 Codex `model/list` |
| `displayName` | `Codex` | provider 显示名 |
| `contextWindow` | `200000` | `resolveModel` 返回的上下文窗口（Codex `model/list` 不提供该字段） |
| `defaultReasoningEffort` | 空 | 模型默认推理强度；空则用 DSH「提供方默认」，不传 `effort`，沿用 Codex 配置（当前 `high`） |
| `modelCatalogTtlMs` | `300000` | Codex 模型目录缓存时间；`0` 每次重新读取 |
| `command` | 自动探测 | 空则按 `CODEX_BIN` → `~/.local/bin/codex` → `/opt/homebrew/bin/codex` → `/usr/local/bin/codex` → `~/.cargo/bin/codex` → profile `node_modules/.bin/codex` → `codex` 查找 |
| `args` | `[]` | 追加在 `app-server --stdio` 之后的参数 |
| `env` | `{}` | 追加给子进程的环境变量 |
| `codexHome` | 空 | 设置 `CODEX_HOME` |
| `codexModel` | 空 | 传给 Codex `thread/start` / `thread/resume` 的模型（兼容旧键 `defaultModel`） |
| `approvalPolicy` | `on-request` | `untrusted` / `on-request` / `never` |
| `sandbox` | `workspace-write` | `read-only` / `workspace-write` / `danger-full-access` |
| `requestTimeoutMs` | `120000` | 单条 JSON-RPC 请求超时（`turn/start` 只等受理，不等整个 turn） |
| `turnTimeoutMs` | `1800000` | 单个 Codex turn 上限 |
| `interruptGraceMs` | `5000` | 发出 `turn/interrupt` 后等待终态的兜底时间 |
| `idleEvictMs` | `900000` | 空闲 app-server 回收时间；`0` 只按 `maxServers` 回收 |
| `maxServers` | `4` | 同时存活的 app-server 进程上限 |
| `unattendedApproval` | `decline` | 无法询问 DSH 时的审批决定：`decline` / `cancel` |
| `stateDir` | 空 | 状态目录；空则 `$DSH_HOME/codex-agent` |
| `cwd` | 空 | 解析不到 DSH 会话工作目录时的回退目录 |

## 已知边界

- 只支持文本模型调用，模型目录中的 `image` 模态不对外声明；DSH 传入的 `tools`、`system`、`temperature`、`maxTokens`、`stop` 等不转发，工具循环与系统行为由 Codex 自己负责。
- 上下文窗口统一按 `contextWindow` 配置返回，不从 Codex 模型目录读取（`model/list` 协议未提供）。
- 答案是 Codex turn 完成后的整段文本，不在 DSH 侧逐 token 流式呈现。
- 同一 DSH 会话不并行执行多个 Codex turn。
- 真实 app-server 在 thread 还没有 rollout（例如 turn 从未成功启动）时 `thread/resume` 会报 `no rollout found`，驱动会自动回退到 `thread/start` 并记录告警。
- 需要本机已完成 Codex 登录 / provider 配置；未登录时 Codex 返回错误，适配器映射为 `LlmError` 抛出。
- Codex 进程以 DSH 宿主用户身份运行，使用 Codex 自己的沙箱策略（默认 `workspace-write`）；它不是 DSH 文件沙箱的延伸。

## 验证

- `node --test test/*.test.mjs`：20 项通过（假 app-server 子进程）——Codex 模型目录与推理强度映射、配置默认强度、选中的 model/effort 透传到 `turn/start`、DSH 请求到 Codex turn 的流式块与 usage 映射、cwd/agent 服务解析与审批桥接、辅助请求 ephemeral thread 不落盘、失败码映射、thread 复用与跨驱动重启 resume、并发与 abort/interrupt 兜底、审批 accept/decline/cancel、server 崩溃恢复、resume 失败回退。
- 真实 Codex 0.180.0：`model/list` 返回 25 个模型及各自推理强度；通过适配器选 `gpt-6.2-sol` + `high` 发起真实 turn 返回 `EFFORT_OK`，线程绑定模型更新为 `gpt-6.2-sol`。
- 真实 DSH Desktop 0.3.0-rc.5 隔离 `headless` profile：目录探针确认 provider `codex` 返回 25 个模型，`gpt-6.2-sol` 的 `resolveModelInfo` 含 `low/medium/high/xhigh/max` 推理强度；运行真实会话返回 `MODELS_OK`。