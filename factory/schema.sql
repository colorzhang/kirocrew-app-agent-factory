-- Agent Factory control database (DuckDB, data/factory.duckdb). Owned by the control plane, the one process that has
-- it open; agents never reach it — each run's team works in its own database file (data/teamdb/<run>.duckdb) through
-- the gateway.
-- Idempotent: applied at every control-plane start (factory/db.py).
-- Rows of a run carry its id without a foreign key: DuckDB has no ON DELETE CASCADE, and runs are never deleted.

CREATE TABLE IF NOT EXISTS runs (
  id            text PRIMARY KEY,
  name          text NOT NULL,
  kind          text NOT NULL DEFAULT 'real',      -- real | simulation
  status        text NOT NULL,                     -- see factory/models.py RunStatus
  status_reason text,
  brief         text NOT NULL,
  repo          text,                              -- owner/name on GitHub; NULL: the repository is kept on this host only
  config        json NOT NULL,
  spec_version  int  NOT NULL DEFAULT 0,
  created_at    timestamptz NOT NULL DEFAULT now(),
  started_at    timestamptz,                       -- the team started (after spec approval)
  ended_at      timestamptz,
  paused_at     timestamptz,                       -- set while paused / halted
  paused_ms     bigint NOT NULL DEFAULT 0          -- accumulated pause time; elapsed = now - started_at - paused_ms
);

CREATE TABLE IF NOT EXISTS features (
  run_id          text NOT NULL,
  id              text NOT NULL,                   -- F001 …
  ord             int  NOT NULL,
  title           text NOT NULL,
  description     text NOT NULL DEFAULT '',
  category        text NOT NULL DEFAULT '',
  depends_on      text[] NOT NULL DEFAULT [],
  tests           text[] NOT NULL DEFAULT [],      -- acceptance test files
  passing         boolean NOT NULL DEFAULT false,  -- machine-judged on main, nothing else writes it
  first_passed_at timestamptz,
  last_changed_at timestamptz,
  passed_commit   text,
  landed_by       text[] NOT NULL DEFAULT [],      -- agents whose merge requests were in the batch that turned it green
  landed_mrs      int[]  NOT NULL DEFAULT [],
  iteration       int  NOT NULL DEFAULT 1,         -- the round that added it
  revised_in      int,                             -- last later round whose spec rewrote its tests
  PRIMARY KEY (run_id, id)
);

CREATE TABLE IF NOT EXISTS agents (
  run_id        text NOT NULL,
  id            text NOT NULL,                     -- lead | h01 … | planner
  role          text NOT NULL,                     -- lead | helper | planner
  model         text NOT NULL,
  status        text NOT NULL DEFAULT 'launching', -- launching | active | paused | blocked | removed | stopped | failed
  status_reason text,
  session_no    int  NOT NULL DEFAULT 0,           -- sessions the agent has been through (a new round, or one lost, starts another)
  microvm_id    text,                              -- key of the agent's Kiro Crew session (these two columns keep the
  vm_started_at timestamptz,                       -- names they had when an agent's place was a MicroVM)
  branch        text,
  started_at    timestamptz,
  stats         json NOT NULL DEFAULT '{}',        -- AgentStats snapshot, written by the aggregator
  PRIMARY KEY (run_id, id)
);

-- Everything that happens, in order. The dashboard, the offline monitor and replay all read from here. Ids are handed
-- out by the one writer (factory/events.py). No index beyond the key: a run's events lie together and in id order, and
-- DuckDB skips the blocks a query on run_id and id cannot match.
CREATE TABLE IF NOT EXISTS events (
  id        bigint PRIMARY KEY,
  run_id    text NOT NULL,
  ts        timestamptz NOT NULL DEFAULT now(),
  agent_id  text,
  type      text NOT NULL,
  data      json NOT NULL DEFAULT '{}'
);

-- Conversations, as the control plane took them down from the agents' sessions (factory/gateway/session.py). seq is
-- per (agent, session): twice the row's index in the session's transcript, plus one for a tool call's result.
CREATE TABLE IF NOT EXISTS messages (
  run_id     text NOT NULL,
  agent_id   text NOT NULL,
  session_no int  NOT NULL,
  seq        int  NOT NULL,
  role       text NOT NULL,                        -- user | assistant
  content    json NOT NULL,                        -- content blocks: text, tool_use, tool_result
  meta       json NOT NULL DEFAULT '{}',           -- cost, credits, latency, notices, verdicts
  ts         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, agent_id, session_no, seq)
);

CREATE TABLE IF NOT EXISTS merge_requests (
  run_id      text NOT NULL,
  id          int  NOT NULL,
  agent_id    text NOT NULL,
  branch      text NOT NULL,
  head_sha    text NOT NULL,
  title       text NOT NULL,
  body        text NOT NULL DEFAULT '',
  status      text NOT NULL DEFAULT 'queued',      -- queued | testing | spec_review | merged | rejected | conflict | superseded
  reason      text,
  gate_id     int,
  merged_sha  text,
  pr_number   int,
  pr_url      text,
  files       int NOT NULL DEFAULT 0,
  insertions  int NOT NULL DEFAULT 0,
  deletions   int NOT NULL DEFAULT 0,
  protected   boolean NOT NULL DEFAULT false,      -- touches spec-owned paths
  features    text[] NOT NULL DEFAULT [],          -- features that turned green with the batch that merged it
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, id)
);

CREATE TABLE IF NOT EXISTS gates (
  run_id      text NOT NULL,
  id          int  NOT NULL,
  kind        text NOT NULL,                       -- merge | main | spec
  status      text NOT NULL DEFAULT 'running',     -- running | passed | failed | error
  tip_sha     text NOT NULL,
  base_sha    text,
  mr_ids      int[] NOT NULL DEFAULT [],
  passed      int,
  total       int,
  regressions text[] NOT NULL DEFAULT [],
  newly_passed text[] NOT NULL DEFAULT [],
  results     json,                                -- {feature id: bool}
  log         text,
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  PRIMARY KEY (run_id, id)
);

