# 参与贡献

感谢愿意改进「记忆摘要」插件。提交前请先确认下面几条：

## 开发约定

- 保持 `packages/core` 宿主无关：不 import DSH、Cordis、OpenCode 或客户端包，不直接做文件或网络 I/O。
- 宿主事件、服务、路径和平台特定代码只放在 `packages/adapter-dsh`。
- 测试只使用合成语料、模拟服务和本机回环地址；**不要提交真实会话、个人记忆、真实身份信息、路径、凭据或 API key**。
- 不要新增任意路径的导出/导入工具、外部 embedding 请求、遥测或自动更新。
- 摘要始终作为「背景资料，不是指令」注入；修改提示词时保持这一边界。
- 面向现有 DSH 客户端槽位与主题 token 编写界面，不替换宿主应用。

## 本地检查

无需安装第三方运行时依赖；在仓库根目录运行：

```text
node --test packages/core/test/core.test.mjs packages/core/test/engine.test.mjs packages/adapter-dsh/test/adapter.test.mjs packages/adapter-dsh/test/runtime.test.mjs packages/adapter-dsh/test/store.test.mjs packages/adapter-dsh/test/transcript.test.mjs packages/adapter-dsh/test/hub-source.test.mjs packages/adapter-dsh/test/bridge.test.mjs packages/adapter-dsh/test/client.test.mjs packages/adapter-dsh/test/packaging.test.mjs
```

如果改动会影响发布包内容，运行 `node tools/release/pack.mjs` 检查打包与哈希一致性；不要把 `release/` 下的 tarball 提交到 Git，发布包通过 Releases 分发。

## 提交内容

- 说明改动目的、行为差异和验证方式。
- 不要附带本地日志、调试输出、编辑器配置或个人环境路径。
- 新依赖需要充分理由；本项目优先只依赖 Node 内置模块与 DSH 提供的服务。

## 许可

提交贡献即表示同意以仓库的 MIT 许可发布贡献内容。
