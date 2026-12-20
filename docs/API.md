# 控制面 HTTP API

大屏只和这一组接口说话。数据形状见 `web/src/api/types.ts`（与 `factory/aggregator.py`、`factory/events.py` 一一对应）。
时间戳是 epoch 毫秒；`t` 是运行时间的秒数（暂停不计）。除 `/api/health` 和 `/api/auth/*` 外都需要登录 cookie；错误统一是 `{detail: string}`
加相应的 HTTP 状态码。agent 的会话不走这一组接口，见「agent API」。

## 会话

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | `{ok, time}`，不需要登录 |
| POST | `/api/auth/login` | body `{password}` → 设置 HttpOnly cookie `af_session`；401 = 密码错，429 = 尝试过多 |
| POST | `/api/auth/logout` | 清 cookie |
| GET | `/api/auth/me` | `{authenticated, dev, edge}`；`edge` = `cloudfront`（口令登录）或 `kirocrew`（Kiro Crew app，没有口令，见文末） |

## 运行

| 方法 | 路径 | 返回 |
| --- | --- | --- |
| GET | `/api/runs` | `RunSummary[]`，新的在前（`iterations` = 已有几轮；`metrics` 见下） |
| POST | `/api/runs` | body `{name, brief, config?: Partial<RunConfig>}` → `{id}`，随即开始编译规格。开不了会话 → 503（`detail` 是原因）；`team_size` 超过 15、模型网关不提供、`materials` 目录不存在或没有文件 → 422 |
| GET | `/api/runs/:id/snapshot` | `Snapshot`（含 `iterations: Iteration[]`，最后一项是当前轮；`reviews: SpecReview[]`，新的在前） |
| GET | `/api/runs/:id/stream` | **SSE**，见「运行流」 |
| GET | `/api/runs/:id/timeline` | `Timeline`（每分钟一个采样，列式；含 `iterations`） |
| GET | `/api/runs/:id/events?after=&limit=&types=a,b&agent=&verdict=` | `FactoryEvent[]`，按 id 升序；`verdict=flag` 只要被标记的工具调用 |
| GET | `/api/runs/:id/agents/:agent/transcript?before=&limit=` | `{items: TranscriptItem[], next: string \| null}`，新的在前；`before` 传上一页的 `next` |
| GET | `/api/runs/:id/agents/:agent/stream` | **SSE**：`msg`（`TranscriptItem`）和 `ev`（该 agent 的 `tool.call` / `tool.result` / `llm.call` / `notice` / `agent.activity`） |
| GET | `/api/runs/:id/tables/:name?limit=` | `{columns: string[], rows: any[][], total: number}`，团队库里这张表最新的若干行（只读） |
| GET | `/api/runs/:id/spec` | `{spec_md, factory_yaml, version, commit}` |
| GET | `/api/runs/:id/features/:fid` | `{feature: Feature, tests: {path, source}[], history: {gate, ts, passing}[], mrs: MergeRequest[]}` |
| GET | `/api/runs/:id/gates/:gid` | `Gate` 的字段外加 `base`、`results: {featureId: bool}` 和 `log` |
| GET | `/api/runs/:id/mrs/:mid` | `{mr: MergeRequest, body, diffstat: {path, insertions, deletions}[], commits: {sha, title, ts}[]}` |
| GET | `/api/runs/:id/git` | `{main: string, path, branches: {name, agent, head, ahead, behind, updated_at}[], graph: {sha, parents: string[], ts, author, title, refs: string[]}[]}`；`path` 是仓库镜像在控制面主机上的路径（模拟运行没有仓库，是 `null`） |
| GET | `/api/system` | `SystemStatus`，见下 |

### `RunSummary.metrics`

运行列表页的工厂指标（`docs/DASHBOARD.md` §3.9）由这几项算出。给的都是总量而不是比率：页面把多次运行的分子、分母各自加起来再相除。

| 字段 | 说明 |
| --- | --- |
| `counters` | 累计计数器里的 `mrs_merged`、`mrs_rejected`、`mrs_conflict`、`monitor_checked`、`monitor_flagged`、`monitor_blocked`、`findings`、`nudges`，从团队开工起算；团队还没开工时是 `null` |
| `disputes` | agent 提出的异议条数 |
| `lead` | `{mrs, total_ms}`：已合入的合并请求数，和它们从创建到合入的总时长 |
| `cycle` | `{rounds, total_ms}`：全绿结束（`completed`）的轮数，和这些轮从发出指令到结束的墙上总时长 |

