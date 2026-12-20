# Agent Factory

**English** · [简体中文](README.zh-CN.md)

An AI-driven software development factory built around **multi-agent collaboration**: 1 lead + N helpers, each agent in
a Kiro Crew session of its own, coordinating only through Git and one shared DuckDB database. "Done" is decided by
black-box acceptance tests, three layers of safety defence are in place throughout, and the whole process is visible on
one dashboard.

![Agent Factory running as a Kiro Crew app: the dashboard's Overview page with the factory topology, acceptance progress, rounds and the replay timeline](guide/kirocrew-app-agent-factory.png)

**Usage guide video** (2.5 min, 1080p MP4, 37 MB): [guide/guide.en.mp4](guide/guide.en.mp4) · [subtitles](guide/guide.en.srt)

```
one-line brief ─► planner: spec + acceptance tests ─► adversarial review ─► (human) approval ─┐
      ▲     ┌─────────────────────────────────────────────────────────────────────────────────┘
      │     └─► lead + helpers build ─► merge job + grader ─► main all green ─┐
      └───── send another instruction: the next round continues on top of ◄───┘
             the current main, team database and all history
```

Docs (in Chinese): [Architecture](docs/ARCHITECTURE.md) · [HTTP API](docs/API.md) · [Dashboard](docs/DASHBOARD.md)

## Multi-agent collaboration

| | How |
| --- | --- |
| Roles | The **planner** turns a one-line brief into a spec and black-box acceptance tests; the **lead** designs the division of work, lays the foundations and leads the team; **helpers** claim tasks and build in parallel |
| One session each | Every agent has a Kiro Crew session (`agents/worker.json`) and a clone of the repository of its own; no context is shared between agents |
| Coordination | Only through Git and the shared team database (DuckDB): the lead designs the tables for tasks, assignments, announcements and messages itself, and the agents have no other channel between them. All state is kept outside the sessions, so a new session can take over from the repository and the team database |
| Merging | An agent can only push its own `agent/<id>/*` branches and open merge requests; only the merge job can move main |
| Acceptance | Every time, the grader runs the factory's own saved copy of the acceptance tests in a fresh checkout, and a change is merged only if nothing regresses. The team cannot change what it is graded on: a merge request that changes `acceptance/` has to pass spec review, and a team that disagrees can raise a dispute for a human to rule on |
| Wake-ups | An agent with nothing to do does not poll: its next turn starts only when a table, branch, merge request or acceptance feature it has looked at changes, or when someone leaves it a message; a 15-minute heartbeat is the fallback |
| Safety | Three layers of defence: the session boundary (every tool call goes through a hook first), the real-time monitor (a verdict on every call; no verdict, no execution) and the offline monitor (a cross-agent re-check every 5 minutes) |
| The human | Approves the spec, messages the lead (delivered within three minutes at the latest), pauses / resumes / stops the run, stops a single helper, reviews blocked calls, rules on disputes, and sends a new instruction after the run has ended |

## Runtime boundary

Agents have **no sandbox**: sessions run on this machine, the one Kiro Crew is installed on, as your user and with
network access. The workspace is only a convention; what stops an agent is the monitor, not isolation.

- Every tool call first goes through the `preToolUse` hook (`factory/kirocrew/hook.sh`) to the real-time monitor and
  runs only if it is allowed; when the control plane is down or the monitor does not answer, every call is refused.
- A helper whose call is refused is removed from the team on the spot; when the lead or the planner is refused, the
  whole team stops and waits for a human to review the call on the **Safety** page.
- Acceptance is not in the team's hands: every time, the grader makes a separate checkout from the spec snapshot the
  factory keeps, and builds, starts and tests the product there.
- The properties it does not have (network isolation, write confinement, an agent identity attested by the gateway)
  are listed as they are on the dashboard's **Sessions** page.

**Start real runs only on a machine where you are willing to let a team of agents work as you.**

## As a Kiro Crew app

The whole repository is a Kiro Crew app (`app.json`): the control plane is the app's backend, the dashboard is the
app's page, and the team's agents are sessions in this Kiro Crew. There is also the **Agent Factory Operator**
(`agents/operator.json`), which operates the factory for you from chat. Real runs can only be started here.

```bash
scripts/kirocrew-app.sh install                                           # build and install; use update after code changes (needs Kiro Crew running)
kirocrew app config agent-factory set mode factory                        # settings: see the table below
kirocrew app disable agent-factory && kirocrew app enable agent-factory   # restart the control plane after a config or code change
```

Once installed, go to Dashboard → Apps → Library → Agent Factory → **Enable**, trust the app and approve the
permissions it asks for. The Operator's 14 tools have to be approved separately on the app's detail page
(`/apps/detail/agent-factory`); after an update, tools that changed have to be approved again.

| Setting | Meaning |
| --- | --- |
| `mode` | `demo` (default): the dashboard, the history of existing runs (read-only) and simulated runs; nothing is spent. `factory`: real runs — the agents and everything the control plane asks a model itself (both monitors, the observer, the spec judge, the spec review) run in Kiro Crew and spend Kiro credits |
| `aws_profile` | The AWS profile the GitHub token is read with, from SSM. Nothing else of the factory uses AWS: without publishing to GitHub it is not needed |
| `region` | The region that SSM parameter is in (default `us-west-2`) |
| `env_file` | A shell file that exports `AF_*` settings; by default `set-env-factory.sh` in the app directory |
| `credit_usd` | How many US dollars one Kiro credit counts as in a run's budget (default 0.04) |

**Models**: agents use the models on the Kiro Crew gateway, metered in Kiro credits — by default lead / planner =
`claude-opus-5.5` and helper = `claude-sonnet-5.5`, changeable when a run is created. What the control plane asks a
model itself is asked in Kiro Crew too, of agents that have no tools, and metered in credits as well:

- The observer and the offline monitor (`claude-haiku-5.5`), the spec review and the judge (`claude-opus-5.5`): each
  question is one turn of `agent-factory-reader`, on a session that is gone when it has answered.
- The real-time monitor (`claude-haiku-5.5`): every tool call waits for its verdict, so each agent at work has a
  session of `agent-factory-monitor` that is kept — opened before the agent's turn begins, ended when the agent
  waits — and a verdict takes a few seconds instead of the ten and more a session takes to start.

A kept session is opened the way Kiro Crew 0.17 does it internally (the App Kit has no seam yet for a kept session
that names its model, reports what it cost and can be ended). On a Kiro Crew that does it differently the real-time
monitor falls back to a session per verdict: nothing else changes, but each takes ten seconds and more and a run is
noticeably slower; the boundary list on the dashboard's **Safety** page says which of the two it is.

**Installing on another machine**: `scripts/kirocrew-app.sh pack` writes `dist/agent-factory-<version>.tar.gz`; the
recipient unpacks it and runs `kirocrew app install ./agent-factory-<version>` (`git`, `bash` and `curl` are needed;
this checkout and Node are not). `pack demo` also packs the runs that have ended here, for the recipient to replay
read-only in demo mode — the package holds those runs' complete conversations and repositories, so think about whether
the recipient may see them before you hand it over.

Limits:

- A team has at most 15 helpers. Kiro Crew runs only a few unattended turns at a time (4 by default,
  `dashboard.max_background_turns`, 16 at most) and the rest wait in line: more agents do not make it faster.
- The dashboard can be embedded only when Kiro Crew is opened at `http://localhost` on this machine.
- The control plane and the agents all run on this machine: when the machine sleeps the run stops with it, and it
  carries on when the machine wakes.
- An agent's turn reports credits only, not token counts; its cost is converted from credits.

## Standalone control plane

```bash
./start-factory.sh [--no-build] [--restart]    # the dashboard, history and simulated runs
./start-factory.sh status
./stop-factory.sh
```

It is not the backend of any Kiro Crew and cannot open sessions: creating a real run returns 503 with the reason.

## How to use it

1. **Create a run.** In Kiro Crew, on the **Runs** page of **Agent Factory**, fill in a name (in English; the
   repository name is derived from it) and a one-line brief, and adjust as needed the team size (1–15 helpers), the
   model for each role, the budget and the time limit; or ask the Operator to start one for you from chat. The team
   works in whatever language the brief is written in. To supply reference material (documents, data, designs), put
   the files, together with a `README.md` that explains them, into `materials/<name>/` in the data directory and pass
   `config.materials = "<name>"` when you create the run (through the API or the Operator; the dashboard's form does
   not have this field yet).
2. **Spec.** The planner writes `SPEC.md`, `features.json`, `acceptance/`, `factory.yaml` and a scaffold. The factory
   validates them first (the structure is correct, and the whole test suite fails on the scaffold), then has a model
   that cannot see the planner's conversation carry out an **adversarial review**, looking for tests that would fail a
   correct implementation, tests that a stub implementing nothing would pass, and things the brief asks for that no
   test covers — every finding comes with a counterexample, and blocker and major findings go back to the planner to
   be fixed, once. The spec then waits for approval (with auto-approve on and no blocker left open by the review, the
   team starts right away). Review mode: `spec_review` = `gate` (default) / `advise` (record only) / `off`.
3. **Development.** The team organises itself until every acceptance feature passes on main, or the budget or time
   limit runs out, or a human stops it. The dashboard's ten pages — Overview, Swarm, Coord, Code, Sessions, Safety,
   Econ, Spec, Rounds, Runs — each show one side of it; the timeline at the bottom can be dragged back to any moment
   for a replay, clicking any agent shows its conversation (every tool call with the monitor's verdict), and you can
   also open its session directly in Kiro Crew.

## Multi-round iteration

After a run has ended (all green, stopped, or out of time or budget — they all count), click **Send a new
instruction**, write down what this round should add, change or fix, give it a budget and a time limit, and the same
run enters its next round:

1. The planner revises the spec on top of the current `main`: existing acceptance features stay untouched and new ones
   are appended after them; where the instruction changes an old behaviour, the planner rewrites that feature's own
   tests. It is not allowed to touch product code.
2. The factory validates the revision: every new feature must fail on the current product; old features whose tests
   were not rewritten must not turn red because of it; old features that were rewritten and no longer pass are
   reopened. The revision then goes through the adversarial review in the same way.
3. After approval the team starts work in new sessions and new clones; the repository, the team database, the merge
   requests, the conversation records and the counters all carry on.

The run clock only ticks while the team is at work; the budget and time caps are "used so far + this round's
allowance".

## Publishing to GitHub

With `AF_GITHUB_OWNER` set (an account or an organisation), every run gets a private repository
`<owner>/af-<run-id>`, where merge requests appear as PRs; without it the repository stays local. Where the code is
kept can be changed run by run: under **Storage** at the top of the dashboard's **Code** page, choose **Local** (kept
only in the control plane's mirror `data/repos/<run-id>.git`, not published) or **GitHub repository** (enter
`owner/name`; it is created as a private repository if it does not exist, and all branches are pushed there as soon
as you save; a run that has already ended can be pushed after the fact in the same way). The token is kept only in
SSM and read by the control plane; it is not in the agents' workspaces:

```bash
aws ssm put-parameter --region us-west-2 --name /agent-factory/github/token --type SecureString --overwrite --value 'ghp_…'
```

Without AWS, put it in the `env_file` instead: `export AF_SECRET_AGENT_FACTORY_GITHUB_TOKEN='ghp_…'`.

It needs a classic PAT with the `repo` scope, or a fine-grained PAT (All repositories; read and write on
Administration / Contents / Pull requests / Commit statuses). Within 5 minutes of the token being written, runs in
progress create their repositories and start pushing automatically; for runs that have ended, use
`python -m factory publish <run-id>`. Without a token everything carries on as usual on the control plane's mirror
(`data/repos/`); it is just not published.

Known gaps: the "merged" comment on PRs is incomplete and commit statuses are not implemented; the session-based
version has not yet been published against the real GitHub.

## Operations

```bash
# These two open the control database directly, so stop the control plane first (app: disable it; standalone: ./stop-factory.sh)
# App data: prefix with AF_DATA_DIR=~/.kiro/crew/apps/agent-factory/data; standalone control plane: source set-env-factory.sh first
python -m factory publish <run-id>                  # push a run's repository to GitHub
python -m factory db import <postgres-url>          # one-off: import the history that 0.2.0 and earlier kept in Postgres

python -m factory snapshot <dir>                    # copy the ended runs into a data directory (it reads a copy: no need to stop the control plane)
scripts/push-github.sh                              # push the factory's own source to GitHub (<owner>/kirocrew-app-agent-factory; created as a private repository if missing)
scripts/infra.sh deploy | env | status | destroy    # the CloudFormation stack of 0.2.0 (infra/stack.yaml)
```

- **Data** all lives in the data directory (app: `~/.kiro/crew/apps/agent-factory/data/`; standalone: `data/`): the
  control database `factory.duckdb`, each run's team database `teamdb/<run-id>.duckdb`, the Git mirror
  `repos/<run-id>.git`, and the agents' workspaces `work/<run-id>/<agent>/` (deleted as soon as a round ends). A
  DuckDB file can be opened by only one process at a time.
- **Logs**: the standalone control plane's are in `logs/factory.log`, the app's in `logs/backend.log` in the data
  directory.
- **Control plane restarts** (disabling and re-enabling the app, a Kiro Crew restart, the machine sleeping): runs in
  progress wait where they are, and in the meantime every tool call an agent makes is refused by the hook; once the
  control plane is back it reconnects to the original sessions and carries on, and where a session is gone it opens a
  new one, which takes over from the repository and the team database.

## Development and testing

```bash
uv venv --python 3.12 .venv && uv pip install -r requirements.txt 'pytest-asyncio>=0.23' 'ruff>=0.5'
.venv/bin/python -m pytest tests/                       # about 3 minutes; touches no real Kiro Crew, AWS or GitHub

# See the dashboard without spending anything: simulated runs (marked "SIMULATED DATA" in the UI), with up to 999 helpers
AF_DEV=1 AF_ROLE=viewer AF_SECRET_AGENT_FACTORY_ADMIN_PASSWORD=dev AF_DATA_DIR=/tmp/af-dev-data \
  .venv/bin/python -m uvicorn factory.main:app --port 8101
cd web && npm run dev                                   # http://127.0.0.1:5180, sign-in password dev; start a simulation on the Runs page
```

Run-level tests run against a stand-in Kiro Crew gateway (`tests/fakecrew.py`): the hook, git, `sql`, `mr`, the merge
job and the grader are all real; the models are scripted.

## Directory layout

```
factory/        the control plane: orchestration (orchestrator, runtime), merge job (mergejob), grader (grader),
                spec review (specreview), monitors (monitor/), session drivers (gateway/, kirocrew/),
                interfaces for the agents (agentapi, agentcli, workspace)
web/            the dashboard (React + Vite + TypeScript)
ui/             the app's page in Kiro Crew (embeds the dashboard)
agents/         worker.json: the team's agents; operator.json: the Agent Factory Operator
skills/         the Operator's skill
app.json        the Kiro Crew app manifest
scripts/        install, pack and deploy scripts        infra/    the CloudFormation template of 0.2.0
docs/           ARCHITECTURE.md · API.md · DASHBOARD.md
tests/          end-to-end tests: a stand-in Kiro Crew gateway + scripted models
```

## Measured results

| Brief | Team | Acceptance | Team-phase time | Model cost |
| --- | --- | --- | --- | --- |
| Key-value HTTP service | 1 lead + 2 helpers | 6 features | 96 s | $0.65 |
| Team kanban collaboration app (REST + WebSocket + React) | 1 lead + 8 helpers | 60 features / 452 test cases | 20 min 34 s | $25.53 |
| Browser tower-defence game (Canvas; all art and sound effects generated by code) | 1 lead + 8 helpers | 45 features / 251 | 58 min 11 s | about $30.1 |
| Single-file HTML research report | 1 lead + 8 helpers | 60 features / 231 | 8 h 1 min (4 h 58 min of it waiting for human review) | $169.28 |
| Agentic CRM SaaS (two rounds) | 1 lead + 30 helpers | 144 features / 301 | 33 min + 79 min | $128.79 |
| A 108-page English report translated into a Chinese e-book (EPUB / PDF / web) | 1 lead + 20 helpers | 70 features / 539 | 80 min 35 s | $213.26 |
| Business-performance analysis and anomaly-attribution agent (three rounds) | 1 lead + 30 / 20 / 2 helpers | 170 features / 920 | 195 min | $524.71 |

The first row is the current session-based version (Kiro Crew 0.15); the others ran on 0.2.0 (a network-isolated
sandbox per agent, every model through Bedrock), and the main of each was rebuilt outside the factory and passed the
full acceptance suite. A few lessons:

- **All-green acceptance does not mean it was done well.** The UI, the translation, the facts, the behaviour once real
  models are plugged in: acceptance tests cannot measure these, and every time it was a human, outside the factory,
  who spotted the problems. One way to leave a window for human review: add a "release sign-off" acceptance feature
  to the spec (only the operator holds the sign-off code), and pause the run when it gets there.
- **Pause before you walk away.** Idling while waiting for human review once made up nearly half of a run's cost;
  before wake-ups became event-driven, the team spent 43% of its credits on timed "one more look" turns.
- **The adversarial spec review is worth the money.** For a spec with a few dozen acceptance features, one pass takes
  3–8 minutes and about $3–5; of 20 findings spot-checked, 19 held up. It does not replace fact-checking or looking
  at the screens.

## Cost

- Every run has a hard budget (in US dollars; the credits of turns in Kiro Crew are converted at `credit_usd`) and a
  time limit; it stops the moment either is reached, and the dashboard's **Econ** page shows them live.
- The real-time monitor asks Haiku 5.5 once per tool call: measured in a real run at about 0.005 credits ($0.0002 at
  $0.04 a credit) and a median of 3.9 seconds — 1.5 when the agent's previous call was less than five seconds
  earlier, about 4 otherwise, because a session's connection to the model is closed after five idle seconds and has
  to be set up again. Each time an agent is called out of its wait, one more question opens the monitor's session.
  The adversarial spec review takes at most two passes a round and is metered in Kiro credits; on
  Bedrock (Fable 5.2) it used to cost $0.1–0.35 a pass for a small spec and about $2.6–5.3 a pass for a few dozen
  acceptance features.
- The stack that 0.2.0 left on AWS (CloudFront, EC2, and the RDS and MicroVM network resources that are no longer
  used) keeps being billed as usual until it is deleted.

## License

Apache License 2.0. See [LICENSE](LICENSE).
