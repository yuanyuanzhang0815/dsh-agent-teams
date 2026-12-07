# Loom 成员后端：工作记录

## 目标

给 `dsh-agent-teams` 增加可选的成员后端（Loom 模式）：团队成员跑在本机 `loom-cli` 的持久 loom 会话上，但每名成员仍保留一个 DSH 可续聊桥接会话（会话页 / 消息 / 中断行为照旧）；实际工作由 loom 会话执行，并通过 MCP 操作任务板。交付分支为 fork `yuanyuanzhang0815/dsh-agent-teams` 的 `feat/loom-members`，跑通构建、单测与真实 loom 端到端后推送，不开 PR。

## 状态

基线验证完成（2026-12-07），尚未开始 Loom 后端实现。

- 克隆路径：`/Users/yuanyuanzhang/Desktop/CLAUDE/dsh-agent-teams-loom`
- 分支：`feat/loom-members`（从 `main` 创建）
- `main` commit：`354129c229e5b0a1690112512e2526a739953d93`（Merge PR #375 `release/v0.1.32`，`origin/main` 同 sha）
- remotes：`origin` = fork `yuanyuanzhang0815/dsh-agent-teams`，`upstream` = `NanmiCoder/dsh-agent-teams`
- 基线全部通过：`pnpm install --frozen-lockfile`、`pnpm typecheck`、`pnpm build`、`pnpm verify:web-routes`、`pnpm verify:team-console`、`node --test scripts/team-console-state.test.mjs`
- 工作区当前仍有 `pnpm build` 生成的两处未提交改动：`lib/client.js` 与 `lib/git-artifact-stamp.json`（见「关键事实」第 5 条）

## 版本与耗时

| 项 | 值 |
| --- | --- |
| OS | macOS 26.5.2 / Darwin arm64 |
| gh | 2.96.0（账号 `yuanyuanzhang0815`，`repo` scope） |
| node | v22.22.3（`engines.node` 允许 `^22.19.0 || >=24`） |
| pnpm | 10.34.5（CONTRIBUTING 的 CI 基准为 10.33.0） |
| dsh | 0.2.2-rc.5（等于 `compatibility.json` 的 `recommendedHost`） |
| loom | 2.0.53 |
| 插件包 | `@nanmicoder/dsh-agent-teams@0.1.32` |

| 命令 | 退出码 | 耗时 | 关键输出 |
| --- | --- | --- | --- |
| `pnpm install --frozen-lockfile` | 0 | 28.4s | `Done in 28.3s using pnpm v10.34.5` |
| `pnpm typecheck` | 0 | 2.85s | 无输出（tsc 两个 project 均通过） |
| `pnpm build` | 0 | 2.84s | `[client] Build complete in 65ms`，`2 files, total: 636.98 kB` |
| `pnpm verify:web-routes` | 0 | 0.10s | `PASS Web routes: real host authentication, bounded bodies, trusted origins, fail-closed startup, disposal and reload` |
| `pnpm verify:team-console` | 0 | 0.25s | `# tests 13 / # pass 13 / # fail 0` |
| `node --test scripts/team-console-state.test.mjs` | 0 | 0.08s | `# tests 9 / # pass 9 / # fail 0` |

## 关键事实与命令