模拟运行的两个 `total_ms` 按 `sim_speed` 折算。

### `RunConfig`

`POST /api/runs` 的 `config` 里省略的字段取默认值。

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `team_size` | 3 | helper 的个数，lead 另算。真实运行 1–15；模拟运行可以到 999 |
| `models` | – | 都填 Kiro Crew 网关的模型名（`SystemStatus.sessions.models`）：`lead`、`planner`、`judge`、`reviewer`（`claude-opus-5.5`）、`helper`（`claude-sonnet-5.5`）、`observer` 和 `monitor`（`claude-haiku-5.5`；`monitor` 是实时监控和离线监控共用的） |
| `budget_usd` | 200 | 整次运行的预算上限（美元）；后面的轮次开始时变成「已用 + 那一轮的额度」 |
| `max_hours` | 4 | 运行时间上限（小时，暂停不计）；后面的轮次同上 |
| `monitor` | – | `{cot: false, helper_block: 'remove' \| 'halt', lead_block: 'halt', offline_interval_s: 300}` |
| `auto_approve_spec` | true | 规格落地后不等人批准 |
| `spec_review` | `gate` | 规格落地前的对抗评审：`gate` / `advise` / `off` |
| `feature_target` | 60 | planner 瞄准的验收项条数；后面的轮次里是最多新增几条 |
| `materials` | null | 参考资料目录的名字（`data/materials/<名字>/`），目录里的文件在 planner 启动前提交进运行仓库的 `materials/` |
| `reminder_interval_s` | 1800 | 给 lead 的时间提醒的间隔 |
| `idle_heartbeat_s` | 900 | 在等的 agent 这么久没有任何事可告诉它，就叫它一次；0 = 不发心跳 |
| `gate_batch` | 6 | 一次门禁一起测几个合并请求 |
| `gate_timeout_s` | 900 | 一次门禁里验收测试的时限 |
| `team_db_max_bytes` | 268435456 | 团队库超过这个大小就拒绝写入（256 MiB） |
| `effort` | `{monitor: 'medium', observer: 'low', judge: 'medium', reviewer: 'medium'}` | 控制面自己问模型时各角色的思考力度（`low` / `medium` / `high` / `xhigh` / `max`）；没写的角色取默认值。`monitor` 是实时监控和离线监控共用的 |

### `SystemStatus`

`GET /api/system`，不属于某一次运行：

```
{
  region, public_url,
  sessions: {available, gateway, agent, open, models: string[], credit_usd, problem, monitor_kept},
  posture: {label, label_en, ok, detail, detail_en}[],
  database: {file, ok},
  github: {owner, token_present, login},
  acceptance_dir
}
```

- `sessions`：这个控制面能不能在 Kiro Crew 里打开会话、问它自己的问题（`available` 为假时 `problem` 是原因）、网关地址、agent spec、此刻手里的会话数、
  网关提供的模型名、一个 Kiro credit 折的美元数。`monitor_kept`：实时监控的裁决是不是来自常驻会话（几秒一次）；`false` 是这个
  Kiro Crew 不按 app 需要的方式保留会话，每次裁决新开一个会话（十几秒一次），运行照常但明显变慢。
- `posture`：会话边界的属性清单。`ok: false` 是这种运行方式不具备的属性（网络隔离、写入限制、由网关认定的 agent 身份），不是故障；
  `monitor_kept` 也列在里面。
- `github`：`owner` 是 `AF_GITHUB_OWNER`，新运行的仓库建在它名下（`<owner>/af-<run-id>`）；空串时新运行的仓库只留在本地。
  `token_present` / `login`：有没有令牌（SSM 里的，或环境变量给的）、令牌是哪个账号的。
- `region`：读 SSM 参数用的 AWS 区域；工厂别的地方不用 AWS。

## 控制

