# 02 · 写入安全与双实现契约

| 属性 | 值 |
|---|---|
| 时间 | 2026-07-26 起，跨多轮加固 |
| 起点 | 能读、能提取，但写入路径缺少可恢复保证 |
| 终点 | 事务化写入 + 两套独立实现只经磁盘协议互操作 |

## 要解决的问题

补丁的对象是用户机器上那一份真实的、会被 launcher 挑选执行的 Claude 二进制。写坏它不是测试失败，是用户的工具不能用了。同时项目要维护 JavaScript 与 Python 两套补丁管理器——如果它们互相 import 或彼此代为验证，就等于只有一套实现，跨实现的错误无法被发现。

## 形成的不变量

- **clean baseline 是恢复真相源**，且必须在改二进制之前持久化并重新验证。
- **baseline 不落进 launcher 的版本扫描区**，否则备份本身会被当成可执行版本挑走。
- **不可逆 feature 在缺少 baseline 时拒绝猜造**，宁可失败也不生成一个近似的原件。
- **canonical path 同时决定写入对象与身份**，避免符号链接让身份与实际写入对象分叉。
- **平台写 gate fail closed**：未验证的平台一律禁止 mutation。
- **两套实现不得互相 import、subprocess 调用或 RPC 复用**，只共享 `contract/` 与磁盘 store。

## 一条方法论教训

按实现分线评审不足以覆盖合并态：JavaScript 侧修好的 symlink 缺陷在 Python 侧原样存活，直到合并态复核才被发现。此后单侧缺陷默认要求另一侧证否。

## 结论落点

- feature 与事务语义：[Patch manager](../patch-manager.md)
- 跨实现磁盘协议：[Shared store](../shared-store.md)
- 契约资产：[Contracts](../contracts.md)
- 平台 gate 现状与缺口：[平台支持](../platform-support.md)、[路线图](../roadmap.md)
- 写入边界与安全传播：[当前架构](../architecture.md)

## 为什么会有下一个时代

补丁要先定位站点才能改。当二进制达到 250MB 级，全量扫描的代价推动了窗口化探测——而窗口化一旦与全量结果不一致，前面这些安全不变量都建立在错误的站点集合上。
