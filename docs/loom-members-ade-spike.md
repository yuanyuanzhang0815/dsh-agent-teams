# Loom 跨 ADE 并行可行性 spike（loom 2.0.53 / macOS）

> 性质：只读可行性验证，不改产品代码。所有实验用最小 prompt + 超时，凭证不落盘（日志里只出现 `ANTHROPIC_API_KEY=ade-<adeId>` 这类派生值）。
> 时间：2026-12-07。机器：macOS arm64，loom 2.0.53（`/Users/yuanyuanzhang/.local/share/node/bin/loom`），配置根 `~/.loom`，服务 `https://loom.aicoda.tech`。
> 原始证据：`/tmp/loom-ade-spike/`（每次运行一组 `<label>.out` / `<label>.err.log`，runner 见同目录 `run.py`、`concurrent.py`、`seam3.py`、`seam3b.py`）。

## 1. 结论

1. **同一 ADE 多进程并行：天然支持。** 两个 `loom exec` 同时跑，各自独立 session，exit 0，重叠 7.94 s，互不干扰（E2）。
2. **跨 ADE 并行：当前版本不可行。** 三条候选路线全部不成立或只能串行：
   - ① `loom exec --ade-id <id>`：**不存在该参数**，wrapper 把未知参数透传给底层 binary，binary 直接拒绝（exit 1，`unknown option '--ade-id'`）（E3）。
   - ② 每 ADE 隔离 HOME/凭证：ADE 选择确实按 `HOME` 隔离（`loom paths` 跟着 HOME 走），但**共享登录不可复用**：干净 HOME 下 `loom whoami` 报 `storage_unavailable`（exit 3），把 marker 拷过去也一样，symlink 方案报 `permission_denied`（E4）。要做就得每个 HOME 重新交互登录，且认证是账号级而非 ADE 级，凭证治理成本不可接受。
   - ③ 全局 `ade use` 串行切换：能切（exit 0，0.3 s），但**只影响切换之后新起的进程**；切换前已启动的进程仍持有启动时快照的 ADE（同一 pid 的 env 在切换前后都是 `ICODE_ADE_ID=26105561061120` / `LOOM_ADE_RESOURCE_ID=49`），新进程才用新 ADE（E5–E7）。它可以被"串行使用"，但无法支撑并发成员各自绑定不同 ADE。
3. **对成员后端的直接结论：必须假设"单 ADE"。** 全机同一时刻只有一个全局选中的 ADE；跨 ADE 并发需要上游支持 per-exec ADE（或自行 spawn bundle binary + 手工注入 env，未验证）。多 ADE 只能串行排队 + 切换前记录、结束后恢复。
4. **接缝（承重接缝）已验证可用，但有两个必须写进设计的细节**：会话续聊必须用 `--resume <uuid>`（`--session-id` 是 create-only，二次使用报 `already in use`）；中断必须在进程组/进程树层面杀（SIGTERM wrapper 会带走整棵树，SIGKILL wrapper 会留下孤儿 binary）。

## 2. 证据表（跨 ADE 部分）

| # | 命令（cwd `/tmp/loom-ade-spike`） | 退出码 / 耗时 | 关键输出 | 日志 |
| --- | --- | --- | --- | --- |
| E1 | `loom exec --output-format json --max-turns 2 "Reply with exactly the two characters: OK"` | 0 / 6.03 s | `result="OK"`，`model=glm-5.4`，单次成本 $0.170 | `e1-single-baseline.{out,err.log}` |
| E2 | 两个并发：`concurrent.py` 同时跑 A1、B2 两个短任务 | 0,0 / 7.94 s, 10.05 s | 结果分别为 `A1`/`B2`；`overlap_window_s=7.94`；session `4c08b8dd-…`、`43807558-…` 各自独立 | `e2-same-ade-2proc-p0/p1.*` |
| E3 | `loom exec --output-format json --ade-id 26818393505792 "Reply with exactly: OK"` | 1 / 1.11 s | stderr：`error: unknown option '--ade-id'` + `(Did you mean --add-dir?)` | `r1-exec-ade-id.*` |
| E4 | `HOME=/tmp/loomspike-home-a loom whoami`；`HOME=/Users/yuanyuanzhang/loomspike-home-e loom whoami`（干净 HOME + 拷贝 marker） | 3 / <1 s | `[loom] storage_unavailable: 共享登录状态暂不可用。…`；symlink `~/.loom/{bin,auth,auth-store-metadata-v1}` 时变为 `[loom] permission_denied` | `r2-whoami*.err.log` |
| E5 | `loom ade use 26818393505792` | 0 / 0.3 s | `✓ 已切换到 ADE 26818393505792 (kimi-k3)`；`loom env` 变 `/loom/ade/128/` | `r3-launch.json`、`r3b-*` |
| E6 | 在 识动 上起长任务（`sleep 20`），运行中 `loom ade use 26818393505792` 后检查同一 pid 的 env | – | 同一运行中进程仍是 `ICODE_ADE_ID=26105561061120`、`LOOM_ADE_RESOURCE_ID=49`、`BASE_URL=…/ade/49/`；新 exec 输出 `"model":"kimi-k3.1-pro-highspeed:cloud"`、`ALT-OK`（exit 0，6.81 s） | `r3c-long.*`、`r3b-short-alt.*` |
| E7 | `loom ade use 26105561061120` 恢复 + `loom ade list` | 0 / <1 s | `* 26105561061120  识动 · 产品经理  glm-5.4` | 现场输出 |
| E8 | 切换期间那个长任务是否受影响 | 0 / 26.5 s | `LONG-DONE`；事件里模型列表 `glm-5.4` / `openai-glm-5.4-139`，没有变成 kimi | `r3c-long.*` |

