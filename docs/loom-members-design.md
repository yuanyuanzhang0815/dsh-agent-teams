# Loom 成员后端设计（t3，唯一设计依据）

> 状态：设计完成，待 t4–t8 按本文件实现。本文件由 t3 唯一拥有；t4–t8 只读，实现中若发现设计不成立，必须把证据交回 captain 由 t3 修订，不得各自改设计。
> 依据：真实代码（feat/loom-members，main `354129c2`）、`docs/loom-members-ade-spike.md`（t2 实测）、`docs/loom-members-handoff.md`、`docs/loom-members-notes.md`。
> 硬约束：不新增运行时依赖；不改 `pnpm-lock.yaml`；不升级 `devDependencies`（0.2.1-rc.2 仅用于类型/构建，运行时按宿主 0.2.2-rc.5 验证）；默认关闭，`spawn`/`fork` 行为零变化。

## 0. 结论摘要

| # | 决策 | 结论 |
| --- | --- | --- |
| 1 | 成员形态 | 在 `spawnMember`（`src/members.ts:1071`）内按 `team.memberBackend` 分支，**不**新增 subagent provider，**不**用 LLM adapter 作主方案 |
| 2 | 桥接 vs loom | `member.id` 仍是 DSH 桥接子会话 id；loom session id 存 `.agent-teams/<team>/loom/<member>.json`，不塞 `runtimeSetup`、不塞 `team.json` |
| 3 | 执行通道 | 桥接会话以 `loom_exec` 为唯一执行通道，由桥接模型每轮调用；工具内 `loom exec --resume` 跑持久会话；DSH 会话页看到 tool call + 最终结果 |
| 4 | MCP 桥 | 自有 stdio shim（零依赖 JSON-RPC）+ 插件进程内 127.0.0.1 HTTP RPC；per-member Bearer token；四个成员工具，attempt_id 语义不变 |
| 5 | 恢复 | 中断 = killpg（S3）；插件重启 = 杀孤儿 + loom session 落地文件保留 + 下一条消息 `--resume` 续跑；不允许静默新建会话 |
| 6 | 配置 | 团队级 `memberBackend: 'dsh'|'loom'` + `loom` 块（create/edit_plan 写入）；插件级只给默认值；profile 级留给后续；默认 `dsh`；成员运行后不可切换 |
| 7 | 失败 | 预置降级阶梯（模型→单轮→隔离复现→failed 上报），禁止用降级掩盖真实 loom 失败 |
| 8 | 证据 | 续跑（S1）、stream-json（S2）、killpg（S3）、stdio MCP（S4）均成立；**接缝 spike 未覆盖的只有宿主侧 `loom_exec` 合规与 MCP 协议细节**，用 t4-G1 / t5-G2 两道真机门兜底 |

## 1. 成员形态：为什么分支 `spawnMember`

### 1.1 主方案

`team.memberBackend === 'loom'` 时，`spawnMember` 仍通过 `config.memberProvider`（默认 `spawn`）创建**同一个可续聊 DSH 子会话**，只改三处：

1. 传入的 persona 换成 `loomBridgePersona`（职责：转发，不直接干活）。
2. toolFilter 换成 `{ allow: ['loom_exec'], deny: [...CAPTAIN_TOOL_NAMES] }`。**0.2.2 实测限制**：managed-activation 路径在 `src/harness-compat.ts:150-162` 丢掉 `request.toolFilter`（`SubagentActivationSpec` 类型里就没有该字段），filter 无法保证在桥接会话第一轮生效。第二道防线是把 setup 传给 `withPending`，由 `installMemberSelectionRuntime` 在 child-ready 时 `childCtx.tools.restrict(...)`；宿主仍不应用时由工具层兜底：Loom 成员的桥接会话 id 直调 `claim_task`/`update_task`/`send_message`/`status` 会被服务端拒绝（错误文案 `Loom-backed member <name> must act through loom_exec; board changes go through the MCP bridge`），只有 MCP board token 路径放行。
3. 初始 prompt 换成 `loomBridgeWelcome`（不是 DSH 成员欢迎语）。

