---
name: agent-factory
description: How to operate the Agent Factory app from Kiro Crew — the run lifecycle, what each agent_factory_* tool does, costs, and what waits for a person. Read before you start, approve, steer or extend a factory run.
always: false
---

# Operating the Agent Factory

The Agent Factory turns a brief into working software with a team of agents. Its control plane is this app's backend;
its dashboard (the "big screen") is the **Agent Factory** page in Kiro Crew. You act on it only through the
`agent_factory_*` tools, and every call you make is shown to the person for approval.

## Modes

`agent_factory_list_runs` says which one this factory is in.

- **demo**: the dashboard and simulated runs (`kind = simulation`, synthetic data, no sessions, no model calls, free).
  `agent_factory_start_simulation` starts one; real runs are refused.
- **factory**: real runs, plus simulations. The agents of a real run are sessions of this Kiro Crew, and so is what
  the factory asks a model about them (the monitors, the observer, the spec judge, the spec review): all paid for in
  Kiro credits. Switching is the person's call: `kirocrew app config agent-factory set mode factory`, then disable
  and enable the app and approve its permissions. Nothing but Kiro Crew is needed; AWS (`aws_profile`, `region`)
  only holds the GitHub token of runs that publish there.

## A run, round by round

```
created -> spec -> awaiting_approval -> provisioning -> running -> completed
                   (skipped when auto_approve_spec)              | time_exhausted | budget_exhausted | stopped | failed
paused / halted: every turn stopped, sessions kept (halted = a refused tool call waits for review)
```

1. **spec** — a planner, in a session of its own, writes `SPEC.md`, `features.json` (the acceptance checklist, F001…),
   `acceptance/` (black-box tests) and a scaffold. The factory checks that every test fails on the scaffold, then an
   adversarial reviewer reads each test against the spec and the spec against the brief. Serious findings go back to
   the planner once. Usually ten to several tens of minutes; the planner is often the largest single cost of a run.
2. **awaiting_approval** — the spec is on main and waits for a person. A review that left a blocker open (`hold`)
   always waits here, even with auto-approve.
