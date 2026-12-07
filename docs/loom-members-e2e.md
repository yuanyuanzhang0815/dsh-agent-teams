# Loom 成员后端 —— 真实 loom 端到端验证（t8）

结论：**Loom 成员后端在本机真实环境端到端通过**。真实 `loom 2.0.53` 会话完成了一个团队成员任务的完整闭环：DSH 队长建队/派活 → 桥接会话把工作交给 `loom_exec` → Loom 会话通过 MCP 任务板 `claim_task`/`update_task`（in_progress→completed）/`send_message` 上报 → 队长收到带 `source_task_id`/`source_attempt_id` 的报告；跨宿主进程的消息投递、持久 Loom 会话续跑、真实 loom turn 的中断、重启后冷恢复各有一条真实证据。可重跑入口 `node scripts/loom-real-e2e.mjs` 一次运行 26/26 检查通过、退出码 0（t11 复审后新增桥接会话日志与 MCP 配置不落仓库两项断言）。

验证时间：2026-12-07（tag `20261207045008`，UTC）。证据目录：`/tmp/loom-e2e-final/`（`evidence.json` 为机器可读汇总）。

## 环境

| 项 | 值 |
| --- | --- |
| loom CLI | 2.0.53（server `https://loom.aicoda.tech`，user `26105547167488`） |
| 选中 ADE | `#26105561061120 识动 · 产品经理 · glm-5.4` |
| dsh | 0.2.2-rc.5 |
| 插件 | 仓库 `feat/loom-members` 本地构建（`lib/index.js` 以 overlay 挂载），`memberBackend: loom`，`permissionMode: bypassPermissions` |
| 工作目录 | 脚本生成的临时 workspace（默认 `/tmp/loom-real-e2e-<tag>`） |

全程**没有**执行 `loom ade use`；运行前后 `loom ade list` 的选中项均为 `#26105561061120 识动`（脚本 preflight 与 final 各断言一次）。这符合 t2 spike 的约束：成员后端假设单 ADE，多 ADE 需串行切换。

## 可重跑入口

```bash
pnpm build                      # 测试跑 lib/ 产物；未构建时脚本直接报错
node scripts/loom-real-e2e.mjs  # 全流程；退出码 0 = 全部检查通过，1 = 有失败项
node scripts/loom-real-e2e.mjs --work-dir /tmp/loom-e2e-final   # 固定证据目录
node scripts/loom-real-e2e.mjs --work-dir <已有目录> --only stage3  # 单阶段复跑
```

判定规则：headless 进程退出码只记录、不作为通过条件（队长 turn 结束时成员子会话仍在跑，`reason.kind=blocked` + exit 1 是正常形态）。通过与否由**产物**判定：Loom 记录 `runs`/`lastRun`、任务板任务状态与 attempt、队长 inbox、Loom transcript 里的 MCP 调用、`ps` 进程表。凭证不落盘：脚本只把 board token 写入成员私有 MCP 配置（0600），日志与文档做脱敏，不打印 `ANTHROPIC_API_KEY`/`LOOM_API_KEY`/`AUTHORIZATION`。

依赖：已登录的 loom CLI（`loom whoami` exit 0）、本机 `dsh`；不依赖网络 mock 或假 loom（假 loom 的凭证无关测试是 t7 的 `scripts/loom-*.test.mjs`）。

## 阶段、命令与证据

各阶段的 headless 命令形如：

```bash
dsh headless --patch <work>/loom-e2e.patch.yml --json "<任务文本>"
# stage2/stage4 追加：--session-id session-f96e21fa-a777-49b4-9547-51df631a9b9b（队长会话）
```

