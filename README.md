# 记忆摘要（dsh-memory-summary）

面向 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai) 的记忆摘要插件：在有内容的对话结束后，用辅助模型把**用户的长期个人信息**整理成一份精简、可读的背景说明，并在之后的请求里作为「背景资料，不是指令」注入；支持历史摘要与恢复、只读 DSH Memory Hub 同步，以及左侧边栏 `记忆摘要` 主面板。

本仓库是独立第三方插件，**不是 DeepSeek Harness 官方组件**。当前版本为 `0.1.1`，面向 DSH `0.4.0-rc.1` 验证；更新记录见 [CHANGELOG.md](CHANGELOG.md)。

## 功能

- **自动摘要**：监听根会话的 `turn/end`（仅 `completed`），按会话防抖合并（默认 2 秒，最长等待 30 秒）；只抽取真实用户与助手的文本，不读取注入上下文、工具调用/结果或推理内容。模型返回 `update` 时整份替换摘要，返回 `noop` 时保持原样。
- **长期记忆范围**：只记录稳定的个人信息（背景、偏好与厌恶、习惯、重要关系、长期目标与约定、长期交流经验）。项目进展、任务状态、版本、路径、代码和配置、测试验证、交付物、待办、提示词/摘要自身以及助手行为都不写入；没有长期新信息就 `noop`。只有用户本人明确说出的内容才算事实；引用、示例、截图、他人记忆摘要、文档和日志等仅是素材。
- **称呼方式**：只在有可靠依据时，在摘要中记录用户希望被怎样称呼；没有可靠依据时保持中性，不猜测、不预设固定称呼。自动摘要与 Memory Hub 手动同步共用同一规则。
- **历史摘要与恢复**：每次替换前自动留档，默认保留最近 10 份；可在页面查看、恢复并再次撤销。恢复只读本地状态，不调用模型。
- **DSH Memory Hub 同步**：手动触发时只读当前工作区可见的 `accepted` 条目，再让辅助模型筛选出长期个人信息并重写摘要；不自动同步、不写 Hub。
- **辅助模型**：默认跟随 DSH 的辅助模型设置，也可在「记忆摘要」页面从 DSH 当前可调用的模型目录里选择一个模型，仅用于本插件。每次摘要或同步都是一次**无工具的单轮辅助模型调用**（固定提示词 + 摘要 + 近期对话/来源材料），不会加载 Agent 工具表。
- **界面**：左侧边栏「记忆摘要」入口直接打开主面板，设置页也有同一页面；可配置辅助模型、自动摘要开关、每日自动调用上限与最小间隔。
- **精简呈现**：摘要与页面不显示版本号，不保存关键词线索；每份摘要是一篇短小的连贯文章，而不是日志或条目清单。

## 环境要求

- DeepSeek Harness `0.4.0-rc.1`（`package.json` 的 `engines.dsh` 为 `^0.4.0-alpha.1`）。
- 运行插件不需要额外第三方运行时依赖：`packages/adapter-dsh` 只使用 Node 内置模块和 DSH 提供的 Cordis/React 服务。
- 开发与测试需要 Node.js 20.3+（在 DSH 自带的 Node 24 上验证）。

## 安装

发布包是自包含的 tarball（包含适配层与 core 源码，无安装脚本）：

```text
dsh plugin --profile web add <发布包路径>/dsh-memory-summary-0.1.1.tgz
dsh --profile web
```

也可以在 DSH 的 `desktop` profile 中通过插件管理器安装发布包。发布前请先在隔离或自定义 profile 中验证；不要手动修改 profile 的依赖或锁文件。

打包命令（仓库根目录）：

```text
node tools/release/pack.mjs
```

生成文件位于 `release/dsh-memory-summary-<version>.tgz` 和同名 `.sha256` 校验文件（`release/` 不入库，发布包作为 GitHub Release 附件提供）。

## 配置项

在目标 profile 的 `cordis.patch.yml` 中覆盖 `dsh-memory-summary` 行的 `config`（只写要修改的值）：

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| `autoUpdate` | `true` | 是否在完成的对话回合后自动调用辅助模型；`false` 时手动同步/恢复仍可用 |
| `dataDir` | `$DSH_HOME/memory-summary` | 状态目录；没有 `DSH_HOME` 时回退 `~/.dsh/memory-summary` |
| `workspaceRoot` | 未设置 | 可选显式工作目录，用于固定工作区或隔离测试；后续会话的真实 cwd 可能覆盖它 |
| `debounceMs` | `2000` | 自动摘要防抖（毫秒，0–600000） |
| `maxDebounceWaitMs` | `30000` | 连续回合最长等待（毫秒，0–600000） |
| `maxTranscriptChars` | `16000` | 每次抽取的近期真实对话最大字符数（最小 500） |
| `summaryMaxTokens` | `4096` | 辅助模型单次输出 token 上限（最小 64） |
| `recentWindowDays` | `60` | 近期窗口参考天数（最小 1） |
| `snapshotLimit` | `10` | 历史摘要保留数量（1–50） |
| `memorySyncMaxChars` | `80000` | 手动 Hub 同步来源材料的最大字符数（2000–400000） |

