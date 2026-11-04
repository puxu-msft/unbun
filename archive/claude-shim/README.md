# ARCHIVED — claude-shim

> PoC provenance，**勿运行**。当前工具边界见 [`docs/architecture.md`](../../docs/architecture.md) 与 [`docs/cli-reference.md`](../../docs/cli-reference.md)。

本 PoC 验证了一件事并且已经验证完毕：**可以构造一个极简 shim 入口，从外置资源（提取出的 `app.js` 加两个 `.node`）加载运行 claude**，CLI 与交互 TUI 均正常。

两条路径都做过：`bun build --compile` 出的 thin-loader 二进制主动从外部加载资源，以及直接用 shebang script 跑 `entry.js` / `loader.js`。`loader.js` 的位置按 `CC_EXT` 环境变量、`<shim 目录>/claude-resources/loader.js`、`<shim 目录>/loader.js` 三级解析，缺资源时报出尝试过的全部路径。

留下的可复用结论有两条，都已在活文档中定居：

- shim 不含 JSC 字节码，`app.js` 每次启动现解析，因此启动明显更慢。字节码是启动缓存而非额外功能——同一事实的另一面（源码不可剥离）是 `source-exec` feature 成立的前提。
- 把加载逻辑独立成 `loader.js` 而不是编进入口，是为了改资源无需重编 shim。

目录内的 `build.sh`、`entry.js`、`loader.js` 保留作 provenance，不随当前 Bun 或 Claude 版本维护。
