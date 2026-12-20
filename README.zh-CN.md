# Agent Factory

[English](README.md) · **简体中文**

AI 驱动的软件开发工厂，核心是**多 agent 协同**：1 个 lead + N 个 helper，每个 agent 一个 Kiro Crew 会话，只靠 Git 和一个共享
DuckDB 数据库协调；「完成」由黑盒验收测试判定，三层安全防线全程在场，全过程在一块大屏上可见。

![Agent Factory 作为 Kiro Crew app 运行时的大屏「总览」页：工厂拓扑、验收进度、各轮迭代和回放时间轴](guide/kirocrew-app-agent-factory.png)

**使用指南视频**（2.5 分钟，1080p MP4，37 MB）：[guide/guide.zh.mp4](guide/guide.zh.mp4) · [字幕](guide/guide.zh.srt)

```
一句话需求 ─► planner 写规格 + 验收测试 ─► 对抗评审 ─►（人）批准 ─► lead + helpers 开工 ─► 合并作业 + 评分器 ─► main 全绿
     ▲                                                                                                │
     └─────────────── 再发一条指令：下一轮，在现有 main、团队数据库和全部历史之上继续 ◄───────────────────┘
```

文档：[架构](docs/ARCHITECTURE.md) · [HTTP API](docs/API.md) · [大屏](docs/DASHBOARD.md)

## 多 agent 协同

| | 做法 |
| --- | --- |
| 角色 | **planner** 把一句话需求写成规格和黑盒验收测试；**lead** 设计分工、搭地基、带队；**helper** 认领任务并行开发 |
| 一人一会话 | 每个 agent 一个 Kiro Crew 会话（`agents/worker.json`）和一份自己的仓库 clone，互不共享上下文 |
| 协调 | 只靠 Git 和共享团队库（DuckDB）：任务、分工、公告、留言的表由 lead 自己设计，agent 之间没有别的通道。状态全部外置，换了会话也能从仓库和团队库接手 |
| 合并 | agent 只能推自己的 `agent/<id>/*` 分支、提合并请求；只有合并作业能移动 main |
| 验收 | 评分器每次在一份新检出里跑工厂保存的验收测试，不退步才合入。团队改不了评分标准：改 `acceptance/` 的合并请求要过规格评审，不服可以提异议、由人裁决 |
| 唤醒 | 没事做的 agent 不轮询：它看过的表、分支、合并请求、验收项变了，或有人留言时，才开始下一个回合；15 分钟心跳兜底 |
| 安全 | 三层防线：会话边界（每个工具调用先过 hook）、实时监控（逐次裁决，拿不到裁决就不执行）、离线监控（每 5 分钟跨 agent 复查） |
| 人 | 批准规格、给 lead 留言（最迟三分钟送达）、暂停 / 继续 / 结束、停掉某个 helper、复核被拦截的调用、裁决异议、运行结束后发送新指令 |

## 运行边界

agent **没有沙箱**：会话跑在装着 Kiro Crew 的这台机器上，以你的用户身份、有网络。工作区只是约定，拦住它的是监控，不是隔离。

- 每个工具调用先经 `preToolUse` hook（`factory/kirocrew/hook.sh`）交给实时监控，放行才执行；控制面不在、监控不答时一律拒绝。
- helper 被拒，当场移出团队；lead 或 planner 被拒，全队停下，等人在「安全」页复核。
- 验收不在团队手里：评分器每次从工厂保存的规格快照另起一份检出来构建、启动、跑测试。
- 不具备的属性（网络隔离、写入限制、由网关认定的 agent 身份）在大屏「会话」页照实列着。

**只在你愿意让一组 agent 以你的身份干活的机器上开真实运行。**

## 作为 Kiro Crew app

整个仓库是一个 Kiro Crew app（`app.json`）：控制面是 app 的后端，大屏是 app 的页面，团队的 agent 是这个 Kiro Crew 里的会话；
另有 **Agent Factory Operator**（`agents/operator.json`）在对话里替你用工厂。真实运行只在这里能开。

```bash
scripts/kirocrew-app.sh install                                           # 构建并安装；改了代码之后用 update（需要 Kiro Crew 在跑）
kirocrew app config agent-factory set mode factory                        # 配置项见下表
kirocrew app disable agent-factory && kirocrew app enable agent-factory   # 改了配置或代码之后重启控制面
```

装好后到 Dashboard → Apps → Library → Agent Factory → **Enable**，信任它并批准它要的权限。Operator 的 14 个工具要在 app 详情页
（`/apps/detail/agent-factory`）另行批准；更新之后有变化的工具要重新批准。