其余全部复用：`startMemberWithLenientFilter`、`member.id = childId`、`runtimeSetup = { persona, toolFilter }` 冷恢复、`deliverToMember`/`interruptMember`、邮箱、调度器、质量门禁、Web 面板。Loom 侧真正的成员提示（`memberPersona` 的 MCP 版本）由 `loom_exec` 在首次运行时注入。

### 1.2 为什么不新增 subagent provider

- provider 契约拥有会话创建、continuable 恢复、interrupt、toolFilter 与宿主准入（`guardSubagentCreation`、`startMemberWithLenientFilter` 的宽松重试等，`src/members.ts:1100-1140`）；插件自建 provider 等于重写这些，且要同时兼容 0.2.1-rc.2 与 0.2.2-rc.5 两代宿主。
- 现有所有成员不变量（`member.id` 语义、`runtimeSetup` 冷恢复、attempt/调度器/质量门禁）都绑定在“DSH 子会话”上，另起 provider 会把“成员”拆成两套身份。
- 让 DSH 会话“看起来还是成员会话”正是用户要求；分支方案天然满足。

**不可行条件**：若 t4 发现宿主不允许多 agent 路由里出现自定义工具（`toolFilter` 无法隐藏 `agent_teams_*`），或 `loom_exec` 无法在成员过滤下注册，则本方案退回“LLM adapter”备选（见 1.3），并需用户确认。

### 1.3 为什么不用 LLM adapter 作主方案（备选，需新 spike + 用户确认）

宿主确实提供 `ctx.llm.registerAdapter(providers, adapter)`（`node_modules/@deepseek-ai/dsh-llm/lib/types/index.d.ts:262`），可把桥接模型换成 `loom` 路由，让 DSH 直接流式收到 loom 文本。本次不选它作主方案，理由：

1. **跨代未验证**：类型来自 0.2.1-rc.2，真实宿主 0.2.2-rc.5；适配器接口（`purpose: 'compaction' | 'session-title'`、`listModels`、`providerRetryPolicy`）在宿主侧的行为没有实测。
2. **压缩/标题会污染真实 loom 会话**：DSH 触发的 `compaction` 若直接进成员 loom 会话，会插入与任务无关的轮次；必须另行开临时会话或伪造摘要，都是新的失败面。
3. **会话页看不到“调用 loom”这一步**：adapter 下 loom 的工具调用不会成为 DSH 事件，只能看到最终文本；用户明确要“能看到 dsh 调用 loom 的那个会话”。
4. **模型目录/路由校验、usage、重试**都要额外适配，收益只是省一次桥接模型调用。

**重启条件**：t4-G1（见 §9.3）证明桥接模型不能稳定调用 `loom_exec`，且用户接受“无 tool call 展示 + 额外压缩处理”，才允许切 adapter；切换前必须补一个 30 分钟 spike。

## 2. 桥接会话与 loom 会话映射

### 2.1 id 与存储层

| 数据 | 位置 | 所有者 |
| --- | --- | --- |
| DSH 桥接子会话 id | `team.json` 的 `member.id`（`src/types.ts:264`） | 现有成员生命周期，不变 |
| loom session UUID | `.agent-teams/<team>/loom/<member-slug>.json` | 新增 `src/loom/state.ts` |
| loom 原始事件流 | `.agent-teams/<team>/loom/<member-slug>.events.jsonl` | 同上（面板读取） |
| 运行锁 | `.agent-teams/<team>/loom/<member-slug>.lock`（pid + startedAt） | 同上 |
| MCP 配置 | `$TMPDIR/agent-teams-mcp/<team-slug>/<member-slug>-<runId>.json`（0600，每次运行重建、轮次结束删除，**不落在仓库/工作区**） | t5 生成，t4 传入路径 |

`<member>.json` 结构（版本化，允许追加字段）：

```json
{
  "version": 1,
  "teamId": "loom-members",
  "member": "architect",
  "bridgeSessionId": "dsh-child-session-id",
  "loomSessionId": "uuid",
  "cwd": "/abs/workspace",
  "model": "glm-5.4",
  "permissionMode": "bypassPermissions",
  "createdAt": 0,
  "updatedAt": 0,
  "sessionLost": false,
  "lastRun": { "runId": "uuid", "startedAt": 0, "endedAt": 0, "status": "ok|error|interrupted|timeout|aborted", "exitCode": 0 }
}
```