补充事实（来自 wrapper 源码 `~/.local/share/node/lib/node_modules/@aicoda/loom-cli/dist/cli.js`，与实验一致）：

- ADE 选择是**全局文件**：`~/.loom/clients/loom-cli/<hash>.json` 里的 `selectedAdeId`，按 profile root + service + userId 索引；wrapper 在 spawn 时解析一次并 `buildIcodeEnv()` 覆盖子进程的 `ICODE_ADE_ID` / `LOOM_ADE_RESOURCE_ID` / `LOOM_ADE_NAME` / `ANTHROPIC_BASE_URL` / `ANTHROPIC_API_KEY=LOOM_API_KEY=ade-<adeId>`。
- `LOOM_HOME`、`LOOM_CONFIG_DIR` 不改变 wrapper 的 profile root（实测 `loom paths` 仍是 `~/.loom`）；隔离只能靠 `HOME`。
- darwin 走 shared-auth 辅助进程（`--internal-auth-store-stdio`），marker 文件被 `isSymbolicLink()` 拒绝，所以"隔离 HOME + 软链共享凭证"路线在代码层面就被否掉。

## 3. 接缝 spike（session / stream-json / interrupt / MCP）

### S1 会话续聊：`--session-id` 是 create-only，续聊必须 `--resume`

| 动作 | 退出码 / 耗时 | 结果 |
| --- | --- | --- |
| `loom exec --session-id <SID> "…secret code ZX-9174…"` | 0 / 7.5 s | `result="STORED"`，`session_id=SID`（SID=`9ddfbb3a-2830-4be7-93f2-2d33be6b7635`） |
| 第二次同 `--session-id <SID>` | 1 / 0.9 s | stderr：`Error: Session ID 3c1e5a5d-… is already in use.` |
| `loom exec --resume <SID> "…code?"` | 0 / 8.1 s | **`result="ZX-9174"`，`session_id` 仍是同一个 UUID**；跨进程记得上下文 |
| `loom exec --resume <不存在的 UUID>` | 1 / <1 s | stderr：`No conversation found with session ID: e4c2f193-…` |

- 会话落盘位置：`~/.loom/projects/<escaped-cwd>/<uuid>.jsonl`（实测 `/private/tmp/loom-ade-spike` → `~/.loom/projects/-private-tmp-loom-ade-spike/9ddfbb3a-….jsonl`）。
- **降级/设计口径**：桥接会话在创建时用显式 UUID（`--session-id`）建一次，之后每轮一律 `--resume <uuid>`。不需要退化成"单轮 exec + 桥接会话只作 UI"。注意 `--resume` 不存在的 id 会直接失败，桥接层要能识别并重建。

### S2 `--output-format stream-json` 事件序列（一轮）

exit 0 / 12.15 s，逐行 JSON，类型序列：

```
system/starting → mcp_status_update → kernel_trace ×8 → system/ade_capabilities
→ system/init → token_usage(pre_call) → system/ade_capabilities → kernel_trace
→ assistant → api_usage → token_usage(turn_end) → result
```

`result` 事件：`{"subtype":"success","result":"STREAM-OK","is_error":false,"stop_reason":"end_turn","session_id":"a78a183c-…"}`。
注意：`--output-format json` 模式会在事件数组**之前**先往 stdout 打一条裸的 `token_usage` JSON 行（`"phase":"pre_call","sessionId":"unknown"`），解析器要同时容忍"裸行 + 单行数组"两种形状。

### S3 中断语义：SIGTERM wrapper 干净，SIGKILL wrapper 留孤儿

| 场景 | 观测 |
| --- | --- |
| SIGTERM wrapper（node pid 13162） | wrapper 变 zombie、exit 143；6 s 内整棵树消失：auth 辅助进程、binary `…/bundles/auth-4e0e82…/loom --print`（13164）、工具 shell `/bin/zsh -c …`（13210）、`sleep 60`（13212）全部退出，`ps` 无残留 |
| SIGKILL wrapper（node pid 13403） | wrapper `rc=-9`；二进制 13449 在 T+20 s 仍存活（`ORPHANED_BINARY_PIDS [13449]`），会继续把当前这一轮跑完；需人工 TERM 才退出 |