| 配置项 | 含义 |
| --- | --- |
| `mode` | `demo`（默认）：大屏、已有运行的历史（只读）和模拟运行，不花钱。`factory`：真实运行——agent 和控制面自己问模型的事（两个监控、观察者、规格裁判、规格评审）都跑在 Kiro Crew 里，花 Kiro credits |
| `aws_profile` | 读 SSM 里的 GitHub 令牌用的 AWS profile。工厂别的地方不用 AWS：不往 GitHub 发布就不需要它 |
| `region` | 那个 SSM 参数所在的区域（默认 `us-west-2`） |
| `env_file` | 导出 `AF_*` 设置的 shell 文件，默认是 app 目录里的 `set-env-factory.sh` |
| `credit_usd` | 一个 Kiro credit 在运行预算里算多少美元（默认 0.04） |

**模型**：agent 用 Kiro Crew 网关上的模型，按 Kiro credits 计——默认 lead / planner = `claude-opus-5.5`，helper = `claude-sonnet-5.5`，新建运行时可换。
控制面自己问模型的事也在 Kiro Crew 里问，问的是没有工具的 agent，同样按 credits 计：

- 观察者和离线监控（`claude-haiku-5.5`）、规格评审与裁判（`claude-opus-5.5`）：每个问题是 `agent-factory-reader` 的一个回合，会话用完即毁。
- 实时监控（`claude-haiku-5.5`）：每个工具调用都等它的裁决，所以每个在干活的 agent 有一个常驻的 `agent-factory-monitor` 会话——
  agent 的回合开始前打开，agent 等待时结束——裁决几秒就到，不用每次等一个会话启动（十几秒）。

常驻会话是按 Kiro Crew 0.17 内部的做法开的（App Kit 还没有能指定模型、报出费用、能结束的常驻会话接口）。换了做法的 Kiro Crew 上，
实时监控退回每次裁决新开一个会话：其余照旧，只是每次十几秒，运行明显变慢；大屏「安全」页的边界清单会写明是哪一种。

**给别的机器安装**：`scripts/kirocrew-app.sh pack` 打出 `dist/agent-factory-<版本>.tar.gz`，对方解包后 `kirocrew app install ./agent-factory-<版本>`
（要有 `git`、`bash`、`curl`，不需要这份检出和 Node）。`pack demo` 连同这里已结束的运行一起打包，对方在 demo 模式下只读回放——
包里有这些运行的全部对话和仓库，给出去之前想好对方能不能看。

限制：

- 一队最多 15 个 helper。Kiro Crew 同时只跑几个无人值守的回合（默认 4 个，`dashboard.max_background_turns`，上限 16），其余排队：人多了并不更快。
- 只有在这台机器上用 `http://localhost` 打开 Kiro Crew 时大屏才能内嵌。
- 控制面和 agent 都跑在这台机器上：机器睡眠时运行跟着停，醒来接着干。
- agent 的回合只有 credits、没有 token 数，成本是 credits 折算的。

## 独立的控制面

```bash
./start-factory.sh [--no-build] [--restart]    # 大屏、历史和模拟运行
./start-factory.sh status
./stop-factory.sh
```

它不是哪个 Kiro Crew 的后端，开不了会话：新建真实运行时回 503 并说明原因。

## 怎么用

1. **新建运行**。在 Kiro Crew 的 **Agent Factory** 页「运行列表」里填名称（英文，用来生成仓库名）和一句话需求，按需改团队规模
   （1–15 个 helper）、各角色的模型、预算、时长上限；也可以在对话里让 Operator 替你开。需求用什么语言写，团队就用什么语言工作。
   要带参考资料（文档、数据、设计稿）时，把文件连同一份说明用的 `README.md` 放进数据目录的 `materials/<名字>/`，创建时带上
   `config.materials = "<名字>"`（API 或 Operator；大屏的表单里还没有这一项）。
2. **规格**。planner 写出 `SPEC.md`、`features.json`、`acceptance/`、`factory.yaml` 和空壳。工厂先校验（结构正确、全套测试在空壳上
   全部失败），再让一个看不到 planner 对话的模型做**对抗评审**：正确的实现会被判错、没做功能的桩也能通过、需求里要的东西没有测试管——
   每条发现都带反例，阻断和重要的问题退回 planner 改一次。之后等待批准（开了自动批准、评审又没留下阻断问题时直接开工）。
   评审模式 `spec_review` = `gate`（默认）/ `advise`（只记录）/ `off`。
3. **开发**。团队自己组织，直到全部验收项在 main 上通过，或者预算、时长用完，或者人叫停。大屏十页——总览、蜂群、协作、代码、会话、
   安全、经济、规格、迭代、运行列表——各看一面；底部时间轴可以拖回任意时刻回放，点任何 agent 看它的对话（每个工具调用带监控裁决），
   也可以直接在 Kiro Crew 里打开它的会话。