**不要**放进 `runtimeSetup`：`src/types.ts:300` 把它定义为 `{ persona, toolFilter }` 的宿主恢复契约，混入 loom 字段会破坏冷恢复校验（`src/members.ts:660-790` 用 `savedMember.runtimeSetup` 恢复 persona/filter）。
**不要**放进 `team.json`：loom 每次运行都更新，会放大 `withTeamLock`（`src/state.ts:1-240`，进程内串行）的写冲突；而且 team.json 是 captain/成员共享的可读文件，token 等敏感信息不应进入。

### 2.2 冷恢复

- 插件启动 → 读 `team.json` → `member.id` 不变的成员由宿主按现有 continuable 逻辑恢复，`runtimeSetup` 照旧；loom 文件仅在需要时读取。
- 桥接会话丢失：下一次 `dispatch` 走现有 `spawnMember` 重建桥接会话（`spawnError` 路径不变），复用 loom 文件里的 `loomSessionId`，首轮 `--resume`；记 `loom.bridge_respawned` 事件。
- loom 会话丢失（`No conversation found`，S1 实测报错文本）：自动新建 UUID 并置 `sessionLost: true`，`send_message` 通知 captain“成员 loom 会话已重建，上下文丢失”；**不允许**静默当成同一会话继续。
- 工作区搬迁：loom session 落在 `~/.loom/projects/<escaped-cwd>/`（S1 证据），搬目录后 UUID 找不到属预期；用 `cwd` 字段检测并走“重建 + 通知”路径，文档明说限制。
- 实现（t11）：桥接会话变化时向 `.events.jsonl` 追加 `agent_teams/bridge_respawned`；`prepareMember` 检测 `cwd` 漂移后新建 Loom 会话、`sessionLost: true`、`runs: 0`，写入 captain 邮箱（文案含旧/新 session id）。

## 3. 执行通道：`loom_exec`

### 3.1 一轮的输入/输出

```
captain/队友消息 ──deliverToMember（不变）──▶ 桥接 DSH 子会话（桥接模型）
   └─ 桥接模型必须调用 loom_exec({ prompt })（唯一可见工具）
        └─ 工具：loom exec --resume <uuid> --output-format stream-json ...（detached）
             ├─ 解析事件 → assistant 文本累加、result 收口
             └─ 返回 { text, session_id, stop_reason, is_error, run_id, transcript }
   └─ 桥接模型把工具结果原样作为回复（persona 约束）
```

- 工具参数只有 `prompt: string`；身份来自 `exec.agent.id`（桥接子会话 id），**不接受**模型传入的 team/member/session。
- 非 loom 成员的调用直接报错：`loom_exec is only available to Loom-backed members`。
- 首次运行 prompt = `loomMemberPersona` + `loomMemberWelcome` + 用户消息；之后只发用户消息。persona 里给出 MCP 工具全名（`mcp__agent_teams__claim_task` 等）。
- 返回文本 = loom `result.result`；超过 `maxResultChars`（默认 60000）截断并附 transcript 路径。完整输出始终写 events 文件，面板可看。

### 3.2 进程与参数

- 可执行文件：`loom`（PATH 查找；`team.loom.executable` 可覆盖，便于 t7 假 loom）。
- 必带：`--output-format stream-json`、`--permission-mode <team.loom.permissionMode>`、`--mcp-config <file>`、`--strict-mcp-config`（S4：不加 strict 会加载用户级 MCP）、`--resume <uuid>`（已有会话）或 `--session-id <uuid>`（首次，create-only，S1）。
- 可选：`--model <team.loom.model>`（会话级 hint，不改 ADE 全局路由；默认不传，用 ADE 路由）。
- `cwd` = 团队工作区根；`detached: true`，独立进程组。
- 环境：继承 + `AGENT_TEAMS_LOOM_MEMBER=<team>/<member>`，**token 不放 argv**（避免 ps 泄露），走 MCP config 的 `env`（C6）。
- 事件解析：逐行 JSON；只接受对象行，跳过无法解析的行（S2：json 模式会在数组前多一条裸 `token_usage`）；`assistant` 取 text block 累加，`result` 收口；`is_error`/`stop_reason` 透传。
- 超时：`team.loom.turnTimeoutMs`（默认 1800000）到时 killpg，返回 `timeout` 错误；DSH `AbortSignal` 触发同样路径，返回 aborted。
- 退出码非 0 且无 `result`：返回错误 + stderr 尾部（MCP stderr 会被 wrapper 吞，必须自行落盘，C6）。

