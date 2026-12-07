# Loom 成员后端：规划审查（t1）

日期：2026-12-07
审查对象：本团队 DAG（t1 规划审查 → t2 跨 ADE spike → t3 设计 → t4 运行时 → t5 MCP 桥 → t6 Web/文档 → t7 假 loom 测试 → t8 真实 e2e → t9 集成推送）
审查依据：`docs/loom-members-handoff.md`、`docs/loom-members-notes.md`、`CONTRIBUTING.md`、`AGENTS.md`、`package.json`、`compatibility.json`、`scripts/compatibility.mjs`、`.agent-teams/loom-members/team.json` 中各票 objective/acceptance/verify/inScope；只读代码与本机 `loom 2.0.53` CLI 探活。未改 `src/`，未提交。

总体判断：DAG 无环，角色划分与「默认关闭、保持 DSH 模式不回归」的降级面基本成立；主要风险不是顺序颠倒，而是**证据缺口被留到 t8 才暴露**，以及几张票的完成定义只写了行为、没写能跑出该行为的命令。

## 结论 1：t2 的 spike 对象不是承重假设，t3/t4 可能建立在未验证的 loom 会话语义上

- **问题**：t2 只验证跨 ADE 并行（team task t2 description），但设计票 t3 与实现票 t4/t5 的承重接缝是「DSH 桥接会话 ↔ loom 持久会话」的每轮续跑、流事件映射、中断与 MCP 注入。本机 `loom 2.0.53` 的 `loom --help` 把 `--session-id <uuid>`、`--resume [id]`、`--output-format stream-json` 等列为常用透传 flag，`--mcp-config` 经实测也被接受（传不存在的文件时返回 `MCP config file not found`），而 `loom exec --help` 自身只列出 `-h/--help`；flag 接受不等于行为成立——「同一 UUID 连续两次 exec 是否续同一会话、stream-json 一轮的事件形状、kill wrapper 后底层 binary 是否留孤儿、`--mcp-config` 是否真的拉起 stdio server」都还没有证据。
- **影响**：t3 的唯一设计依据可能是一组未经验证的 handoff 结论；t4/t5/t7 全部写完后才在 t8 发现续跑或中断不可行，返工横跨运行时、MCP 桥、测试三票，且距离交付只剩集成票。这也违反团队约束「基于真实 loom CLI 行为，不照抄 handoff 结论」。
- **建议改法**：在 t3 开工前给 t2 增补一段 30–60 分钟的「接缝 spike」（最小 prompt + 超时）：① 同 UUID 连续两次 `exec` 看是否续会话；② 抓一条 `stream-json` 样本；③ 杀掉 wrapper 进程树后检查 loom 状态；④ 用 `--mcp-config` 注入一个本地 stdio server 确认被拉起。命令、退出码、关键输出写进 `docs/loom-members-ade-spike.md`（或单独 `docs/loom-members-seam-spike.md`）。t3 的完成定义加一条：「逐条引用上述证据回答可行性」；若续跑不成立，预先约定降级方案（单轮 exec、桥接会话仅作 UI），降级需用户确认后才可进入 t4。

## 结论 2：t4/t5/t8 的 verify 不能证明各自 acceptance，缺陷被集中压到 t7/t8

- **问题**：t5 acceptance 要求 MCP `initialize/tools/list/tools/call` 握手与 token 越权拒绝，但 verify 只有 `pnpm typecheck`、`pnpm build`；t8 acceptance 要求真实 loom 端到端，verify 同样只有 typecheck/build，没有任何 e2e 命令。t4 acceptance 里的 spawn/投递/中断/冷恢复在 t4 阶段只能跑既有 DSH 回归脚本（`scripts/member-failure-tdd.mjs`、`scripts/lifecycle-verify.mjs` 都 import `../lib/*.js`，只覆盖 DSH provider，不覆盖 loom 分支），loom 专属断言实际要到 t7 才有测试。
- **影响**：t5 和 t8 可以在零行为证据下被标 completed；t8 的「证据文档」没有可重跑入口，验收退化为叙述，违反 `CONTRIBUTING.md:38`「必须有对应 package 的实际运行证据」。t4 的 loom 断言与 t7 的测试口径也不一致，末段容易互相扯皮。
- **建议改法**：把每条 acceptance 映射到命令。t5 增加最小 smoke：向 `scripts/loom-mcp-bridge.mjs` 管道输入 `initialize` / `tools/list` / 错误 token 的 `tools/call`，断言 JSON-RPC 结果与错误码，并列入 verify。t8 增加可重跑入口（`scripts/loom-real-e2e.mjs`，或文档中固定命令序列），verify 列它、按退出码判定。t4 把 loom 专属断言显式下沉为 t7 的覆盖项（写明测试名），t4 自身只对「接线完成 + DSH 模式不回归」负责。

## 结论 3：设计文档双所有权，t7 写范围未声明，t6 的 UI 证据口径缺失