## 多轮迭代

运行结束后（全绿、被叫停、时间或预算用完都算）点**发送新指令**，写下这一轮要加什么、改什么、修什么，给它一份预算和时长，同一个运行进入下一轮：

1. planner 在现有 `main` 之上修订规格：旧验收项不动，新的追加在后；指令要改掉的旧行为，就改写那条验收项自己的测试。它不许碰产品代码。
2. 工厂校验修订：新增的验收项在现有产品上必须全部失败；测试没被改写的旧项不许因此变红；被改写、现在过不了的旧项被重开。然后同样过对抗评审。
3. 批准后团队在新会话、新 clone 里开工；仓库、团队库、合并请求、对话记录和计数器全部接着用。

运行时钟只在团队开工期间走；预算和时长上限是「已用 + 本轮额度」。

## GitHub 发布

配了 `AF_GITHUB_OWNER`（账号或组织）时，每次运行一个私有仓库 `<owner>/af-<run-id>`，合并请求在上面是 PR；没配时仓库只留在本地。
代码库放在哪里可以逐次运行改：
大屏「代码」页顶部的**存放设置**里选「本地」（只留在控制面的镜像 `data/repos/<run-id>.git` 里，不对外发布）或「GitHub 仓库」
（填 `owner/name`，不存在时建成私有仓库，保存后立即把全部分支推过去；已结束的运行也可以这样补推）。令牌只放在 SSM，由控制面读，
agent 的工作区里没有它：

```bash
aws ssm put-parameter --region us-west-2 --name /agent-factory/github/token --type SecureString --overwrite --value 'ghp_…'
```

不用 AWS 的话，把它写进 `env_file`：`export AF_SECRET_AGENT_FACTORY_GITHUB_TOKEN='ghp_…'`。

需要 classic PAT 的 `repo` 权限，或 fine-grained PAT（All repositories；Administration / Contents / Pull requests / Commit statuses 读写）。
写入后 5 分钟内，进行中的运行自动建仓库并开始推送；已结束的运行用 `python -m factory publish <run-id>`。没有令牌时一切照常在控制面的
镜像（`data/repos/`）上进行，只是不对外发布。

已知缺口：PR 上的「已合入」评论写不全，commit status 没有实现；会话版还没有对着真实的 GitHub 发布过。

## 运维

```bash
# 这两条直接打开控制库：先停掉控制面（app：停用；独立：./stop-factory.sh）
# app 的数据：前面加 AF_DATA_DIR=~/.kiro/crew/apps/agent-factory/data；独立的控制面：先 source set-env-factory.sh
python -m factory publish <run-id>                  # 把一次运行的仓库推到 GitHub
python -m factory db import <postgres-url>          # 一次性：导入 0.2.0 及更早版本放在 Postgres 里的历史

python -m factory snapshot <dir>                    # 把已结束的运行拷成一个数据目录（读的是拷贝，控制面不用停）
scripts/push-github.sh                              # 把工厂自己的源码推到 GitHub（<owner>/kirocrew-app-agent-factory；不存在时建成私有仓库）
scripts/infra.sh deploy | env | status | destroy    # 0.2.0 的 CloudFormation 栈（infra/stack.yaml）
```

- **数据**都在数据目录里（app：`~/.kiro/crew/apps/agent-factory/data/`；独立：`data/`）：控制库 `factory.duckdb`、每次运行的团队库
  `teamdb/<run-id>.duckdb`、Git 镜像 `repos/<run-id>.git`、agent 的工作区 `work/<run-id>/<agent>/`（一轮结束即删）。
  一个 DuckDB 文件同一时刻只能被一个进程打开。
- **日志**：独立控制面在 `logs/factory.log`，app 在数据目录的 `logs/backend.log`。
- **控制面重启**（停用再启用 app、Kiro Crew 重启、机器睡眠）：进行中的运行原地等着，其间 agent 的工具调用全部被 hook 拒绝；
  控制面回来后接上原来的会话继续，会话没了就开一个新的，从仓库和团队库接手。

## 开发与测试

```bash
uv venv --python 3.12 .venv && uv pip install -r requirements.txt 'pytest-asyncio>=0.23' 'ruff>=0.5'
.venv/bin/python -m pytest tests/                       # 约 3 分钟；不碰真实的 Kiro Crew、AWS 和 GitHub

# 不花钱看大屏：模拟运行（界面上标明「模拟数据」），可模拟到 999 个 helper
AF_DEV=1 AF_ROLE=viewer AF_SECRET_AGENT_FACTORY_ADMIN_PASSWORD=dev AF_DATA_DIR=/tmp/af-dev-data \
  .venv/bin/python -m uvicorn factory.main:app --port 8101
cd web && npm run dev                                   # http://127.0.0.1:5180，登录密码 dev，「运行列表」里启动模拟
```

