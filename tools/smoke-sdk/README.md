# 隔离宿主冒烟工具

本目录不是插件运行时的一部分，也不会随发布包分发；它只用于在**临时 `DSH_HOME`** 的隔离 profile 中验证记忆摘要插件。不要对本机正在使用的 DSH 主 profile 或真实用户数据运行这些脚本。

## 脚本

- `fake-model-server.mjs`：只绑定 `127.0.0.1` 的本地假模型（Anthropic Messages 兼容 SSE），识别同时包含「记忆摘要」维护者身份的摘要请求并返回固定的合成 JSON；其他请求返回合成纯文本。它保存收到的最小化请求摘要以便核对提示词与注入。**不调用真实模型，不访问外网，也不读取真实数据。**
- `sdk-smoke.mjs`：最小 SDK stdio 驱动。它在临时 `DSH_HOME` 的 `sdk` profile 中启动真实 DSH，依次发送合成消息，并等待插件刷新 `state.json` 的 cursor/摘要，用来验证自动摘要、防抖、落盘与重启注入。
- `compaction-smoke.mjs`：压缩快照回归驱动。在临时 `sdk` profile 中连续运行合成回合，支持 `pressure`（极小压缩阈值）与 `dedupe` 两种模式，用来检查压缩后历史摘要快照的保留和重建。

## 前置条件

- 在临时目录准备 `DSH_HOME`（例如 `%TEMP%\memory-summary-smoke-home`）；不要使用真实的 `~/.dsh`。
- 先用 DSH CLI 在临时 profile 中安装本仓库的适配层或构建好的 tarball：

  ```text
  dsh plugin --profile sdk add <本仓库路径>/packages/adapter-dsh
  ```

- 冒烟脚本使用 `DEEPSEEK_API_KEY=smoke-fake-key` 这类假值，并把 `DEEPSEEK_BASE_URL` 指向本机回环假模型。不要配置真实模型 key。
- 运行脚本的 Node 可以选用 DSH 自带的 Node；启动 DSH 子进程需要指向 DSH 可执行文件与 `lib/bin.js`，具体参数见各脚本顶部注释和 `sdk-smoke.mjs` 的调用方式。

## 检查点

- 假模型日志（`requests.ndjson` 与 `bodies/`）里的 `kind` 区分 `main` / `digest`；摘要请求也应只有 `digest`，不应出现无关主模型调用。
- 临时 profile 中的 `memory-summary/state.json` 应记录摘要版本、cursor 与历史快照；摘要头/正文应出现在注入的运行时上下文，而不是宿主顶层 `system`。
- 测试完成后删除临时 `DSH_HOME`、假模型日志与临时脚本，并确认隔离进程已退出。删除前如果目录里有 `node_modules` 链接，先删链接本身，避免递归删除源仓库文件。

## 边界

这些脚本只做合成数据的隔离回归；它们不验证真实模型输出质量、真实费用或真实用户数据。插件与主机的安全边界请参见仓库根 README。