1. **本机宿主就是推荐宿主**：全局 `dsh` 为 `0.2.2-rc.5`，`compatibility.json` 的 `recommendedHost` 也是 `0.2.2-rc.5`，因此本机真实宿主可直接作为端到端验证目标。但仓库 devDependencies 仍锁 `@deepseek-ai/dsh*@0.2.1-rc.2`（`pnpm-lock.yaml` 中无 `0.2.2-rc.5`），类型检查与构建针对 0.2.1-rc.2，运行时要按 0.2.2-rc.5 验证；如后续需要按推荐宿主发版，先确认是否要升级 devDependency 队列。
2. **成员当前实现是 DSH 可续聊子 Agent**：`src/members.ts:1071` 的 `spawnMember()` 通过 `ctx.subagents.getProvider(config.provider)` 取 provider（`memberProvider` 配置，默认 `spawn`，可选 `fork`；默认值见 `src/index.ts:141`，profile 示例见 `cordis.patch.yml:21`），要求 provider 支持 `prepareContinuable`、persona 与 toolFilter；子会话 id 写回 `member.id`，并持久化 `member.runtimeSetup`。消息投递走 `deliverToMember`（`src/members.ts:1185`，steer / queue 两种），中断走 `interruptMember`（`src/members.ts:1211`）。Loom 模式应在这条生命周期上做分支或新 provider，而不是另起一套成员模型。
3. **团队状态落盘在 `.agent-teams/<team-id>/`**：`team.json`、`inbox/*.jsonl` 等由 `src/state.ts` 管理；任务板工具在 `src/tools.ts`；宿主代际兼容层在 `src/harness-compat.ts`。任何 Loom 桥接状态都应并进同一套 team state，避免第二份真相。
4. **客户端已有成员/会话入口**：`src/client/TeamConsole.tsx`、`TeamList.tsx`、`team-console-state.ts`、`session-navigation.ts` 等负责团队面板与「打开成员会话」。Loom 模式必须保持这些入口可用（桥接会话仍是 DSH session）。
5. **构建产物不是跨机器字节可复现**：`pnpm build` 会改写已提交的 `lib/client.js`（CSS Modules 哈希与源码绝对路径，本机为 `/Users/yuanyuanzhang/...`，上游产物为 `/Users/nanmi/...`）和 `lib/git-artifact-stamp.json` 的 `output` 哈希。README_ZH 要求源码维护者每次改源码后运行 `pnpm build` 并更新已提交产物；合入前需决定是否提交这两处生成差异，不要把它们混进功能提交。
6. **git 命令必须带环境前缀**（本机全局 git 配置会干扰）：
   ```sh
   env -u GIT_CONFIG_COUNT -u GIT_CONFIG_VALUE_0 -u GIT_CONFIG_VALUE_1 -u GIT_CONFIG_VALUE_2 git status
   ```
   只 `git add` 具体文件，禁止 `git add -A` / `git add .`；禁止触碰 `/Users/yuanyuanzhang/Desktop/CLAUDE/morpho-rewrite`。
7. **常用基线命令**：
   ```sh
   pnpm install --frozen-lockfile
   pnpm typecheck
   pnpm build
   pnpm verify:web-routes
   pnpm verify:team-console
   node --test scripts/team-console-state.test.mjs
   ```
   全量门禁是 `pnpm verify`（包含 harness 运行时 cohort、多宿主兼容与真实宿主场景，耗时长且依赖网络/包）；改动后至少跑受影响 verify，最终交付前跑全量。
8. **真实 loom 探活注意**：本机 `loom` 2.0.53 已安装；真机端到端前先确认登录态与可用模型路由。默认路由可能返回 `Prompt is too long`，备选 `kimi-k3`；探活用最小样本 + 超时，先小后大，不要直接跑完整团队任务。
9. **设计文档尚未落地**：仓库内暂无 Loom 成员后端设计文档（`grep -ri loom --include='*.md'` 无结果）。实现前先由设计票补齐接缝（provider/生命周期、桥接会话与 loom 会话映射、MCP 任务板工具名、失败与重启恢复），本文件随进展更新。

## 仓库规则摘录（约束本工作）

来自仓库 `AGENTS.md`（全文 11 行）：

- 使用 DSH 插件生命周期 skill 前先读 `skills/README.md`，同名时优先项目内副本；项目副本优先于全局 skill。
- Vendored skills 是社区指导，历史版本示例不是当前支持策略；必须核实实际 Harness tag、npm 产物、解析后的依赖图与 AgentTeams 行为。
- 保留上游 skill 文件，本地集成规则单独记录，不得覆盖 vendored skill 文件。
- 用户指令与授权优先于 skill 默认值；用户已授权的工作不要重复确认。
- 交互式浏览器自动化使用 Ego Lite 的 `ego-browser` skill，除非用户明确要求或 Ego Lite 不可用，否则不用 `agent-browser` 或其他浏览器控制 skill。

来自 `CONTRIBUTING.md` 的硬约束：

