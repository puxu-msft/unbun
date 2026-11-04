---
name: sdd-spec-then-live-status
description: 用户在 unbun 上的 SDD 节奏偏好——要 spec，不要实施计划，改为一份边改边更新的执行状态文档
metadata:
  type: feedback
---

在 unbun 做多阶段功能时，用户明确要求的节奏是：**brainstorm → spec → 直接实施，其间维护一份「执行状态」文档边改边更新**。原话：「出 spec 就可以，不写执行计划，写执行状态，边改边更新」。

**Why**：spec 回答「做什么/为什么」，价值在动工前锁定意图；而实施计划（how：文件、步骤、顺序）在真开始写之后很快过时，维护它的成本换不来对应收益。执行状态文档承担了计划本要承担的可追踪性，但它记录的是**已发生的事实**（每阶段落在哪个 commit、验收标准逐条的真实结果、偏离 spec 的决定及理由、顺带发现的既有缺陷），因此永远不会陈旧。这与 superpowers 的 brainstorming→writing-plans 默认流程、以及全局规则里的 SDD 三段式都不同，是本项目的显式覆盖。

**How to apply**：brainstorm 出 spec 并获批准后，**不要**调用 writing-plans。建一份状态文档（与 spec 同目录），至少含：阶段总览表（含 commit）、验收标准逐条进度、偏离 spec 的决定与理由、顺带发现但不在范围内的缺陷、遗留风险。每完成一个阶段就更新它并提交对应代码。

落库位置随项目文档治理：unbun 的 `docs/README.md` 规定 spec/plan/review 等过程材料**不进版本控制**，所以 spec 与状态文档都放库外（如 `/tmp/`），结论按 spec 的「文档蒸馏落点」一节进 canonical 活文档。相关：[[unbun-bun-sfx-toolkit]]。