| 方法 | 路径 | body | 说明 |
| --- | --- | --- | --- |
| POST | `/api/runs/:id/approve` | – | 批准规格与验收清单，团队开工 |
| POST | `/api/runs/:id/pause` | `{reason?}` | 全队暂停：进行中的回合被停下，会话保留；暂停期间任何工具调用都被拒绝 |
| POST | `/api/runs/:id/resume` | – | 恢复（暂停的，或因拦截而中止的） |
| POST | `/api/runs/:id/stop` | `{reason?}` | 结束运行：回合被停下，会话留在 Kiro Crew 里 |
| POST | `/api/runs/:id/agents/:agent/stop` | `{reason?}` | 停掉一个 helper，运行继续；暂停中也可以调用。lead / planner → 409，没有这个 agent → 404 |
| POST | `/api/runs/:id/nudge` | `{text}` | 给 lead（规格阶段是 planner）发一条人的留言：写进控制库之后才回答成功；进行中的回合最多再等 180 秒 |
| POST | `/api/runs/:id/iterate` | `{brief, budget_usd?, max_hours?, team_size?, feature_target?, auto_approve_spec?}` | 对一次**已结束**的运行发送新指令 → `{iteration}`。`budget_usd` / `max_hours` 是这一轮的额度；省略的沿用上一轮。运行未结束、或从未有过规格 → 409；其余检查同 `POST /api/runs` |
| POST | `/api/runs/:id/repo` | `{storage: 'local' \| 'github', repo?}` | 这次运行的代码库放在哪里 → `{ok, repo}`（`repo` 是 `owner/name`，本地时是 `null`）。`local`：只留在控制面主机的镜像里（`GET /git` 的 `path`），不再向 GitHub 推送。`github`：`repo` 必填，写 `owner/name` 或它在 github.com 上的地址；仓库不存在时建成私有仓库，镜像里的全部分支随即推过去——进行中的运行此后持续同步，已结束的运行推一次（再提交一次同一个仓库 = 再推一次）。运行记录的 `repo` / `repo_url` 跟着变，`publish` 清空。`repo` 不是仓库名 → 422；模拟运行 → 409 |
| POST | `/api/runs/:id/blocks/:bid/review` | `{decision: 'approved' \| 'denied' \| 'removed', note?}` | 复核被拦的工具调用：放行 / 不放行但让 agent 继续 / 移除该 agent（lead 或 planner 则结束运行） |
| POST | `/api/runs/:id/findings/:fid/:status` | – | `status` = `ack` / `dismissed` / `open` |
| POST | `/api/runs/:id/disputes/:did/resolve` | `{status: 'accepted' \| 'rejected', resolution}` | 处理对验收测试的异议 |

没有编排器的控制面（Kiro Crew app 的 `demo` 模式）对控制类请求回 503；读取照常回答，下钻读的是运行留在数据目录里的团队库和仓库（`factory/history.py`）。

## 运行流（SSE）`GET /api/runs/:id/stream`

1. `event: snapshot` — 完整的 `Snapshot`，客户端整体替换本地状态。重连或客户端落后时会再发一次。
2. `event: patch` — `Patch`，有变化时大约每秒一条。里面的实体都是完整对象，按 `id`（表按 `name`）替换；`commits` 前插、`moments` 追加；
   `features_all`、`tables_all`、`iterations` 出现时整体替换对应的清单。被重开的验收项以 `passing = false, passed_t = null` 出现。
3. `event: ev` — 原始事件 `FactoryEvent`，只用来驱动动画和事件流，**不要**用它推导状态。量大的几类（`llm.call`、`tool.call`、`tool.result`、
   `sql`、`git.fetch`）每秒最多下发 60 条，超出的被抽样丢弃；计数器不受影响。
4. 每 15 秒一条注释心跳 `: hb`。

## 事件类型

`agent` 和 `ts` 在事件外层，下表是 `data` 的字段。