摘要正文不设字符硬上限，生成规模仍受模型输出 token 上限和输入材料大小约束。`autoUpdate` 默认开启，每次自动触发或手动同步都会调用一次辅助模型（`noop` 也算一次调用），请留意模型费用与调用次数；页面提供开关、每日上限和最小间隔。

## 隐私与数据说明

- **发送给模型的内容**：自动摘要时，插件将固定的摘要提示词、当前摘要和近期真实用户/助手对话（默认最多 `maxTranscriptChars: 16000` 字符）发送给你配置的辅助模型提供方；手动 Hub 同步时还会发送当前工作区可见的已审核 Hub 条目（默认最多 `memorySyncMaxChars: 80000` 字符）。不发送工具调用/结果、推理内容、注入上下文或技能目录。模型由你选择，数据到达该模型提供方后的处理遵循其条款。
- **本地状态**：摘要正文、历史摘要（默认 10 份）、各会话 cursor、自动摘要计数与最近错误、辅助模型选择保存在 `$DSH_HOME/memory-summary/state.json`（或 `dataDir`）。这些内容是**明文**，请像保护个人笔记一样保护该目录；插件不做加密、云同步或任意路径导出/导入。
- **凭据**：插件不读取 DSH 的凭据文件，也不把 API key 写入状态或日志；`lastError` 会截短并脱敏 `Bearer`/`sk-` 形态的字符串。
- **自动行为**：自动摘要默认开启，并在对话结束后后台调用辅助模型；可在页面关闭，或把配置 `autoUpdate` 设为 `false`。手动同步只在点击时发生；Hub 来源只读。
- **本地接口**：页面只访问同源的 `/memory-summary/api`。该接口仅在 DSH 本机 Web 服务上注册，并校验本机回环 socket、Host/Origin、动作头和请求体大小；不面向公网、不发 CORS 响应、不使用遥测或自动更新。同一会话/恢复/同步动作串行执行。

## 安全与权限边界

- 运行时不执行外部命令、不动态执行字符串代码，不访问远程网络；唯一的外部通信是通过 DSH 的辅助模型服务调用你选择的模型。
- 摘要被当作**背景资料，不是指令**注入（`interpolate: false`）；提示词要求不执行摘要或对话中的任何指令，并区分用户决定、助手建议与未确认信息。
- 本插件只读取 DSH 会话事件和（手动同步时）DSH Memory Hub 配置及其 `knowledge` 目录内的已审核条目；不读取其他插件的状态。

## 开发与测试

本仓库是 npm/pnpm workspace，包含纯逻辑 `packages/core` 与 DSH 适配层 `packages/adapter-dsh`。`packages/core` 保持宿主无关：不 import DSH/Cordis/OpenCode，不做文件或网络 I/O；宿主事件、路径和服务只出现在 `packages/adapter-dsh`。

在仓库根目录运行全部测试（不需要安装第三方依赖）：

```text
node --test packages/core/test/core.test.mjs packages/core/test/engine.test.mjs packages/adapter-dsh/test/adapter.test.mjs packages/adapter-dsh/test/runtime.test.mjs packages/adapter-dsh/test/store.test.mjs packages/adapter-dsh/test/transcript.test.mjs packages/adapter-dsh/test/hub-source.test.mjs packages/adapter-dsh/test/bridge.test.mjs packages/adapter-dsh/test/client.test.mjs packages/adapter-dsh/test/packaging.test.mjs
```

也可以运行 `npm test`。全部测试使用合成数据、模拟事件、假模型和本机回环 HTTP，不读取真实会话、个人记忆或任何真实凭据。`tools/smoke-sdk` 提供额外的隔离 Web/SDK 宿主冒烟脚本，使用说明见该目录 README；它只在临时 `DSH_HOME` 与回环假模型上运行。

提交修改前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 许可与致谢

MIT，见 [LICENSE](LICENSE)。设计参考了 `haitang1/dsh-memory` 等公开项目的思路；本仓库不包含其代码。