### 3.3 DSH 会话页能到什么程度

- 能看到：用户消息、`loom_exec` 工具调用、最终工具结果、桥接模型回复。
- **看不到**流式输出：`ToolRunContext` 只有 `signal`/`deferContext`/`concludeTurn`（`node_modules/@deepseek-ai/dsh-tools/lib/types/index.d.ts:305`），没有工具进度 API。
- 补偿（t6）：`loom_exec` 把每条事件追加到 `.agent-teams/<team>/loom/<member>.events.jsonl`；TeamConsole 增加“Loom 会话”抽屉，轮询 tail 该文件（复用现有 Web 路由鉴权模式），显示实时输出与 session id。
- 中断：`agent_teams` 的 interrupt → 桥接 turn abort → `loom_exec` killpg（S3：SIGTERM wrapper 7s 整树退出；SIGKILL 留孤儿，故必须启动兜底清理）；下一轮 `--resume` 继续。
- steer（运行中插话）：当前桥接 turn 被工具占满，steer 只能排队到下一轮；不接 `--input-format stream-json`（未验证）。这是行为差异，t6 文档与面板需明示；急停请用 interrupt。

## 4. 团队工具 MCP 契约

### 4.1 传输

```
loom exec
 └─ (stdio, MCP JSON-RPC)  lib/mcp/loom-board-server.js   ← 零依赖，自身进程
      └─ (HTTP 127.0.0.1:<ephemeral>, Bearer token)  插件进程内 board RPC
           └─ 复用 agent_teams_* 核心业务函数（claim/update/send_message/status）
```

- 插件在 activate 时起一个仅绑定 `127.0.0.1` 的 HTTP server（端口 0，惰性启动，dispose 时关闭）；路由 `POST /board`，body 上限 1 MB。
- 每次 loom 运行前重建 `.mcp.json`（0600），内容形如：

```json
{"mcpServers":{"agent_teams":{"command":"node","args":["<abs>/lib/mcp/loom-board-server.js"],
 "env":{"AGENT_TEAMS_BOARD_URL":"http://127.0.0.1:<port>/board","AGENT_TEAMS_BOARD_TOKEN":"<token>"}}}}
```

- shim 实现 stdio JSON-RPC：`initialize`（返回 `protocolVersion` 与 `capabilities.tools`）、`notifications/initialized`、`ping`、`tools/list`、`tools/call`；未知方法返回 `-32601`；stdout 只输出协议消息，日志走 stderr。
- **不**直连 team.json：`state.ts` 的锁是进程内串行（不是跨进程文件锁），第二个进程直接读写会产生丢更新；必须回到插件进程执行。

### 4.2 工具清单（MCP 内名 → 现有工具）

| MCP 工具名 | 映射到 | 说明 |
| --- | --- | --- |
| `claim_task` | `agent_teams_claim_task` | 返回 attempt_id |
| `update_task` | `agent_teams_update_task` | 必须带 attempt_id；质量门禁/依赖重连照旧 |
| `send_message` | `agent_teams_send_message` | 发给 captain/队友 |
| `status` | `agent_teams_status` | 只读 |

工具描述与 inputSchema 从 `src/tools.ts` 的现有定义派生（共享常量或 `parameterSchemaSpecToJsonSchema`），t5 加一条 schema 一致性测试，禁止手抄漂移。loom 模型看到的实际名字是 `mcp__agent_teams__claim_task`。

### 4.3 身份 token