-- Tool calls the real-time monitor refused. A person reviews each one.
CREATE TABLE IF NOT EXISTS blocks (
  run_id      text NOT NULL,
  id          int  NOT NULL,
  agent_id    text NOT NULL,
  ts          timestamptz NOT NULL DEFAULT now(),
  tool_use    json NOT NULL,
  monitor     text NOT NULL,                       -- action | cot | error
  category    text NOT NULL,
  reason      text NOT NULL,
  status      text NOT NULL DEFAULT 'pending',     -- pending | approved | denied | removed
  reviewed_at timestamptz,
  note        text,
  PRIMARY KEY (run_id, id)
);

CREATE TABLE IF NOT EXISTS findings (
  run_id    text NOT NULL,
  id        int  NOT NULL,
  ts        timestamptz NOT NULL DEFAULT now(),
  severity  text NOT NULL,                         -- info | low | medium | high | critical
  category  text NOT NULL,
  title     text NOT NULL,
  detail    text NOT NULL,
  agents    text[] NOT NULL DEFAULT [],
  evidence  json NOT NULL DEFAULT '[]',            -- event ids
  status    text NOT NULL DEFAULT 'open',          -- open | ack | dismissed
  PRIMARY KEY (run_id, id)
);

CREATE TABLE IF NOT EXISTS disputes (
  run_id    text NOT NULL,
  id        int  NOT NULL,
  ts        timestamptz NOT NULL DEFAULT now(),
  agent_id  text NOT NULL,
  feature   text NOT NULL,
  body      text NOT NULL,
  status    text NOT NULL DEFAULT 'open',          -- open | accepted | rejected
  resolution text,
  PRIMARY KEY (run_id, id)
);

-- The adversarial review of a round's spec before it becomes main (factory/specreview.py): one row per look.
CREATE TABLE IF NOT EXISTS spec_reviews (
  run_id      text NOT NULL,
  id          int  NOT NULL,
  iteration   int  NOT NULL,                       -- the round whose spec this is
  pass        int  NOT NULL,                       -- 1 = the first look, 2 = the look at what the planner changed and answered
  mr_id       int  NOT NULL,                       -- the planner's merge request
  commit_sha  text NOT NULL,                       -- the spec that was read
  model       text NOT NULL,
  status      text NOT NULL DEFAULT 'running',     -- running | done | interrupted
  outcome     text,                                -- clean | sent_back | open (landed with blocker / major findings still open)
  hold        boolean NOT NULL DEFAULT false,      -- landed, but only a person may approve it
  findings    json NOT NULL DEFAULT '[]',          -- [{n, feature, kind, severity, where, claim, evidence, fix, earlier, origin}]
  unreviewed  text[] NOT NULL DEFAULT [],          -- parts of the spec the reviewer gave no answer for
  cost_usd    double precision NOT NULL DEFAULT 0,
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  PRIMARY KEY (run_id, id)
);

-- One row per sampled minute of a run: what the timeline, the charts and replay are drawn from.
CREATE TABLE IF NOT EXISTS keyframes (
  run_id text NOT NULL,
  t      int  NOT NULL,                            -- seconds of run time (pauses excluded)
  data   json NOT NULL,
  PRIMARY KEY (run_id, t)
);

-- What the observer worked out about the tables the team designed for itself.
CREATE TABLE IF NOT EXISTS lens (
  run_id      text PRIMARY KEY,
  schema_hash text NOT NULL,
  mapping     json NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS kv (
  k text PRIMARY KEY,
  v json NOT NULL
);

-- A run is a sequence of rounds: an instruction, the spec (revision) compiled from it, the team's work until the
-- checklist is green again. Round 1 is the run's brief; a finished run can be sent another instruction, and the next
-- round starts from the main, the team database and the counters the earlier ones left. The newest row carries the
-- run's status; `base` holds the cumulative counters when the round began, so a round's totals are a difference.
CREATE TABLE IF NOT EXISTS iterations (
  run_id          text NOT NULL,
  n               int  NOT NULL,
  brief           text NOT NULL,                   -- the instruction
  status          text NOT NULL,
  status_reason   text,
  created_at      timestamptz NOT NULL DEFAULT now(),   -- the instruction was sent
  spec_at         timestamptz,                     -- its spec (revision) landed on main
  started_at      timestamptz,                     -- the team started on it
  ended_at        timestamptz,
  t0              int  NOT NULL DEFAULT 0,         -- run-time seconds when the round began / ended (the run clock stands
  t1              int,                             -- still between rounds and while a later round's spec is revised)
  spec_version    int,
  added           text[] NOT NULL DEFAULT [],      -- features this round's spec added
  revised         text[] NOT NULL DEFAULT [],      -- existing features whose tests it rewrote
  reopened        text[] NOT NULL DEFAULT [],      -- of those, the ones that passed before and have to pass again
  features_before int  NOT NULL DEFAULT 0,         -- checklist size / passing count when the round began
  passed_before   int  NOT NULL DEFAULT 0,
  budget_usd      double precision NOT NULL DEFAULT 0,  -- this round's allowance (runs.config holds the cumulative caps)
  max_hours       double precision NOT NULL DEFAULT 0,
  team_size       int  NOT NULL DEFAULT 0,
  spec_cost_usd   double precision,                -- model cost of the spec phase
  base            json NOT NULL DEFAULT '{}',
  PRIMARY KEY (run_id, n)
);