| 阶段 | 做了什么 | 退出码（headless） | 耗时 | 关键真实证据 |
| --- | --- | --- | --- | --- |
| preflight | `loom --version` / `loom whoami` / `loom ade list` / `dsh --version` / 检查 `lib/loom/backend.js` | 0 / 0 / 0 / 0 | <1s | 2.0.53、已登录、选中识动、0.2.2-rc.5 |
| stage1 | 队长建队 `loom-e2e`、加成员 `looper`、建任务 `t1`、发消息要求"只调一次 `loom_exec`"；Loom 会话执行并走 MCP 任务板 | 1（`blocked`，子会话仍在跑，正常） | 39.7s（Loom turn 本体 17.1s） | `t1 completed`，`output=E2E-20261207045008-A1`，`attemptId=15a7d152-3262-4592-850d-999480b2aae6`；记录 `runs=1`、`lastRun.status=ok`、`durationMs=17117`；transcript 含 `mcp__agent-teams__claim_task/update_task/send_message` |
| stage2 | 新宿主进程 `--session-id` 接管队长会话，再给成员发消息；Loom 会话需凭历史答出 `RECALL-…` | 1（`blocked`） | 11.4s | 记录 `runs 1→2`，`loomSessionId` 不变（`1d33b85f-8fc3-477a-a380-3f0369951eb7`），Loom 结果 `RECALL-20261207045008` |
| stage3 | 后端层直接对真实 loom 起一个长 turn，再 `runtime.interrupt(bridgeSessionId)` | —（脚本内调用） | 中断 turn 3.0s 收口 | `lastRun.status=aborted`、`error="turn aborted by interrupt"`、`interrupt()` 返回 true；中断前 `ps` 可见子进程 `loom exec --output-format stream-json --permission-mode bypassPermissions --session-id 35fe20e8-…`，中断后同 session id 无存活进程 |
| stage4 | 全新宿主进程再次接管队长会话，让成员凭持久 Loom 会话回忆 stage1 报过的 token | 1（`blocked`） | 10.4s | 记录 `runs 2→3`，`loomSessionId` 仍为 `1d33b85f-…`（未新建会话），Loom 结果答出 `E2E-20261207045008-A1` |
| final | 再查 `loom ade list` | 0 | <1s | 选中项仍为 `* 26105561061120 识动`；脚本未发出过 `ade use` |

关键产物（`/tmp/loom-e2e-final/workspace/.agent-teams/loom-e2e/`）：

- `team.json`：`member.id = 8ecbc006-51a5-4678-871c-623c93791a66`（DSH 桥接子会话 id）、`member.loomSessionId = 1d33b85f-8fc3-477a-a380-3f0369951eb7`（真实 Loom 会话 id）、`captainSessionId = session-f96e21fa-a777-49b4-9547-51df631a9b9b`。
- `tasks[0]`（t1）：`status=completed`、`output=E2E-20261207045008-A1`、`attemptId=15a7d152-…`（由 Loom 侧 MCP `claim_task` 取得）。
- `inbox/captain.jsonl`（1 条）：`from=looper`、`sourceTaskId=t1`、`sourceAttemptId=15a7d152-…`、`sourceTaskStatus=completed`、`content=E2E-20261207045008-A1`。
- `loom/looper.json`（0600）：`runs=3`；`loom/mcp/looper.json`（0600）含 `AGENT_TEAMS_BOARD_URL`、`AGENT_TEAMS_BOARD_TOKEN`、`AGENT_TEAMS_TEAM`、`AGENT_TEAMS_MEMBER` 四个环境变量（token 只在文件里，不打印）。
- `loom/looper.events.jsonl`（236 KB）：Loom 侧真实 stream-json transcript，含 `mcp__agent-teams__claim_task`×6、`update_task`×9、`send_message`×6、`status`×3；三个 `result` 事件分别为 `E2E-…-A1`、`RECALL-…`、`E2E-…-A1`，`session_id` 全部是同一个 Loom 会话，证明三次 turn 都续在同一持久会话里。

## 失败模式与阶梯处理记录

1. **桥接模型走捷径（最值得注意）**：第一次真实尝试里，成员桥接模型（`bailian/deepseek-v4.1-flash-1017`）看到任务后直接用自己原生 `agent_teams_claim_task/update_task/send_message` 把任务做完并回复，`loom/looper.json` 的 `runs=0` —— 任务板看起来成功，但 **loom 一步没跑**。这不是"失败"，而是"假通过"风险：判断 Loom 是否真的执行，必须看 `runs≥1` + transcript + `session_id`，不能看任务的 completed 状态。脚本因此把"只调 `loom_exec`、不许用别的工具"写进队长消息，并以 transcript 里的 `mcp__agent-teams__*` 调用作为 Loom 执行证据。
2. **队长 turn 退出码 1 不是失败**：队长 turn 结束时成员子会话仍在执行（`reason.kind=blocked`）。脚本只记录退出码，pass/fail 全部由产物判定；文档也按这个口径记录（不把"进程启动/HTTP 200"当通过）。
3. **阶段 3 初次失败（实现参数用错，非产品缺陷）**：直接调用 `installLoomRuntime` 时漏传 `memberBackend/permissionMode/maxResultChars`，`--permission-mode undefined` 让 loom 900ms 内退出 1，且 `maxResultChars=undefined` 让错误文本被截成 `… (truncated at undefined characters…)`，掩盖了 stderr。补齐选项后阶段通过。给后续脚本的教训：`LoomRuntimeOptions` 是全字段必填，直连后端时必须给全；另外 `truncate()` 在 `maxResultChars` 未定义时会输出 `undefined` 字样（仅直连误用会触发，插件路径始终传值，故未改 src，仅记录）。
4. **重跑 token 漂移**：`--only stage4` 单阶段复跑时脚本进程的 tag 变了，用它算出的期望 token 与上一轮持久会话里的 token 不一致，导致 240s 超时。修复为从 transcript/任务记录反推期望 token（真实证据优先），单阶段复跑随后通过。
5. **单 DEFAULT 路由可用**：本次默认 ADE（识动/glm-5.4）未出现 "Prompt is too long"，各 turn 17s/3.7s/5s 级完成，无需 `--model kimi-k3` 降级；阶梯的①未被触发，②③④也未触发。
6. 阶段 3 中断后 `lastRun.exitCode` 两次分别为 `2`（进程已收到 SIGTERM 的状态）和 `null`（信号尚未落入状态），不影响 `status=aborted` 与"无存活进程"两条硬证据；脚本按状态而非退出码断言。