- **问题**：t3 的产出是 `docs/loom-members-design.md`，而 t6 的 inScope 又列入同一文件；t5 声明了 `package.json`，t7 又必须把测试入口接进 `package.json` 的 verify 脚本，但 t7 在 team.json 里**没有 inScope 字段**。t6 的 acceptance 只要求「面板能区分 loom 成员」，verify 只有 `verify:team-console`（node:test，非真实浏览器），没有 `CONTRIBUTING.md:38` 与 `docs/verification-guide.md:151-191` 要求的 ego-browser 真实浏览器证据。
- **影响**：同一设计文档被两票先后改写，t9 核对「实现与设计文档一致」时无法判断以谁为准；t7 改 `package.json` 无授权边界；t6 可以用 DOM 级测试过 UI 验收，真实面板可能根本渲染不出 loom 标识。
- **建议改法**：设计文档唯一 owner 给 t3，t6 从 inScope 移除 `docs/loom-members-design.md`（如需补「面板」章节，由 t6 只追加带 section 标记的一段并注明来源，或统一由 t9 合并）。给 t7 补 inScope：`scripts/`、`package.json`（仅 scripts 字段），并写明「不改动已有 verify 子命令」。t6 的 verify 增加 `pnpm verify:readme`（改 README 后必跑）与一条真实浏览器证据要求：ego-browser 打开独立宿主，截图 loom 成员与普通成员各一，证据路径写进交付说明。

## 结论 4：范围陷阱——t5 的 `package.json` 与禁用 lockfile 冲突；lib/ 产物与 devDeps 决策无人收口

- **问题**：t5 inScope 含 `package.json`、outOfScope 含 `pnpm-lock.yaml`，任何新增 npm 依赖都会改 lockfile，直接触发团队硬约束。仓库 devDeps 全锁 `0.2.1-rc.2`；`compatibility.json:27` 仍把它列为 legacy supported host，`scripts/compatibility.mjs:139-146` 只要求 devDeps baseline ∈ supportedHosts，因此 `pnpm verify` 的兼容门禁**不需要**升级即可通过，升级反而违规；但 handoff「风险 1」仍写「待定」，没有票收口。另外 t4/t5/t6 的 verify 都含 `pnpm build`，而 `lib/` 在 t4/t5 是 outOfScope，`pnpm build` 会改写已提交的 `lib/client.js`（本机绝对路径 + CSS 哈希）与 `lib/git-artifact-stamp.json`（`docs/loom-members-notes.md:45`）。
- **影响**：实现者可能为了 MCP 引入 SDK 依赖而被 lockfile 规则卡死；t4/t5 完成后工作区一直带 out-of-scope 生成改动，容易被混进功能提交；t9 的 `pnpm verify` 含 `verify:git-artifact`（`package.json:94`），产物策略拖到最后一票才定会直接爆门禁。
- **建议改法**：t5 合同显式写「MCP server 零新依赖，用 `node:` 内置模块手写 stdio JSON-RPC；`package.json` 只允许改 scripts」。t9 前置写死产物策略：源码提交与 `lib/` 重生成分开提交，`lib/` 差异按仓库维护者约定提交，并在 notes 记录「含本机路径/CSS 哈希、非跨机器可复现」。devDeps 决策改为「本分支不升级」并记入 notes 已知限制（构建/类型针对 0.2.1-rc.2，真实运行验证针对 0.2.2-rc.5），从 handoff 风险清单消项。

## 结论 5：真实 loom e2e 失败没有回退阶梯，DAG 会死锁在 t8；缺全局 ADE 状态恢复约束

- **问题**：t9 依赖 t8 completed，t8 失败即整条交付阻塞，而计划没有约定失败后怎么走。团队目标把推送显式绑定在「真实 e2e 跑通后」，因此不能在 t8 未通过时自行降级交付；t2 的候选路线③ `ade use` 会改本机全局默认 ADE（当前 `#26105561061120 识动`），实验后不恢复会让 t8 跑在错误 ADE 上。
- **影响**：一旦 e2e 因登录态、路由或上游限制失败，verifier 只能 fail t8，captain 没有预置选项，容易临场决定「算通过」或无限重试；跨票实验还会污染后续 e2e 的环境前提。
- **建议改法**：在 t8 合同里预置回退阶梯并写死判据：① 路由兜底（默认路由 `Prompt is too long` → `--model kimi-k3` 最小样本）；② 缩到单成员单轮；③ 怀疑宿主版本漂移时用仓库锁定的 0.2.1-rc.2 在独立 profile 复现；④ 仍失败则 t8 判 failed，保留失败证据（命令、退出码、脱敏输出、根因假设与下一步），由 captain 向用户要决定「暂缓推送」或「推送但 loom 模式默认关闭 + 文档标注真实 e2e 未通过」。任何情况下不得把 t8 改写为 pass，verifier 也不得在 t8 里顺手改 `src/`（缺陷回到 engineer 的票）。同时给 t2/t8 加约束：执行 `ade use` 必须记录原 ADE 并在结束时恢复。
