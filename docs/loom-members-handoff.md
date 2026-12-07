# Loom 成员后端 — 会话交接（2026-12-07）

> 上一个团队（`morpho-rewrite/.agent-teams/loom-members`）已归档：团队状态随工作区走，迁到独立项目后无法 resume，所以计划在这里重建。本文件 + `docs/loom-members-notes.md` 是新会话的起点。

## 目标

给 `dsh-agent-teams` 插件加一个**可选成员后端**：团队成员跑在本机 **loom-cli（Loom 模式）** 上，同时**保留每名成员一个 DSH 可续聊桥接会话**（会话页、消息、中断照旧），真实执行在持久 loom 会话里，并通过 MCP 操作团队任务板。

交付：fork `yuanyuanzhang0815/dsh-agent-teams` 的 `feat/loom-members` 分支，跑通构建、单测与真实 loom 端到端后**推送，不开 PR**。

## 已定决策（用户确认过）

1. **成员形态**：完整成员 + MCP 任务板；DSH 会话页显示的是桥接会话，背后是持久 loom 会话（用户原话：「保留 dsh 的会话页，能看到 dsh 调用 loom 的那个 dsh 会话」）。
2. **模式选择**：团队级可选 + profile 默认值；运行中不逐成员切换（对齐全队一致的成员后端语义）。
3. **交付**：fork + 特性分支，本地跑通后推送；不开 PR。

## 当前状态

- fork：https://github.com/yuanyuanzhang0815/dsh-agent-teams
- 克隆：`/Users/yuanyuanzhang/Desktop/CLAUDE/dsh-agent-teams-loom`，分支 `feat/loom-members`，main `354129c229e5b0a1690112512e2526a739953d93`，upstream 已加
- 基线全绿：`pnpm install --frozen-lockfile` / `typecheck` / `build` / `verify:web-routes` / `verify:team-console` 13/13 / `team-console-state.test.mjs` 9/9
- 环境：node v22.22.3、pnpm 10.34.5、dsh 0.2.2-rc.5（=recommendedHost）、loom 2.0.53、macOS 26.5.2 arm64
- 细节与命令见 `docs/loom-members-notes.md`

## 计划（待在新团队重建）

| 票 | 内容 | 角色 | 依赖 |
| --- | --- | --- | --- |
| t1 | fork + 克隆 + 基线构建验证（**已完成**，勿重做） | verifier | — |
| t2 | loom CLI 能力 spike + Loom 成员模式设计（`docs/loom-members-design.md`） | architect | t9 |
| t3 | 运行时适配器：桥接会话 + `loom_exec` + 会话续跑 | engineer | t2 |
| t4 | 团队工具 MCP 桥：身份 token + loom 启动注入 | engineer | t3 |
| t5 | Web 面板与文档：loom 模式可见 | architect | t3 |
| t6 | 单测 + 假 loom 集成 + 构建门禁 | verifier | t3,t4 |
| t7 | 真实 loom 端到端验证 | verifier | t6 |
| t8 | 集成收尾与推送 `feat/loom-members` | engineer | t5,t7 |
| t9 | 跨 ADE 并行可行性 spike（隔离/透传/全局切换三路线） | verifier | t1 |
| t10 | project-planning 规划审查（上一个会话临时插入，**未跑完**，需重做） | architect | — |

## 关键事实（已核实，别再重查）

- loom：`/Users/yuanyuanzhang/.local/share/node/bin/loom` 2.0.53；配置目录 `~/.loom`；server `https://loom.aicoda.tech`；当前选中 ADE `#26105561061120 识动`，model routing `manual`，proxy URL 含 `/ade/49/`。
- ADE 列表：`26105561061120 识动·产品经理 glm-5.4`；`26818393505792 kimi-k3·研发工程师 kimi-k3.1-pro-highspeed:cloud`；`26138806687488 亮技·研发经理 glm-5.4`；`26277582968832 qwen3.8-ma·研发工程师 glm-5.4`；`26716298380544 glm牛来·测试工程师 glm-5.4`；`28395695595520 知耀·个人助手 deepseek-v4.1-flash:cloud`。
- `loom exec` 支持：`--output-format json|stream-json|text`、`--input-format`、`--session-id`、`--resume [id]`、`--model`（会话级 hint，不改 ADE 全局路由）、`--mcp-config`、`--strict-mcp-config`、`--permission-mode acceptEdits|bypassPermissions|default`、`--add-dir`；**`--ade-id` 只出现在 login/ade 子命令，exec 无按次选 ADE**。
- 插件接缝：`lib/members.js:928 spawnMember`（`ctx.subagents.getProvider(config.provider)` → `startMemberWithLenientFilter`）、`lib/members.js:1024 deliverToMember`、`interruptMember`；配置 schema `lib/index.js:33-66`；captain **没有 halt 工具**（`haltTeamWork` 在 `lib/tools.js:411`，只被 `lib/index.js:242` 的 Web 路由调用）。
- git 命令统一前缀：`env -u GIT_CONFIG_COUNT -u GIT_CONFIG_VALUE_0 -u GIT_CONFIG_VALUE_1 -u GIT_CONFIG_VALUE_2`（否则 `fatal: unable to parse command-line config`）。`gh` 已登录 `yuanyuanzhang0815`。

## 风险 / 待定

1. devDeps 锁 dsh `0.2.1-rc.2`，宿主是 `0.2.2-rc.5`，是否升队列待定。
2. `pnpm build` 会改写已提交的 `lib/client.js`（CSS 哈希 + 本机绝对路径）与 `git-artifact-stamp.json`，合入前需定产物提交策略。
3. 上游仓库没有 Loom 设计文档，新接缝完全由 t2 设计。
4. 跨 ADE 并行未解决：同 ADE 多进程天然支持；跨 ADE 需 ①上游给 exec 加 `--ade-id` ②每 ADE 隔离 `HOME`+凭证 ③全局 `ade use` 串行切。t9 只做可行性结论，不改产品代码。

## 如何续

新会话工作目录选 `/Users/yuanyuanzhang/Desktop/CLAUDE/dsh-agent-teams-loom`，输入 `/agent-teams-loom-members <目标>`；先读本文件与 `docs/loom-members-notes.md`，再建团队。