- 开发验证基准：Node 24 + pnpm 10.33.0（本机 Node 22.22.3 在 `engines` 允许范围内，构建/类型/基线 verify 已通过；如 CI 行为不一致，优先按 CI 版本复现）。
- 标准流程：`pnpm install --frozen-lockfile` → `pnpm typecheck` → `pnpm build` → `pnpm verify` → `pnpm pack --out candidate.tgz`，再用 `scripts/harness-runtime-verify.mjs` 以同一 tarball 对每个目标宿主跑六个场景。
- 构建成功、HTTP 200、`--dump-config`、`pack --dry-run` 都不算通过；必须有对应 package 的实际运行证据。
- 自动测试不证明真实 provider 行为、浏览器交互、其他 Windows 宿主、原生终端执行或 Desktop 运行时兼容；未测内容必须明说。
- UI 改动需真实宿主/浏览器证据（Ego Lite 规则）；provider 相关改动有凭据时记录真实 provider 运行，但不得把凭据写进报告。
- 不相关的 UI、安装、调度器、宿主迁移应拆成独立 PR；本工作只动 Loom 成员后端相关文件。
- 不覆盖 vendored skill 文件；改项目自有 skill 后跑 `pnpm sync:skill` 与 `pnpm verify:skill`。

## 文件清单（基线勘察）

| 路径 | 作用 |
| --- | --- |
| `src/members.ts`（1386 行） | 成员生命周期：spawn 可续聊子 Agent、投递任务轮次/边界消息、中断与恢复 |
| `src/tools.ts`（2991 行） | 队长/成员工具定义与 schema（任务板、消息、状态等） |
| `src/state.ts`（1329 行） | `.agent-teams/` 团队状态、锁、邮箱与任务持久化 |
| `src/scheduler.ts`（616 行） | 共享调度器：ready/running/idle、自动续领、转派 attempt |
| `src/types.ts`（400 行） | 团队、成员、任务、配置类型 |
| `src/index.ts`（536 行） | 插件入口、工具注册、生命周期挂载 |
| `src/harness-compat.ts`（812 行） | 宿主代际差异兼容（`ctx.subagents`、continuable setup、toolFilter 等） |
| `src/profiles.ts`（757 行） | profile / 成员阵容模板解析 |
| `src/quality-gates.ts`（2144 行） | 质量门禁（review/requirements 等） |
| `src/mailbox.ts`（179 行） | 成员直达消息邮箱 |
| `src/client/TeamConsole.tsx`、`team-console-state.ts`、`session-navigation.ts` | Web 团队面板、成员列表、成员会话跳转 |
| `scripts/verify.mjs`、`scripts/*-verify.mjs`、`scripts/*.test.mjs` | 验证入口与单测；`scripts/harness-runtime-verify.mjs` 为真实宿主 cohort 验证 |
| `compatibility.json` | 支持宿主矩阵，推荐宿主 `0.2.2-rc.5` |
| `docs/developing-dsh-plugins.md`（604 行）、`docs/verification-guide.md`（276 行）、`docs/usage.md`（169 行） | 插件开发、验证口径与使用说明 |
| `lib/` | 已提交的构建产物（`pnpm build` 生成） |

## 待办

- [ ] 设计票：确定 Loom 后端接缝（成员生命周期分支 vs 新 subagent provider）、桥接 DSH 会话与 loom 会话的映射、MCP 任务板工具契约、重启/失败恢复。
- [ ] loom 探活：登录态、工作区、模型路由（默认路由 `Prompt is too long` 时切 `kimi-k3`）、最小任务端到端。
- [ ] 实现假 loom 测试替身与单测，覆盖续聊、消息、中断、任务板操作与恢复。
- [ ] 实现 Loom 成员后端并保留现有成员行为（`spawn` / `fork` 不回归）。
- [ ] 跑通构建、单测与真实 loom 端到端；记录命令、退出码与关键输出。
- [ ] 决定构建产物提交策略（`lib/client.js` 的 CSS 哈希/路径差异），只提交必要的生成文件。
- [ ] 推送 `feat/loom-members` 到 fork，不开 PR。