## 可重复性（连续两次全量运行）

| 运行 | 证据目录 | 结果 | 关键差异 |
| --- | --- | --- | --- |
| 第一次 | `/tmp/loom-e2e-final` | `PASSED — 24/24 checks`，退出码 **0** | stage1 headless exit 1（blocked）、Loom turn 17.1s；token `E2E-20261207045008-A1`；Loom 会话 `1d33b85f-…` |
| 第二次 | `/tmp/loom-e2e-repeat` | `PASSED — 24/24 checks`，退出码 **0** | stage1 headless exit 0、Loom turn 16.9s；token `E2E-20261207045121-A1`；Loom 会话 `0d1f1193-…`（新会话，符合预期） |

两次的队长会话、Loom 会话、attempt_id 各不相同（每次都是真实新会话），但同一套判定全部通过；说明入口可重复执行、按退出码判定，不依赖固定 id。两次都未触发 `--model kimi-k3` 降级。

## 未验证 / 已知边界

- **真实 loom 的模型行为不保证服从**：本次靠"只调一次 `loom_exec`"的强指令迫使桥接模型走 Loom；换模型/换 prompt 时仍可能自己答（见失败模式 1）。这是产品层面的提示，不是后端缺陷。
- 多 ADE 并行未验证且 t2 已证明当前版本不可行（`exec` 无 `--ade-id`；隔离 HOME 无法复用共享登录；`ade use` 只影响新进程）。因此本验证只用单 ADE。
- `permissionMode: bypassPermissions` 是 t4 选定的默认值，本次沿用；更严格权限模式下的工具可用性未验证。
- 崩溃（SIGKILL 宿主）后的孤儿清理只由 t4 的启动 sweep + 单元测试覆盖，本次阶段 3 是正常中断路径，不是宿主崩溃路径。
- Linux/Windows 的 shared-auth 差异未验证（本机 macOS）。
- 单阶段复跑依赖上一轮产物目录（`--only stage3` 不需要，`--only stage2/stage4` 需要同目录已跑过 stage1）。

## 相关文件

- 入口脚本：[scripts/loom-real-e2e.mjs](../scripts/loom-real-e2e.mjs)
- 机器可读证据：`/tmp/loom-e2e-final/evidence.json`（含 24 条检查、阶段耗时、token、verdict）
- 日志：`/tmp/loom-e2e-final/logs/`（stage1/2/4 headless 事件序列、stage3 后端日志，均已脱敏）
- 设计约束：[docs/loom-members-ade-spike.md](loom-members-ade-spike.md)、[docs/loom-members-design.md](loom-members-design.md)

## t11 复审追加（blocker 修复后）

t10 审查发现的 blocker（桥接模型可以直接用宿主工具干完任务，`runs=0`）在 t11 修复后，本脚本新增两道防假通过断言：

1. **桥接会话日志断言**：stage1 结束后读取成员 `member.id` 对应的 DSH 会话日志（`<DSH_HOME>/sessions/**/session-<id>/session.v4.jsonl.zstd`，`zstd -dc` 解码），断言所有 `tool/call` 的名字只有 `loom_exec`；找不到日志或 zstd 不可用都记为失败，不静默跳过。
2. **凭据不落仓库**：断言团队目录 `loom/` 下不残留任何 `mcp*.json`（token 配置现在写到系统临时目录并在轮次结束删除）。

服务端另有一道强制：Loom 成员的桥接会话 id 直接调用 `claim_task`/`update_task`/`send_message`/`status` 会被拒绝（`Loom-backed member ... must act through loom_exec`），由 `scripts/loom-members-runtime.test.mjs` 的 `board guard` 用例覆盖；MCP token 路径不受影响（`node scripts/loom-mcp-smoke.mjs` 覆盖）。

本地重跑：`pnpm build && node scripts/loom-real-e2e.mjs`（需要已登录 loom、选中 ADE，且不并发跑其他 loom 任务）。