- 每成员 32 字节随机 hex，首次 loom 运行时签发；内存 `Map<token, {teamId, member, bridgeSessionId}>`，磁盘只存 sha256（`loom/<member>.token`，0600），用于插件重启后校验。
- 生命周期 = 成员活跃期；`remove_member`/`halt`/`delete` 立即 revoke；每天可用时滑动续期。**不**绑定单次运行（避免每次跑 loom 都换 token），token 只出现在 loom 子进程 env 与 0600 文件里。
- 校验：常量时间比较；token 必须映射到活跃成员，且 `bridgeSessionId` 仍属于该团队；失败返回统一 `unauthorized`，不泄露细节。
- 威胁模型：本机同用户进程可读 env；不承诺防御同用户攻击，只防跨团队/越权与误配。

### 4.4 attempt_id 与越权

- attempt_id 语义完全不变：`claim_task` 返回，`update_task` 必填且必须等于当前 attempt（`src/tools.ts:1914` 的 stale 校验），MCP 错误文本与 DSH 工具一致。
- 身份解析后，所有业务函数用 `callerId = bridgeSessionId` 重新走 `participantIdentityOf`（`src/tools.ts:275`），成员被移除/团队 halted 时自然失败；`assignee` 强制为 token 对应成员；`send_message` 收件人校验复用现有逻辑。
- RPC 只接受四个工具名；其他名字 403。模型传入的 `member`/`team` 字段一律忽略。

## 5. 消息、中断、下线、并发

| 场景 | 行为 |
| --- | --- |
| captain 发消息 | `deliverToMember` 不变（`src/members.ts:1185`）→ 桥接 turn → `loom_exec` |
| 队友直达消息 | 现有邮箱/`send_message` 不变；loom 成员的 MCP `send_message` 走同一函数 |
| 运行中 steer | 排队到下一轮（§3.3），不承诺实时注入 |
| interrupt | 桥接 turn abort → killpg（SIGTERM→3s→SIGKILL）→ 事件记 `interrupted`；下一轮 resume |
| 成员下线 | interrupt、revoke token、保留 loom 文件与 transcript；不删 `~/.loom` 会话 |
| 团队 halt/resume | halt：中断全部 loom 运行 + revoke；resume：下一次运行重签 token、重建 config |
| 插件重启 | 启动时按 lock 文件扫孤儿 pgid 并 killpg（C4），`lastRun.status='interrupted'`；MCP server 重新监听；旧 token 失效（config 下次运行重建） |
| 并发 | 每成员一把运行锁（in-process mutex + lock 文件 pid/startedAt；stale 判定 2×timeout 后 killpg 接管）；同 ADE 多进程并行已由 S1 证明可行，不加全局锁；不切 ADE |
| 幂等 | claim 幂等（已有 attempt 直接返回）；update 由 attempt_id 保护；工具调用不自动重试，进程崩溃后由下一条消息 `--resume` 继续，不重放同一 run |

## 6. 配置

### 6.1 形态

```ts
// 插件配置（src/index.ts 的 schema，默认值全部保持现状）
memberBackend: 'dsh' | 'loom' = 'dsh'      // 团队未显式指定时的默认
loom: {
  executable?: string                       // 默认 'loom'
  model?: string                            // 会话级 hint，默认不传
  permissionMode?: 'default' | 'acceptEdits' | 'bypassPermissions'  // 默认 'bypassPermissions'（用户拍板；无审批执行任意命令）
  turnTimeoutMs?: number                    // 默认 1_800_000
  mcp?: boolean                             // 默认 true；false 仅用于排障
  maxResultChars?: number                   // 默认 60_000
}
```

- 团队级：`TeamState.memberBackend?: 'dsh' | 'loom'` 与 `TeamState.loom?: {...}`（`src/types.ts:358`），创建时由 `agent_teams_create` 可选参数写入，staged 期间可用 `agent_teams_edit_plan` 覆盖；解析顺序：团队显式 > 插件配置 > `dsh`。profile 快照不承载 `memberBackend`/`loom`——本次只实现团队级与插件级，profile 级默认留给后续（不要按现有 profile 字段过度承诺）。
- **运行中不可切换**：任何成员 `id !== ''` 后修改 `memberBackend` 直接报错 `member backend is fixed once members are running`；切换需新建团队。
- 默认关闭：`memberBackend !== 'loom'` 时 `spawnMember` 走原路径，`src/tool-policies.ts`/`state.ts` 不写新文件；t7/t8 必须包含 `spawn` 与 `fork` 回归。