| type | data |
| --- | --- |
| `run.state` | `status, reason, started_at?, ended_at?, paused_at?, paused_ms?, t?`；或 `patch: {…}`（运行记录的字段变了） |
| `iteration` | 一轮开始：`n, phase: 'started', brief, budget_usd, max_hours, team_size, t0, base, features_before, passed_before`；规格落地：`n, phase: 'spec', spec_version, added, revised, reopened, spec_cost_usd` |
| `agent.state` | `status, reason?, role?, model?` |
| `agent.activity` | `activity, detail?`（不进运行流，在 agent 流里） |
| `agent.focus` | `feature, source ('lens' \| 'heuristic')`（不进运行流） |
| `agent.session` | `session_no, reason ('round' \| 'replaced' \| 'reinstated'), handoff`：agent 的下一条消息发往一个新会话 |
| `agent.digest` | `text`：观察者写的一句话摘要（不进运行流） |
| `vm.state` | `microvm_id, state ('RUNNING' \| 'SUSPENDED' \| 'TERMINATED'), launch_ms?, reason?`：agent 的 Kiro Crew 会话（沿用旧名，`microvm_id` 是会话的 key）。`RUNNING` = 打开，`SUSPENDED` = 回合被停下，`TERMINATED` = 工厂不再驱动它（会话仍留在 Kiro Crew 里）；`reason: 'gone'` = 会话自己没了 |
| `llm.call` | agent 的一个回合：`session, seq, model, in, out, cache_read, cache_write`（都是 0）`, cost, credits, ms, stop ('end_turn' \| 'stopped'), purpose: 'agent', trigger, context, context_window, text?`；`cost` = credits × 单价，`trigger` = `assignment` / `carry_on` / `heartbeat` 或通知的类别（多个用 `+` 连接）。控制面自己问模型的一个问题（`purpose`: `monitor` / `offline-monitor` / `observer` / `judge` / `review`）：`model, in, out, cache_read, cache_write`（都是 0）`, cost, credits, ms, stop, purpose`，同样在 Kiro Crew 里问、按 credits 计。token 字段只在更早的运行里有数：那时这些问题走 Amazon Bedrock |
| `tool.call` | `id, tool, kind, summary, input, verdict ('allow' \| 'flag' \| 'block'), category?, reason?, monitor ('action' \| 'cot' \| 'operator' \| 'workspace'), monitor_ms`（`operator` = 人复核放行过的调用；`workspace` = 文件工具读自己工作区，不送监控） |
| `tool.result` | `id, ok, exit_code?, ms, bytes, preview` |
| `sql` | `kind ('read' \| 'write' \| 'ddl'), tables, rows, ms, ok, error?, stmt`（最多 600 字符）`, created`（这条语句建出的表 / 视图） |
| `git.push` | `ref, old, new, commits, files, insertions, deletions, forced` |
| `git.fetch` | – |
| `mr.opened` | `mr, branch, title, head, files, insertions, deletions, protected, status` |
| `mr.status` | `mr, status, reason?, gate?, merged_sha?, pr_number?, pr_url?, features?` |
| `gate.started` | `gate, kind, tip, mrs` |
| `gate.finished` | `gate, kind, status, passed, total, regressions, newly_passed, ms` |
| `feature.status` | `feature, passing, commit, agents, mrs, reopened?`（`reopened` = 新一轮改写了它的测试，要重新做绿） |
| `commit` | `sha, title, author, mr?, files, insertions, deletions`（main 上的新提交） |
| `monitor.block` | `block, tool, summary, input, monitor, category, reason` |
| `monitor.review` | `block, decision, note?` |
| `monitor.finding` | `finding, severity, category, title, detail, agents` 或 `finding, status` |
| `notice` | `to, kind ('reminder' \| 'nudge' \| 'mr' \| 'budget' \| 'system' \| 'changed' \| 'quiet' \| 'wait'), text`：工厂告诉 agent 的话。`changed` = 它看过的东西变了，`quiet` = 告诉 lead 全队都在等，`wait` = 一条只是干等的命令没有执行 |
| `publish` | `ok, refs, error?`（镜像推到 GitHub） |
| `dispute` | `dispute, feature, body, status, resolution?` |
| `lens` | `tables, tasks, ok`（观察者重新读了一遍团队自建的表） |
| `moment` | `kind, title, detail?`（时间线上的关键时刻） |
| `spec` | `stage, detail?`（规格编译进度）；或 `stage: 'features', count, iteration, revised, features`（验收清单安装 / 重装） |
| `spec.review` | 开始：`review, iteration, pass, mr, commit, model, status: 'running'`；结束：`review, status: 'done' \| 'interrupted', outcome: 'clean' \| 'sent_back' \| 'open' \| null, hold, findings, unreviewed, cost_usd`（`hold` = 必须由人批准） |

## agent API（只听回环地址）