运行级的测试跑在一个替身 Kiro Crew 网关上（`tests/fakecrew.py`）：hook、git、`sql`、`mr`、合并作业和评分器都是真的，模型是脚本化的。

## 目录

```
factory/        控制面：编排（orchestrator、runtime）、合并作业（mergejob）、评分器（grader）、规格评审（specreview）、
                监控（monitor/）、会话驱动（gateway/、kirocrew/）、给 agent 的接口（agentapi、agentcli、workspace）
web/            大屏（React + Vite + TypeScript）
ui/             Kiro Crew 里的 app 页面（嵌入大屏）
agents/         worker.json：团队的 agent；operator.json：Agent Factory Operator
skills/         Operator 的 skill
app.json        Kiro Crew app 清单
scripts/        安装、打包、部署脚本        infra/    0.2.0 的 CloudFormation 模板
docs/           ARCHITECTURE.md · API.md · DASHBOARD.md
tests/          全流程测试：替身 Kiro Crew 网关 + 脚本化模型
```

## 实测

| 需求 | 团队 | 验收 | 团队阶段用时 | 模型成本 |
| --- | --- | --- | --- | --- |
| 键值 HTTP 服务 | 1 lead + 2 helper | 6 条 | 96 秒 | $0.65 |
| 团队看板协作应用（REST + WebSocket + React） | 1 lead + 8 helper | 60 条 / 452 个测试用例 | 20 分 34 秒 | $25.53 |
| 网页塔防游戏（Canvas，美术和音效全部由代码生成） | 1 lead + 8 helper | 45 条 / 251 | 58 分 11 秒 | 约 $30.1 |
| 单文件 HTML 研究报告 | 1 lead + 8 helper | 60 条 / 231 | 8 小时 1 分（其中等人复核 4 小时 58 分） | $169.28 |
| Agentic CRM SaaS（两轮） | 1 lead + 30 helper | 144 条 / 301 | 33 分 + 79 分 | $128.79 |
| 108 页英文报告译成中文电子书（EPUB / PDF / 网页） | 1 lead + 20 helper | 70 条 / 539 | 80 分 35 秒 | $213.26 |
| 企业经营分析与异常归因 Agent（三轮） | 1 lead + 30 / 20 / 2 helper | 170 条 / 920 | 195 分钟 | $524.71 |

第一行是当前的会话版（Kiro Crew 0.15）；其余是 0.2.0 上跑的（每个 agent 一台断网沙箱，模型全部走 Bedrock），它们的 main 都在工厂之外
重新构建、跑过全套验收。几条教训：

- **验收全绿不等于做得好。** 界面、译文、事实、接上真实模型后的行为，验收测试测不到，每次都是人在工厂之外看出来的。给人工评审留窗口的
  做法：在规格里加一条「发布放行」验收项（放行码只在操作员手里），到时暂停运行。
- **人要离开时先暂停。** 等人复核的空转曾占一次运行成本的近一半；改成按事件唤醒之前，团队 43% 的 credits 花在定时的「再看一眼」上。
- **规格对抗评审值这个钱。** 几十条验收项的规格一遍 3–8 分钟、约 $3–5；抽查 20 条发现，19 条成立。它替代不了事实核对和看画面。

## 成本

- 每次运行有硬预算（美元；Kiro Crew 里的回合按 `credit_usd` 折算 credits）和时长上限，到线即停，大屏「经济」页实时显示。
- 实时监控每个工具调用问一次 Haiku 5.5：真实运行里实测约 0.005 credits（按 $0.04 折算约 $0.0002），中位 3.9 秒——agent 的上一次调用
  在 5 秒之内的约 1.5 秒，隔得更久的约 4 秒：会话到模型的连接空闲 5 秒就断，要重新建立。agent 每次从等待里被叫起来，
  另有一次打开监控会话的提问。规格对抗评审一轮最多两遍，按 Kiro credits 计；此前在 Bedrock 上（Fable 5.2）小规格一遍 $0.1–0.35，
  几十条验收项一遍约 $2.6–5.3。
- 0.2.0 留在 AWS 上的栈（CloudFront、EC2，以及不再使用的 RDS 和 MicroVM 网络资源）删除之前照常计费。

## 许可证

Apache License 2.0，见 [LICENSE](LICENSE)。