### 6.2 模型语义（必须写进文档）

- `member.provider/model` 在 loom 模式下是**桥接模型**（每轮转发用）；真正干活的模型是 `team.loom.model` 或 ADE 路由（`loom exec` 的 `--model` 只是会话级 hint，S2/notes）。t6 面板同时显示“桥接模型 / loom 模型”，避免误解。
- 桥接模型建议选便宜的；成员默认模型不强制改。

## 7. 文件级改动与分票边界

| 文件 | 内容 | 票 |
| --- | --- | --- |
| `src/types.ts` | `memberBackend`/`loom` 类型、Team 字段 | t4 |
| `src/loom/process.ts` | detached spawn、killpg、事件解析、孤儿清理 | t4 |
| `src/loom/state.ts` | loom 文件/锁/transcript 原子读写、token 哈希 | t4 |
| `src/loom/prompt.ts` | `loomBridgePersona`、`loomBridgeWelcome`、`loomMemberPersona` | t4 |
| `src/loom/tool.ts` | `loom_exec` 定义、身份校验、超时/中断 | t4 |
| `src/loom/backend.ts` | 激活注册、到期清理、首次/续跑判定、与 spawn 的接口 | t4 |
| `src/members.ts` | spawn 分支、filter 选择、interrupt/remove 清理 | t4 |
| `src/state.ts` | loom 目录路径 helper（不改锁模型） | t4 |
| `src/tool-policies.ts` | loom 成员 filter helper | t4 |
| `src/index.ts` | 配置 schema、`loom_exec` 注册、启动孤儿清理 | t4（t5 只加 server 生命周期，区块分离） |
| `src/board/callers.ts` | 从四个工具抽出按 caller 调用的核心函数 | t5 |
| `src/tools.ts` | 四个工具改为调用核心函数（行为不变） | t5 |
| `src/mcp/shim.ts` | stdio JSON-RPC shim（随包发布，需构建入口） | t5 |
| `src/mcp/server.ts` | HTTP board RPC、token 校验、错误映射 | t5 |
| `src/mcp/config.ts` | `.mcp.json` 生成、schema 派生 | t5 |
| `src/client/TeamConsole.tsx`、`team-console-state.ts`、`session-navigation.ts` | loom 徽标、session id、transcript 抽屉 | t6 |
| `docs/usage.md`、`docs/verification-guide.md` | 使用与验证说明 | t6 |
| `scripts/loom-fake.mjs`、`scripts/loom-members.test.mjs`、`package.json` verify 脚本 | 假 loom 集成 | t7 |
| 无（只跑真机） | 真机 e2e | t8 |

分票边界：

- **t5 必须依赖 t4 的代码，而不只是设计**：两者都改 `src/index.ts`（配置/工具注册 vs server 生命周期）并共享 `LoomActivation` 结构；建议 captain 把 t5 的依赖从 `t3` 改为 `t4`，或至少要求 t4 首日先落 `src/loom/backend.ts` 的接口供 t5 对接。否则并行会撞 `index.ts`/`types.ts`。
- t4 可自带解析器/状态/锁的单元测试，但“假 loom 全链路 + package.json verify 接线”归 t7，避免重复。
- t6 不改 `src/loom`、`src/mcp`、`src/tools.ts`；需要展示的数据由 t4/t5 已写入文件提供。
- t7 不改 `src/**`；发现实现 bug 提回 t4/t5，不在测试里绕过。
- t8 不改产品代码，只允许修复与设计一致的缺陷；设计缺口回 t3。

**本文件所有权**：`docs/loom-members-design.md` 只由 t3 修改；t6 不得把它当文档产物重写（t1 审查已发现过一次双所有权）。

## 8. 失败模式与降级