- 结论：中断**不能只 terminate wrapper**。实现要 `spawn(..., { detached: true })`（新进程组）+ 对 `-pgid` 发信号，并在 bridge 重启时按记录的 pgid 兜底清理孤儿；否则 SIGKILL/崩溃场景会留下继续烧 token 的 loom 进程。
- 附带发现：宿主机上本来就有一批 `Loom.app` 的 `loom --print` 常驻进程（ppid=40174），与 `loom exec` 无关，pgid 不同，按组清理不会误杀。

### S4 MCP 注入：`--mcp-config` + `--strict-mcp-config` 真实可用

最小 stdio server：`/tmp/loom-ade-spike/mcp/server.js`（stdlib 手写 JSON-RPC，`initialize` / `notifications/initialized` / `tools/list` / `tools/call`，方法调用追加写 `mcp/server.log`），配置 `mcp/mcp.json`：

```json
{"mcpServers":{"loomspike":{"type":"stdio","command":"node","args":["/tmp/loom-ade-spike/mcp/server.js"]}}}
```

```
loom exec --output-format json --max-turns 4 \
  --mcp-config /tmp/loom-ade-spike/mcp/mcp.json --strict-mcp-config \
  "Call the tool named mcp__loomspike__echo with argument text exactly MCP-WORKS-2, then reply with exactly the text the tool returned."
```

- exit 0 / 10.69 s；输出里出现 `mcp__loomspike__echo` 与 4×`MCP-ECHO:MCP-WORKS-2`。
- server 侧 `server.log` 证明协议握手完整：`server started` → `recv method=initialize` → `recv method=notifications/initialized` → `recv method=tools/list` → `recv method=tools/call`（`text=MCP-WORKS-2`）。
- 工具命名规则：`mcp__<serverName>__<toolName>`。
- 不加 `--strict-mcp-config` 时，用户级 MCP（如 `shared-mem0`，来自 `~/.pi/mem0-server/loom_mcp.py`）会被自动连上并出现在 `mcp_status_update` 事件里；要隔离测试/避免污染必须加 strict。
- MCP server 的 stderr 不会出现在 `loom exec` 的 stderr 里（被 wrapper 吞掉），排障只能靠 server 自己写文件；团队任务板 MCP 必须自带日志。

## 4. 对设计票（t3）的约束

- **C1 单 ADE 假设**：成员后端必须假设全机同一时刻只有一个选中 ADE；不得把"每个成员不同 ADE"作为默认能力对外承诺。
- **C2 多 ADE = 串行队列**：若产品要求多 ADE，只能串行：记录当前 ADE → 切换 → 起进程 → 结束后恢复；需要跨进程锁（文件锁）避免两个成员同时切换；切换窗口内新起的进程会落到错误的 ADE。
- **C3 env 注入无效**：`ICODE_ADE_ID` 等环境变量会被 wrapper 的 `buildIcodeEnv()` 覆盖，外部注入不能 per-exec 选 ADE。
- **C4 中断按进程组**：detached spawn + `killpg`；bridge 启动时清理上次遗留的 pgid；不能假设"kill wrapper 就完事"（SIGKILL 会孤儿）。
- **C5 续聊契约**：首次 `--session-id <uuid>`（持久化 uuid），之后 `--resume <uuid>`；`already in use` 说明并发重入了同一会话，桥接层要互斥；`No conversation found` 要能重建。
- **C6 MCP 注入契约**：`--mcp-config <file> --strict-mcp-config`，config 文件只放命令与参数，不放 secret（secret 走 env）；工具名按 `mcp__<server>__<tool>` 解析；MCP 进程 stderr 需自行落盘。
- **C7 事件解析**：`json` 模式容忍"裸 token_usage 行 + 单行数组"；`stream-json` 按行解析，`result` 事件带 `session_id` / `is_error` / `subtype`。

## 5. 未验证 / 限制

- **未验证**：直接 spawn `~/.loom/bin/bundles/<hash>/loom` 并手工构造 env（理论上的路线 ④，可绕开全局 `ade use`），需要自建 token 注入；`--resume` 在进程被 kill 后的 transcript 一致性；同一 session 并发 `--resume` 的锁行为；Linux/Windows 的 shared-auth 差异；loom 升级后 ADE 选择文件格式是否变化。
- 实验只在 macOS + loom 2.0.53 上做；每条结论附了命令，换机器需重跑 E2/E3/E4/S1/S3/S4。
- 成本：glm-5.4 下每次短调用约 $0.17；全程十余次调用，属最小样本，未跑完整团队任务。
