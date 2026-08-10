# 01 · 独立仓与工具基线

| 属性 | 值 |
|---|---|
| 时间 | 2026-07-26 |
| 起点 | 工具代码寄居在父仓库的 `tools/unbun/` 下 |
| 终点 | 可独立构建、可测试的通用 Bun SFX 工具箱 |

## 要解决的问题

Bun 用 `bun build --compile` 产出的单文件可执行体（SFX）把整个应用打成一段连续的 CommonJS 模块，连同 JavaScriptCore 引擎、字节码缓存和内嵌资产压在一个 200MB 级的二进制里。要研究它、提取它、改它，需要一套能定位 module graph、切分模块、核算布局的工具——而这套工具寄居在父仓里，既无法独立发布，也没有自己的测试边界。

## 形成的能力

- 静态提取入口 bundle 与内嵌资产、按模块拆分、布局分账、结构 diff 与 rebuild。
- 只读运行时内省：复制目标、对副本打等长 loader-hook，live binary 保持只读。

## 被推翻的早期模型

早期探索认为二进制末尾 48 字节是 Bun 的自引用 footer、trailer 之后到 EOF 是模块表。实测证否：那 48 字节是 ELF section header table，真正的 module graph 落在 `.bun` section 内、trailer magic 之前。这个订正决定了后续所有定位逻辑的正确性。

## 结论落点

- 当前格式事实：[Bun SFX 格式](../bun-sfx-format.md)
- 当前系统结构：[当前架构](../architecture.md)
- 命令面：[CLI 参考](../cli-reference.md)
- 被证伪的原始推断与就地订正：[`archive/README.md`](../../archive/README.md)

## 为什么会有下一个时代

工具能读、能提取之后，下一步是**改**真实的 Claude 二进制。一旦涉及写入用户唯一的生产二进制，「能不能改」就让位给「改坏了能不能回来」——这是时代 02 的全部动机。