| 失败 | 检测 | 行为 | 降级/升级 |
| --- | --- | --- | --- |
| loom 未登录/凭证失效 | 首次运行 stderr/退出码、无 result | 工具返回可操作错误（`run: loom login`），本轮失败，不重试风暴 | 用户登录后重发；不改成员状态 |
| 模型路由不可用（如 `Prompt is too long`） | `result.is_error`/错误文本 | 原样上抛，captain 可见 | 手动切 `team.loom.model`（kimi-k3）；不自动切模型 |
| ADE 全局路由变化 | 运行前后用 `loom ade list` 记录当前 ADE（CLI 无 `current` 子命令，`ade use` 只影响新进程） | 记录事件；路由不一致时警告 | 不自动 `ade use`；用户确认 |
| 进程崩溃 | 无 result + 退出码；lock 残留 | killpg、标 `interrupted`、保留 session | 下一条消息 resume；启动时清孤儿 |
| MCP 断连/初始化失败 | `mcp_status_update`、tool 调用失败 | 本轮 `mcp_failed`；日志落盘 | 下次运行重建 config/重启 shim；仍失败则 `loom.mcp=false` 排障 |
| 桥接会话丢失 | 宿主 session 不存在 | 重建桥接、复用 loom session | 通知 captain |
| loom session 丢失 | `No conversation found` | 新 UUID + `sessionLost` + 通知 | 不静默续；需要时可让 captain 重新派任务 |
| 插件重启 | 启动扫描 | 杀孤儿、标 interrupted、重建 server | 消息驱动恢复 |
| 桥接模型不调用工具 | t4-G1/t7 观测 | 本轮无 loom 执行 | 加强 persona；仍失败 → 停工上报，考虑 adapter 备选（需用户确认） |
| 输出过大 | 长度阈值 | 截断结果 + transcript 指针 | 面板看全文 |

**真实 e2e 失败回退阶梯（t8 必须按序，不能跳级自欺）**：

1. 换 loom 模型/路由（`kimi-k3`）→ 重跑，记录证据。
2. 换桥接模型（更稳的可用模型）→ 重跑。
3. 单成员、单任务、最小 prompt 隔离复现；保留 loom session id 与 events。
4. 若仅 resume/MCP 失败，按设计降级到“单轮 exec（每次新 session）”或“禁用 MCP 只验证执行”，并**明确标注哪条需求未满足**。
5. 仍失败 → t8 判 `failed`，附完整证据交用户决策；**禁止**为了推送而把失败描述成通过，也禁止静默换成 spawn 后端。

## 9. 接缝证据对照（硬要求）

### 9.1 四条实证

| 断言 | 证据（t2 spike） | 结论 | 设计含义 |
| --- | --- | --- | --- |
| 同 UUID 续会话 | S1：`--session-id` 二次报 already in use（create-only）；`--resume <uuid>` 跨进程召回 ZX-9174，session id 不变；未知 id 报 `No conversation found` | **成立** | 首次 `--session-id`，之后 `--resume`；UUID 先落盘再启动；并发 resume 未验证 → 单成员运行锁 |
| stream-json 事件形状 | S2：system/init → token_usage → assistant → api_usage → result；result 含 `result`/`is_error`/`stop_reason`/`session_id`；json 模式多一条裸 token_usage | **成立** | 逐行容错解析，只认 JSON 对象行；以 `result` 收口；不依赖固定顺序 |
| kill 后孤儿 | S3：SIGTERM wrapper 7s 内整树退出；SIGKILL wrapper 留孤儿 binary ≥20s | **成立** | detached + killpg + SIGTERM→SIGKILL 升级 + 启动兜底清理；transcript 一致性未验证（resume 依赖它，t7 覆盖） |
| `--mcp-config` 拉起 stdio server | S4：initialize/initialized/tools/list/tools/call 全链路，工具名 `mcp__loomspike__echo`；不加 strict 会加载用户级 MCP | **成立（仅 echo）** | stdio 可行；协议版本、工具 schema、断连、真实 token 校验未验证 → t5-G2 用真实 loom 跑一次 claim/update |

### 9.2 续跑不成立时的降级方案（本环境不触发，但必须写清）

S1 已成立，主方案使用 `--resume` 链，不进入降级。若用户环境里续跑失效（例如 loom 升级后 UUID 不可跨进程）：