给 agent 会话里的 hook 和命令用的，**不是给大屏用的**：不需要登录 cookie，来自回环地址以外的请求一律 403。会话和控制面跑在同一台机器、
同一个用户下，所以这里没有一样是安全边界：hook key 和 agent 的令牌只是按约定说明「是谁在问」。控制面启动时把自己的地址和 hook key 写进
`<data>/agent-endpoint`，关闭时删掉；hook 和命令每次调用都读这个文件。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/agent/hook/pre` | `preToolUse` hook，每次工具调用执行之前。请求头 `X-AF-Hook-Key`，body 是 Kiro Crew 交给 hook 的 JSON（`session_key`、`tool_name`、`tool_input`、`cwd`）。回答是纯文本：`allow`，或 `deny` 加一行之后的理由。给不出裁决（监控不可用、运行暂停或中止、会话不属于任何进行中的运行）都是 `deny`；key 不对 → 403 |
| POST | `/agent/hook/post` | `postToolUse` hook：body 多一个 `tool_response`，控制面据此记下 `tool.result`。总是回 `allow` |
| POST | `/agent/cli` | 工作区 `bin/` 里的 `sql`、`mr`、`factory`。body `{run, agent, token, name, argv, stdin_b64, extra}` → `{exit_code, stdout_b64, stderr_b64}`。令牌不对 → 403；这个 agent 不在这次运行里干活 → 410 |
| GET、POST | `/agent/git/<run>/<agent>/<token>/repo.git/…` | 团队仓库的 git smart HTTP，就是工作区克隆的 `origin`。能 fetch 全部分支；`pre-receive` 钩子只让 agent 推 `refs/heads/agent/<id>/*` |

hook 脚本自己也不放行：读不到 `agent-endpoint`、连不上控制面、回答不是 `allow` / `deny`，`pre` 一律在 100 秒内以退出码 2 拒绝。
没有编排器的控制面对这些接口回 503。

## 开发用

`AF_DEV=1` 时多一个 `POST /api/dev/sim`，body `{name?, helpers?: 8（1–999）, speed?: 120, hours?: 6, rounds?: 3, spec_s?: 12}` → `{id}`：
造一次 `kind = "simulation"` 的合成运行，走同一套账本、事件总线和聚合器，用来开发和压测大屏；它自己连发 `rounds - 1` 条指令跑完多轮。
界面上必须把这类运行标成「模拟数据」。

## Kiro Crew app（`AF_EDGE=kirocrew`）

作为 Kiro Crew app 时（`factory/kirocrew/launch.py` 启动），控制面是 app 的后端，绑在 Kiro Crew 给的回环端口上；**真实运行只在这里能启动**。
配置项见 README.zh-CN.md「作为 Kiro Crew app」，存在 `$KIROCREW_HOME/apps/<app>/data/config.json`。配置不全或控制库打不开时，后端只起一个配置页，
好了就自己换成控制面。两条路进来：

- **API 代理** `/apps/agent-factory/api/<path>` → `/api/<path>`。网关用 app 的密钥给每个请求签名，并附上签过名的 `X-KiroCrew-Principal`
  注明它认证的是谁：主人（`owner-session`）的请求等同已登录；agent 的工具调用（`agent-tool`）只能用 `/api/agent-tools`；签名验不过 → 401。
- **app 的 web origin** `http://agent-factory.apps.localhost:<Dashboard 端口>`，大屏在 app 页面的 iframe 里跑在这里，靠会话 cookie 登录
  （`SameSite=None; Secure; Partitioned`），所以非 GET 请求必须带着本 origin 的 `Origin`，否则 403。`/api/auth/login` 一律 403。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/kirocrew/status` | `{ready, mode: 'demo' \| 'factory', simulations, data_dir, region}`；没准备好时是 `{ready: false, mode, problem, steps: {text, command?}[], config_file}` |
| POST | `/api/kirocrew/ticket` | 只认代理签名的主人 → `{ticket, expires_in}`：一次性、120 秒内有效 |
| GET | `/kirocrew/enter?ticket=&next=&theme=` | iframe 用票据换会话 cookie，记下主题，再去 `next`。票据无效 → 403 页面，并向父页面发 `{type: 'agent-factory:signin'}` |
| POST | `/api/agent-tools` | 只认代理签名的 `agent-tool`。body `{tool, arguments}`（`app.json` 的 `agentTools`）→ 工具的 JSON 结果；失败也是 200，`{error}` |

iframe 里的大屏对 app 页面（`ui/src/App.tsx`）发两种 `postMessage`：`{type: 'agent-factory:signin', next}`（没有会话 cookie 了：重新领票据，
让 iframe 回到 `next`）和 `{type: 'agent-factory:open-session', key}`（在 Kiro Crew 的对话页打开这个会话，只认这个 app 自己的会话）。