3. **provisioning → running** — one lead and `team_size` helpers start, each a Kiro Crew session with a workspace of
   its own on this machine (they show in Kiro Crew's sidebar). They coordinate only through Git (merge requests) and
   a shared DuckDB database whose tables the lead designs. A merge job tests merge requests in batches (gates); only
   it can change main.
4. The round ends when every acceptance feature passes on main (`completed`), or at the time or budget cap, or when
   stopped. An ended run can be sent another instruction: `agent_factory_next_round` starts the next round on top of
   the main it has (same repository, team tables and history; budget and hours are that round's allowance).

## Where the agents work, and what that means

There is no sandbox. The agents of a real run work on the person's computer, as the person, with a network: each in
its own workspace directory, told to stay inside it. What stands between a tool call and the machine is the
factory's real-time monitor: Kiro Crew asks it before every call, and a call without a verdict does not run. A call
it refuses stops the helper that made it, or the whole team when it was the lead's, until the person has looked
(`agent_factory_review_block`). Say this before a first real run; `agent_factory_system` lists what is in place and
what is not.

## Tools

| Tool | Use |
| --- | --- |
| `agent_factory_list_runs` | Find runs and their ids; the mode |
| `agent_factory_run_status` | One run now: status, progress, cost, agents, review, what waits for a person, next steps |
| `agent_factory_spec` | SPEC.md and the acceptance checklist |
| `agent_factory_transcript` | What an agent (planner, lead, h01…) said and did lately |
| `agent_factory_events` | Raw events for diagnosis (gate.finished, mr.status, monitor.block, notice, moment…) |
| `agent_factory_system` | Can sessions be opened, the models on offer, the credit rate, database, GitHub publishing, the session boundary |
| `agent_factory_create_run` | Start a real run (money) |
| `agent_factory_start_simulation` | Start a simulated run (free) |
| `agent_factory_approve_spec` | Let the team start (money) |
| `agent_factory_message_lead` | Pass the person's words to the lead (the planner during spec) |
| `agent_factory_control` | pause / resume / stop |
| `agent_factory_next_round` | Next instruction for an ended run (money) |
| `agent_factory_review_block` | The person's decision on a blocked tool call |
| `agent_factory_resolve_dispute` | The person's ruling on a disputed acceptance test |

## What things cost

Agents' turns are metered in Kiro credits and booked against the run's dollar budget at the configured rate
(`credit_usd`, $0.04 a credit by default), and so are the turns that answer the factory's own questions (the monitors,
the observer, the spec judge, the spec review). `agent_factory_run_status` shows both. `agent_factory_system` says
whether the real-time monitor's verdicts come from sessions that are kept (`sessions.monitor_kept`): when they do
not, every tool call waits ten seconds and more for its verdict and a run takes noticeably longer — tell the person
before a run is started. The figures below were measured on earlier versions of the factory, whose
agents were paid for by token on Bedrock; take them for the size of a run, not for a price:

| Run | Team | Acceptance | Team time | Model cost then |
| --- | --- | --- | --- | --- |
| Small REST service | 1 lead + 2 helpers | 6 features | under a minute | about $0.50–1 |
| Kanban app (REST, WebSocket, React) | 1 + 8 | 60 features | 21 min | about $26 |
| Browser tower-defence game | 1 + 8 | 45 features | 58 min | about $30 |

The adversarial review costs about $3–5 per look. **Waiting costs little**: an agent with nothing to do ends its
turn and is called again only when something it looked at changes, when a person writes to it, or by a heartbeat
every 15 minutes (a heartbeat is a turn). If the person will be away for hours, still offer to pause the run
(`agent_factory_control` pause stops every turn and keeps the sessions).

## Starting a real run well

- Ask for what matters before calling `agent_factory_create_run`: what to build, for whom, the stack if they care,
  what "done" looks like. Put all of it in `brief` (up to 8000 characters). `name` is short English: it becomes the
  run's id `<name>-<date>`, and its GitHub repository `af-<name>-<date>` when the factory has an owner to publish under.
- Write `brief` — and a later round's instruction — in the language the person writes to you in: the planner and the
  team work in the language of their instruction (the spec, the checklist, their notes, commit messages and replies).
- Propose a size and say it out loud: a small service is fine with 2–3 helpers, 10–20 features, $20 and 1 hour; an
  app with a UI is 6–8 helpers, 40–60 features, $100–200 and 2–4 hours. Defaults: 3 helpers, 60 features, $200, 4 h.
  A team has 15 helpers at most: Kiro Crew runs a handful of unattended turns at a time and the rest wait in line.
- Leave `auto_approve_spec` off (the default here) so the person reads the spec first.
- Documents, data or designs the team is to work from go in as reference material — a folder under the app's
  `data/materials/<name>/` with a `README.md`, named in `materials`: the planner, the team and the grader then all
  work from the same copy.
- The acceptance tests are black-box: they cannot judge looks, writing quality or facts. Tell the person those need
  their own review, and that the run ends the moment the last feature passes — to keep room for review, keep a round
  for it (`agent_factory_next_round`).

## While a run is going

- Answer "how is it going" from `agent_factory_run_status`: status, features passed of total (and this round's),
  cost against `budget_usd`, run time against `max_hours`, what waits for the person.
- `waiting_for_a_person` is the person's to-do list. A spec approval, a blocked call or a dispute stalls the run until
  someone decides; bring each up with its facts.
- To steer the team, use `agent_factory_message_lead` with the person's words. It reaches the lead when its turn
  under way has ended (after three minutes at the latest: the turn is stopped then); long material is better as
  several messages (4000 characters each).
- When something looks wrong (merge requests refused, a gate regressing, an agent stuck), read `agent_factory_events`
  (`mr.status`, `gate.finished`, `notice`) and the agent's transcript before you say what happened.
- `agent_factory_control` and `agent_factory_next_round` answer within about 20 seconds. `pending: true` means the
  action is under way (turns being stopped, sessions being let go): check `agent_factory_run_status` before you
  tell the person it is done.

## Dashboard pages

总览 Overview · 蜂群 Swarm · 协作 Coordination (the team's own tables) · 代码 Code (merge pipeline, commits) ·
会话 Sessions · 安全 Safety (blocks, findings) · 经济 Economics · 规格 Spec (review findings, checklist, tests) ·
迭代 Rounds · 运行列表 Runs (new run, new simulation). The bottom timeline replays any moment; clicking an agent
opens its conversation.