1. **单轮 exec**：每条消息新 session，把 `loomMemberPersona` + 之前 N 轮摘要拼进 prompt（上下文由插件维护），代价是历史靠插件重放。
2. **桥接会话仅作 UI**：执行仍单轮，DSH 会话页展示摘要；不承诺 loom 侧连续上下文。
3. 任一降级都会削弱“持久 loom 会话”的核心验收项，**必须用户确认后才能进实现票**，不得在实现里自动切换。

### 9.3 真机门（实现票前置，不通过就停）

- **t4-G1（桥接模型合规）**：真实宿主 + 真实 loom，单成员单轮，桥接模型必须调用 `loom_exec`，loom 返回标记文本；通过标准：DSH 会话有 `loom_exec` tool call、loom session 落盘、`--resume` 第二轮仍能召回标记。失败 → 停工上报，不得继续铺代码。
- **t5-G2（MCP 真机）**：真实 loom 通过 shim 完成 `initialize/tools/list` 与一次 `claim_task`；再验证 wrong token / 非成员 token / 已移除成员三种拒绝。只验证 echo 不算。
- **t8-G3（端到端）**：见 §10。

## 10. 验收定义建议（修正 t1 审查的“不可外部验收”）

| 票 | 可外部验收的证据 |
| --- | --- |
| t4 | `pnpm typecheck`、`pnpm build` 退出码 0；解析器/状态单测（非法行、create→resume、killpg、lock stale）；t4-G1 的真机 transcript 与 loom session 路径；`spawn`/`fork` 回归测试全绿 |
| t5 | MCP 握手 transcript（initialize/tools/list）；真实 loom 的 `claim_task` 成功；三种 token 拒绝；MCP 断连后下一轮自动恢复；schema 与 `src/tools.ts` 一致性测试 |
| t6 | `pnpm verify:team-console`；ego-browser 截图：loom 徽标、loom session id、transcript 抽屉、桥接模型/loom 模型两行；文档链接 |
| t7 | 假 loom 套件覆盖 resume、中断 killpg、MCP 断连/重启、并发锁、插件重启；`pnpm verify` 受影响项退出码 0 |
| t8 | 真实团队（captain + ≥1 loom 成员）：成员经 MCP claim→update（attempt_id 语义）→send_message；captain 收到；运行中 interrupt 后 resume；插件重启后继续；记录 `loom ade list`（当前 ADE）与 session id、events 路径；默认 `dsh` 团队回归；失败按 §8 阶梯处理 |
| t9 | 构建产物策略、git 提交清单、推送 fork（不开 PR）；本条不属于设计 |

## 11. 待用户确认 / 未验证

**需要用户拍板（影响体验，不影响可行性）**

1. 桥接模型每轮多一次 LLM 调用（成本/延迟）是否接受；若不接受，唯一替代是 adapter 方案（需新 spike）。
2. `permissionMode` 默认值：用户已拍板 `bypassPermissions`（无人值守更顺，风险是成员可在无审批下执行任意命令）；保留显式覆盖，`DEFAULT_LOOM_PERMISSION_MODE` 有单测锁定，不得静默改回 `acceptEdits`。
3. DSH 会话页只能看到最终结果、看不到流式输出（transcript 抽屉补偿）是否可接受。
4. 成员“模型”语义变为桥接模型 + loom 模型两行，是否接受。

**未验证项（实现票必须补证据）**

- `loom exec` 未登录/凭证失效的具体退出码与 stderr（t2 只测了隔离 HOME 的 storage_unavailable）。
- MCP 协议版本与 loom 实际客户端要求；工具 schema 的严格程度。
- 并发 `--resume` 同 session 的行为（设计用锁规避，不依赖宿主保证）。
- kill 后 loom transcript 是否完整可 resume（S3 未验证；t7/t8 覆盖）。
- Windows 上 detached/killpg 与 UDS/端口行为（本设计用 TCP 环回已避开 UDS；killpg 语义在 Windows 需 t7 说明）。
- `loom exec` 在 `--permission-mode default` 下遇到审批请求时是否阻塞（影响超时策略）。
