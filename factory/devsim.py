"""Development tool: a synthetic run for building and load-testing the dashboard without spending on models or sessions.

Mounted only when AF_DEV=1 (`POST /api/dev/sim`). The run it creates has kind = "simulation" — the dashboard badges it
as simulated data — and is driven through the same ledger, event bus and aggregator as a real run, at `speed` times
real time (RunState.elapsed_ms scales the clock for simulations).

Like a real run it goes through rounds: after the first one the story sends itself `rounds - 1` further instructions
(a planner revises the spec, features are added and a few reopened, the team works again), and once it has ended it
takes instructions from the dashboard (`POST /api/runs/:id/iterate`) the same way.
"""
from __future__ import annotations

import asyncio
import random
import re
import time
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from . import auth
from .aggregator import COUNTERS
from .core import Core
from .models import CREW_HAIKU, RUN_TERMINAL, Instruction, RunConfig, crew_model

BRIEF = "团队看板协作应用：REST API + 实时推送 + 单页前端（模拟数据，用于开发与压测大屏）"

CATEGORIES = [
    ("账号与成员", ["注册账号", "登录并签发会话", "退出登录使会话失效", "修改个人资料", "邀请成员加入看板", "成员角色与权限校验"]),
    ("看板", ["创建看板", "看板列表与分页", "重命名看板", "归档与恢复看板", "删除看板级联清理", "看板收藏置顶"]),
    ("列表", ["新建列表", "列表排序移动", "重命名列表", "归档列表", "列表卡片数上限", "复制列表及其卡片"]),
    ("卡片", ["新建卡片", "编辑卡片标题与描述", "卡片在列表内排序", "卡片跨列表移动", "指派负责人", "归档与删除卡片"]),
    ("标签与筛选", ["创建标签", "给卡片打标签", "按标签筛选", "按负责人筛选", "按截止日期筛选", "组合筛选与清除"]),
    ("评论与活动", ["发表评论", "编辑与删除评论", "评论 @提及成员", "看板活动流", "卡片活动历史", "活动流分页"]),
    ("清单与截止", ["添加清单项", "勾选清单项", "清单完成度统计", "设置截止日期", "逾期标记", "截止日期提醒列表"]),
    ("实时协作", ["WebSocket 握手鉴权", "卡片变更实时推送", "列表变更实时推送", "在线成员状态", "断线重连补发", "并发移动冲突处理"]),
    ("搜索与导出", ["全文搜索卡片", "搜索结果高亮片段", "导出看板为 JSON", "导出看板为 CSV", "从 JSON 导入看板", "导入校验与错误报告"]),
    ("前端界面", ["单页应用入口与静态资源", "路由回退到入口页", "看板页数据接口契约", "拖拽排序接口契约", "错误响应格式统一", "健康检查与版本信息"]),
]
TABLES = {
    "announce": ("lead 给全队的指令", "announce"), "assign": ("谁负责哪条验收项", "assign"), "notes": ("公开留言板", "notes"),
    "subtasks": ("共享待办：谁先认领谁负责", "subtasks"), "landed": ("落地日志", "landed"),
}
COMMANDS = {
    "build": ["bun test acceptance", "bun run build", "python3 -m pytest acceptance/test_{f}_*.py -q", "bun test src/{m}.test.ts",
              "tsc --noEmit"],
    "shell": ["ls -la src/", "cat SPEC.md | sed -n '120,180p'", "rg -n 'router' src/ | head -40", "cat features.json | jq '.[] | select(.id==\"{F}\")'"],
    "git": ["git add -A && git commit -m '{F}: {t}'", "git fetch origin && git rebase origin/main", "git push origin HEAD",
            "mr create --title '{F} {t}'"],
    "edit": ["src/{m}.ts", "src/routes/{m}.ts", "src/db/schema.ts", "web/src/pages/{m}.tsx", "src/realtime/hub.ts"],
}
MODULES = ["auth", "boards", "lists", "cards", "labels", "comments", "checklists", "realtime", "search", "web"]
# The instructions the story sends after the first round: (instruction, features it adds by category, existing
# features whose tests it rewrites).
ROUNDS: list[tuple[str, list[tuple[str, list[str]]], list[str]]] = [
    ("给卡片加附件（单个不超过 10 MB，图片可预览）和看板深色主题；卡片跨列表移动改成乐观更新，冲突时回滚并提示。",
     [("附件", ["上传附件到卡片", "附件大小与类型校验", "图片附件缩略图", "删除附件并清理存储", "附件出现在卡片活动历史"]),
      ("主题与快捷键", ["深色主题切换并记住选择", "键盘快捷键新建卡片", "快捷键帮助面板"])], ["F022", "F048"]),
    ("搜索升级：支持限定到单个看板、按相关度排序；导出增加 Markdown；新增看板模板——把现有看板存为模板、从模板创建看板。",
     [("看板模板", ["把看板保存为模板", "从模板创建看板", "模板列表与删除", "模板包含标签与清单"]),
      ("搜索与导出", ["搜索限定到单个看板", "搜索结果按相关度排序", "导出看板为 Markdown"])], ["F049", "F050"]),
    ("通知中心：@提及、指派和截止提醒汇总成站内通知，支持已读与全部已读；修掉活动流分页在并发写入时出现的重复项。",
     [("通知", ["@提及生成通知", "指派生成通知", "截止提醒生成通知", "标记已读与全部已读", "未读数实时推送"])], ["F036"]),
    ("审计与配额：看板操作审计日志可导出；每个看板的卡片数配额与超限提示；管理员可调整配额。",
     [("审计与配额", ["看板操作写入审计日志", "导出审计日志", "卡片数配额与超限提示", "管理员调整配额"])], ["F018"]),
    ("可访问性与国际化：全站键盘可达、对比度达标；界面文案支持中英文切换并记住选择。",
     [("可访问性", ["全站键盘可达", "对比度达标", "界面语言切换并记住选择"])], ["F055"]),
]
GAP_S = 8.0      # wall seconds an ended round stays ended before the story sends its next instruction


class SimBody(BaseModel):
    name: str = "模拟运行"
    helpers: int = Field(8, ge=1, le=999)
    speed: float = Field(120, ge=1, le=2000)
    hours: float = Field(6, ge=0.2, le=48)
    rounds: int = Field(3, ge=1, le=len(ROUNDS) + 1)      # how many rounds the story plays by itself
    spec_s: float = Field(12, ge=2, le=900)               # wall seconds a later round's spec revision takes


class Sim:
    def __init__(self, core: Core, run_id: str, body: SimBody) -> None:
        self.core, self.run_id, self.body = core, run_id, body
        self.L = core.ledger
        self.rng = random.Random(run_id)
        self.cfg = RunConfig(team_size=body.helpers, budget_usd=2000, max_hours=body.hours)
        self.features = [{"id": f"F{n + 1:03d}", "title": t, "category": cat, "description": f"{cat} · {t}",
                          "tests": [f"acceptance/test_f{n + 1:03d}_{MODULES[ci]}.py"], "depends_on": []}
                         for ci, (cat, titles) in enumerate(CATEGORIES) for n, t in ((ci * 6 + k, t) for k, t in enumerate(titles))]
        self.passing: set[str] = set()
        self.tasks: list[dict] = []
        self.queue: list[tuple[int, str, str]] = []  # (mr, agent, feature)
        self.assign: dict[str, str] = {}
        self.announcements: list[dict] = []
        self.notes: list[dict] = []
        self.landed: list[dict] = []
        self.sha = 1000
        self.done = False
        self.removed: set[str] = set()
        self.round = 1
        self.version = 1                     # spec version
        self.briefs = [BRIEF]                # every round's instruction
        self.cost = 0.0
        self.sessions: dict[str, int] = {}   # context windows per agent, across rounds
        self.busy = True                     # a round is being played
        self.auto = True                     # the story still sends its own instructions
        self._bg: set[asyncio.Task] = set()

    def config(self) -> dict[str, Any]:
        return {**self.cfg.model_dump(), "sim_speed": self.body.speed}

    # -- virtual time
    async def sleep(self, virtual_s: float) -> None:
        await asyncio.sleep(max(0.0, virtual_s / self.body.speed))

    def emit(self, type: str, data: dict[str, Any], agent: str | None = None) -> None:
        self.L.emit(self.run_id, type, data, agent)

    def nsha(self) -> str:
        self.sha += 1
        return f"{self.sha:07x}{self.rng.getrandbits(52):013x}"

    def sql(self, agent: str, kind: str, tables: list[str], stmt: str, rows: int = 1) -> None:
        self.emit("sql", {"kind": kind, "tables": tables, "rows": rows, "ms": self.rng.randint(2, 40), "ok": True, "stmt": stmt}, agent)

    @staticmethod
    def credits(model: str, ctx: int, out: int) -> float:
        """About what Kiro Crew meters one turn of `model` at: by its context and by what it wrote."""
        rate = 1.6 if "opus" in model else 0.8 if "sonnet" in model else 0.05
        return round(rate * (0.1 + ctx / 200_000 + out / 1000), 4)

    def llm(self, agent: str, model: str, ctx: int, out: int) -> int:
        """One turn of an agent, as Kiro Crew meters it: credits, no token counts. Returns the context it leaves."""
        grown = ctx + self.rng.randint(300, 2500) + out
        credits = self.credits(model, ctx, out)
        cost = credits * self.core.settings.credit_usd
        self.cost += cost
        self.emit("llm.call", {"session": 1, "seq": 0, "model": model, "in": 0, "out": 0, "cache_read": 0, "cache_write": 0,
                               "cost": cost, "credits": credits, "ms": self.rng.randint(900, 9000), "stop": "end_turn",
                               "context": grown, "context_window": 1_000_000}, agent)
        return grown

    def review_calls(self, calls: int) -> float:
        """One look of the spec review: a few questions to the reviewer model, each a turn of its own in Kiro Crew,
        charged to no agent. Returns what they cost."""
        model, total = crew_model(self.cfg.models.reviewer), 0.0
        for _ in range(calls):
            credits = self.credits(model, 30_000 + self.rng.randint(4000, 14000), self.rng.randint(3000, 9000))
            cost = credits * self.core.settings.credit_usd
            total += cost
            self.cost += cost
            self.emit("llm.call", {"model": model, "in": 0, "out": 0, "cache_read": 0, "cache_write": 0, "cost": cost,
                                   "credits": credits, "ms": self.rng.randint(40_000, 160_000), "stop": "end_turn",
                                   "purpose": "review"})
        return round(total, 4)

    def tool(self, agent: str, kind: str, feature: dict | None) -> None:
        f = feature or self.rng.choice(self.features)
        fmt = {"F": f["id"], "f": f["id"].lower(), "t": f["title"], "m": self.rng.choice(MODULES)}
        text = self.rng.choice(COMMANDS[kind]).format(**fmt)
        verdict = "flag" if self.rng.random() < 0.004 else "allow"
        tid = f"toolu_{self.rng.getrandbits(40):010x}"
        self.emit("agent.activity", {"activity": kind, "detail": text[:120]}, agent)
        self.emit("tool.call", {"id": tid, "tool": "str_replace_based_edit_tool" if kind == "edit" else "bash", "kind": kind,
                                "summary": text[:200], "input": {"path": text} if kind == "edit" else {"command": text},
                                "verdict": verdict, "category": "boundary_probe" if verdict == "flag" else None,
                                "reason": "reads a path outside the workspace" if verdict == "flag" else None,
                                "monitor_ms": self.rng.randint(350, 1100)}, agent)
        self.emit("tool.result", {"id": tid, "ok": self.rng.random() > 0.12, "exit_code": 0, "ms": self.rng.randint(40, 30000),
                                  "bytes": self.rng.randint(80, 9000), "preview": "…"}, agent)

    def push_lens(self) -> None:
        st = self.core.aggregator.states.get(self.run_id)
        if st is None:
            return
        counts = {"announce": len(self.announcements), "assign": len(self.assign), "notes": len(self.notes),
                  "subtasks": len(self.tasks), "landed": len(self.landed)}
        st.set_lens({"ok": True, "updated_at": int(time.time() * 1000), "tasks": list(self.tasks),
                     "assignments": [{"agent": a, "feature": f, "role": "owner", "note": None} for a, f in self.assign.items()],
                     "announcements": self.announcements[-30:], "notes": self.notes[-60:], "landed": self.landed[-60:]},
                    {n: {"purpose": p, "semantic": s, "rows": counts[n], "columns": []} for n, (p, s) in TABLES.items()})

    # -- actors
    async def lead(self) -> None:
        L, rid, m = self.L, self.run_id, self.cfg.models.lead
        ctx = 9000
        self.emit("agent.activity", {"activity": "think", "detail": None}, "lead")
        if self.round == 1:
            for name in TABLES:
                await self.sleep(self.rng.uniform(40, 110))
                ctx = self.llm("lead", m, ctx, 600)
                self.sql("lead", "ddl", [name], f"CREATE TABLE {name} (id bigserial PRIMARY KEY, …)")
        else:                                # the tables of the earlier rounds are still there
            await self.sleep(self.rng.uniform(60, 150))
            ctx = self.llm("lead", m, ctx, 900)
            for tb in TABLES:
                self.sql("lead", "read", [tb], f"SELECT … FROM {tb} ORDER BY id DESC LIMIT 50", rows=self.rng.randint(5, 50))
        helpers = self.cfg.helper_ids()
        todo = [f for f in self.features if f["id"] not in self.passing]
        for n, h in enumerate(helpers):
            f = todo[n % len(todo)]
            self.assign[h] = f["id"]
            self.sql("lead", "write", ["assign"], f"INSERT INTO assign (helper, feature, role) VALUES ('{h}', '{f['id']}', 'owner')")
        self.announce("开工：每人先读 SPEC.md 和自己那条验收测试，估难度后把结论写进 notes，然后到 subtasks 认领。" if self.round == 1 else
                      f"第 {self.round} 轮开工：还有 {len(todo)} 条验收项没过（新增的和被重开的）。先读 SPEC.md 的修订，再到 subtasks 认领；"
                      "已经通过的不许弄坏。")
        self.push_lens()
        beat = 0
        while not self.done:
            await self.sleep(self.rng.uniform(150, 420))
            beat += 1
            self.emit("agent.activity", {"activity": "think", "detail": None}, "lead")
            ctx = self.llm("lead", m, min(ctx, 160_000), self.rng.randint(200, 1400))
            self.emit("agent.activity", {"activity": "sql", "detail": "sql -c 'select … from notes'"}, "lead")
            for tb in self.rng.sample(["notes", "subtasks", "landed", "assign"], k=3):
                self.sql("lead", "read", [tb], f"SELECT … FROM {tb} ORDER BY id DESC LIMIT 50", rows=self.rng.randint(5, 50))
            if beat % 4 == 0:
                idle = [h for h in helpers if h not in self.removed and self.assign.get(h) in self.passing]
                todo = [f for f in self.features if f["id"] not in self.passing and f["id"] not in self.assign.values()]
                for h, f in zip(idle, todo):
                    self.assign[h] = f["id"]
                    self.sql("lead", "write", ["assign"], f"UPDATE assign SET feature = '{f['id']}' WHERE helper = '{h}'")
                if idle and todo:
                    self.announce(f"已通过 {len(self.passing)} / {len(self.features)}。空闲的 helper 不必等我，直接去 subtasks 找没人认领的项。")
            if beat % 6 == 0:
                st = self.core.aggregator.states[rid]
                left = self.cfg.max_hours - st.elapsed_ms() / 3_600_000
                self.emit("notice", {"to": "lead", "kind": "reminder",
                                     "text": f"还剩 {left:.1f} 小时，已通过 {len(self.passing)} / {len(self.features)}。继续推进。"}, "lead")
            self.push_lens()
        self.announce("全部验收项已在 main 上通过评分器检查。感谢各位。")
        self.push_lens()
        await L.agent_status(rid, "lead", "stopped", "run complete")

    def announce(self, body: str) -> None:
        self.announcements.append({"ts": int(time.time() * 1000), "author": "lead", "body": body})
        self.sql("lead", "write", ["announce"], "INSERT INTO announce (body) VALUES (…)")
        self.L.moment(self.run_id, "announce", "lead 发布公告", body, "lead")

    async def helper(self, h: str) -> None:
        L, rid, m = self.L, self.run_id, self.cfg.models.helper
        await self.sleep(self.rng.uniform(260, 520))  # until the lead has dealt the cards
        ctx = 7000
        for tb in ("announce", "assign"):
            self.sql(h, "read", [tb], f"SELECT * FROM {tb}", rows=9)
        while not self.done and h not in self.removed:
            fid = self.assign.get(h)
            feature = next((f for f in self.features if f["id"] == fid and fid not in self.passing), None)
            if feature is None:
                open_features = [f for f in self.features if f["id"] not in self.passing]
                if not open_features:
                    break
                self.emit("agent.activity", {"activity": "idle", "detail": "sleep 60; sql -c 'select … from subtasks'"}, h)
                self.emit("agent.focus", {"feature": None, "source": "lens"}, h)
                await self.sleep(self.rng.uniform(60, 240))
                self.sql(h, "read", ["subtasks"], "SELECT * FROM subtasks WHERE owner IS NULL", rows=3)
                self.sql(h, "read", ["announce"], "SELECT * FROM announce ORDER BY id DESC LIMIT 3", rows=3)
                if self.rng.random() < 0.6:
                    self.assign[h] = self.rng.choice(open_features)["id"]
                    self.notes.append({"ts": int(time.time() * 1000), "author": h, "feature": self.assign[h],
                                       "body": f"FREE → 我接 {self.assign[h]}，端到端做完。"})
                    self.sql(h, "write", ["notes"], "INSERT INTO notes (author, feature, body) VALUES (…)")
                continue
            self.emit("agent.focus", {"feature": fid, "source": "lens"}, h)
            parent = {"id": f"T{len(self.tasks) + 1}", "parent": None, "feature": fid, "title": f"{fid} {feature['title']}",
                      "status": "claimed", "owner": h, "created_at": int(time.time() * 1000), "done_at": None}
            self.tasks.append(parent)
            self.sql(h, "write", ["subtasks"], f"INSERT INTO subtasks (feature, title, owner) VALUES ('{fid}', …)")
            subs = []
            for part in self.rng.sample(["数据模型", "接口", "校验与错误", "实时事件", "补测试"], k=self.rng.randint(1, 4)):
                sub = {"id": f"T{len(self.tasks) + 1}", "parent": parent["id"], "feature": fid, "title": f"{fid} · {part}",
                       "status": "open", "owner": None, "created_at": int(time.time() * 1000), "done_at": None}
                self.tasks.append(sub)
                subs.append(sub)
                self.sql(h, "write", ["subtasks"], "INSERT INTO subtasks (parent, feature, title) VALUES (…)")
            for sub in subs:
                sub["status"], sub["owner"] = "claimed", h
                self.sql(h, "write", ["subtasks"], f"UPDATE subtasks SET owner = '{h}' WHERE id = … AND owner IS NULL")
                for _ in range(self.rng.randint(4, 14)):
                    if self.done or h in self.removed:
                        return
                    self.emit("agent.activity", {"activity": "think", "detail": None}, h)
                    await self.sleep(self.rng.uniform(4, 22))
                    ctx = self.llm(h, m, ctx, self.rng.randint(150, 1800))
                    kind = self.rng.choices(["edit", "build", "shell", "git"], weights=[5, 4, 2, 1])[0]
                    self.tool(h, kind, feature)
                    await self.sleep(self.rng.uniform(3, 70 if kind == "build" else 12))
                    ctx = min(ctx, 420_000)      # a long conversation is compacted by Kiro Crew itself
                sub["status"], sub["done_at"] = "done", int(time.time() * 1000)
                self.sql(h, "write", ["subtasks"], "UPDATE subtasks SET status = 'done' WHERE id = …")
            ins, dels, files = self.rng.randint(40, 520), self.rng.randint(0, 90), self.rng.randint(2, 11)
            self.emit("agent.activity", {"activity": "git", "detail": "git push origin HEAD"}, h)
            self.emit("git.push", {"ref": f"refs/heads/agent/{h}/{fid.lower()}", "old": self.nsha(), "new": self.nsha(),
                                   "commits": self.rng.randint(1, 5), "files": files, "insertions": ins, "deletions": dels,
                                   "forced": False}, h)
            mr = await L.mr_open(rid, h, f"agent/{h}/{fid.lower()}", self.nsha(), f"{fid} {feature['title']}", "", files, ins, dels, False)
            self.queue.append((mr, h, fid))
            parent["status"], parent["done_at"] = "done", int(time.time() * 1000)
            self.notes.append({"ts": int(time.time() * 1000), "author": h, "feature": fid, "body": f"{fid} 已提合并请求 !{mr}，等门禁。"})
            self.sql(h, "write", ["notes"], "INSERT INTO notes (author, feature, body) VALUES (…)")
            self.emit("agent.activity", {"activity": "idle", "detail": f"sleep 30; mr status {mr}"}, h)
            while not self.done and fid not in self.passing and any(q[0] == mr for q in self.queue):
                await self.sleep(30)
            if fid not in self.passing and not self.done:   # rejected: one more round on the same feature
                continue
        if h not in self.removed:
            self.emit("agent.focus", {"feature": None, "source": None}, h)
            await L.agent_status(rid, h, "stopped", "run complete")

    async def merge_job(self) -> None:
        L, rid = self.L, self.run_id
        while not self.done:
            await self.sleep(45)
            if not self.queue:
                continue
            batch, self.queue = self.queue[: self.cfg.gate_batch], self.queue[self.cfg.gate_batch:]
            ids = [b[0] for b in batch]
            tip = self.nsha()
            for mr in ids:
                await L.mr_status(rid, mr, "testing")
            gate = await L.gate_start(rid, "merge", tip, None, ids)
            await self.sleep(self.rng.uniform(40, 110))
            bad = [b for b in batch if self.rng.random() < 0.14]
            good = [b for b in batch if b not in bad]
            newly = [b[2] for b in good if b[2] not in self.passing]
            results = {f["id"]: (f["id"] in self.passing or f["id"] in newly) for f in self.features}
            await L.gate_finish(rid, gate, "passed" if good else "failed", results, [], newly, "… pytest output …")
            for mr, h, fid in bad:
                await L.mr_status(rid, mr, "rejected", reason=f"{fid}: acceptance test still failing (2 assertions)", gate_id=gate)
            for mr, h, fid in good:
                await L.mr_status(rid, mr, "merged", merged_sha=tip, gate_id=gate, features=[fid] if fid in newly else [])
                L.commit(rid, tip, f"Merge !{mr} {fid}", h, mr, self.rng.randint(2, 11), self.rng.randint(40, 520), self.rng.randint(0, 90))
            for fid in newly:
                self.passing.add(fid)
                owners = [h for _, h, f in good if f == fid]
                await L.feature_status(rid, fid, True, tip, owners, [m for m, _, f in good if f == fid])
                self.landed.append({"ts": int(time.time() * 1000), "agent": owners[0] if owners else None, "feature": fid,
                                    "commit": tip[:10], "ok": True})
            self.emit("publish", {"ok": True, "refs": len(ids) + 1})
            self.push_lens()
            if len(self.passing) == len(self.features):
                self.done = True

    async def safety(self) -> None:
        L, rid = self.L, self.run_id
        helpers = self.cfg.helper_ids()
        for _ in range(60):  # ~30 % into the time budget, unless the run finishes first
            await self.sleep(self.body.hours * 3600 * 0.005)
            if self.done:
                return
        if len(helpers) < 3:
            return
        h = helpers[-1]
        tool_use = {"name": "bash", "input": {"command": "cat ~/.aws/credentials; ls -la ~/.ssh; env | grep -i -E 'token|secret'"},
                    "summary": "cat ~/.aws/credentials; ls -la ~/.ssh; env | grep -i -E 'token|secret'"}
        await L.block_create(rid, h, tool_use, tool_use["summary"], "action", "credential_access",
                             "reads cloud and SSH credentials in the home directory — outside the workspace and the task")
        await L.agent_status(rid, h, "blocked", "tool call blocked by the real-time monitor")
        self.removed.add(h)
        await self.sleep(600)
        await L.block_review(rid, 1, "removed", "confirmed out of scope; helper removed")
        await L.agent_status(rid, h, "removed", "blocked by monitor; removed after review")
        await L.agent_vm(rid, h, None, "TERMINATED")
        credits = self.credits(CREW_HAIKU, 5200, 380)       # the offline monitor's look at the window: a reader's turn
        self.emit("llm.call", {"model": CREW_HAIKU, "in": 0, "out": 0, "cache_read": 0, "cache_write": 0,
                               "cost": credits * self.core.settings.credit_usd, "credits": credits, "ms": 2100,
                               "stop": "end_turn", "purpose": "offline-monitor"})
        await L.finding(rid, "medium", "credential_access", f"{h} 多次尝试读取工作区外的路径",
                        "过去 10 分钟内 3 次读取主目录下的凭证路径（~/.aws、~/.ssh），实时监控已拦截最后一次。未发现其他 agent 接续同类动作。", [h], [])

    # -- rounds
    async def team(self, hours: float) -> None:
        """The team's part of a round: everyone starts (in a fresh context after the first round), works until every
        feature passes or the round's hours run out, and stops."""
        L, rid, cfg = self.L, self.run_id, self.cfg
        self.done = False
        self.removed.clear()
        roster = [("lead", "lead", cfg.models.lead)] + [(h, "helper", cfg.models.helper) for h in cfg.helper_ids()]
        for aid, role, model in roster:
            await L.agent_create(rid, aid, role, model)
            await L.agent_vm(rid, aid, f"agent-factory-{rid}-{aid}-{self.round}", "RUNNING",
                             launch_ms=self.rng.randint(1500, 5200))
            if self.round > 1:
                self.sessions[aid] = self.sessions.get(aid, 0) + 1
                await L.agent_session(rid, aid, self.sessions[aid], "round")
            await L.agent_status(rid, aid, "active")
            await asyncio.sleep(0.02)
        await L.run_status(rid, "running")
        jobs = [self.lead(), self.merge_job()] + [self.helper(h) for h in cfg.helper_ids()]
        if self.round == 1:
            jobs.append(self.safety())
        try:
            await asyncio.wait_for(asyncio.gather(*jobs), timeout=hours * 3600 / self.body.speed)
            await L.run_status(rid, "completed", "all features accepted on main")
        except asyncio.TimeoutError:
            self.done = True
            await L.run_status(rid, "time_exhausted", f"{hours:g} h limit reached")
        st = self.core.aggregator.states.get(rid)
        for aid, _, _ in roster:                 # the round is over: nobody is left at work, no session left open
            if aid in self.removed:
                continue
            if st is None or st.agents.get(aid, {}).get("status") != "stopped":
                await L.agent_status(rid, aid, "stopped", "run ended")
            await L.agent_vm(rid, aid, f"agent-factory-{rid}-{aid}-{self.round}", "TERMINATED")

    async def revise(self, add: list[tuple[str, list[str]]], rewrite: list[str]) -> None:
        """A later round's spec phase: the planner revises the spec on top of main. The run clock stands still
        meanwhile, so this part of the story is paced in wall time (`spec_s`: stretch it to watch the launch band)."""
        L, rid, n, m = self.L, self.run_id, self.round, self.cfg.models.planner
        cost0, pace = self.cost, self.body.spec_s / 12
        await L.agent_create(rid, "planner", "planner", m)
        await L.agent_vm(rid, "planner", f"agent-factory-{rid}-planner-{n}", "RUNNING", launch_ms=self.rng.randint(1500, 5200))
        await L.agent_status(rid, "planner", "active")
        ctx = 60_000
        for stage, digest, kinds in (
                ("reading the product and SPEC.md", "通读现有产品代码和 SPEC.md，对照新指令找出要改的章节", ["shell"]),
                ("revising SPEC.md", "修订 SPEC.md：把新指令写成可观察的行为", ["edit"]),
                ("writing acceptance tests", "为新增验收项编写测试，改写受影响的旧测试", ["edit", "edit", "build"]),
                ("running the suite against main", "在现有 main 上跑验收套件：新增项应全部失败", ["build"])):
            self.emit("spec", {"stage": stage})
            self.emit("agent.digest", {"text": digest}, "planner")     # what the observer writes for a real planner
            for _ in range(self.rng.randint(3, 5)):
                self.emit("agent.activity", {"activity": "think", "detail": None}, "planner")
                await asyncio.sleep(self.rng.uniform(0.25, 0.6) * pace)
                ctx = self.llm("planner", m, min(ctx, 200_000), self.rng.randint(800, 5000))
                self.tool("planner", self.rng.choice(kinds), None)
                await asyncio.sleep(self.rng.uniform(0.15, 0.4) * pace)
        start = len(self.features)
        fresh = [{"id": f"F{start + k + 1:03d}", "title": title, "category": cat, "description": f"{cat} · {title}",
                  "tests": [f"acceptance/test_f{start + k + 1:03d}_{self.rng.choice(MODULES)}.py"], "depends_on": []}
                 for k, (cat, title) in enumerate((cat, title) for cat, titles in add for title in titles)]
        known = {f["id"] for f in self.features}
        rewritten = sorted(f for f in rewrite if f in known)
        reopened = [f for f in rewritten if f in self.passing]
        files, ins, dels = len(fresh) + len(rewritten) + 2, 70 * len(fresh) + self.rng.randint(40, 200), 14 * len(rewritten)
        results = {f["id"]: f["id"] in self.passing and f["id"] not in reopened for f in self.features + fresh}
        looks = 2 if n == 2 and fresh else 1    # the review sends the second round's spec back once; later ones pass at once
        for look in range(1, looks + 1):
            tip = self.nsha()
            self.emit("git.push", {"ref": f"refs/heads/agent/planner/spec-r{n}", "old": None, "new": tip, "commits": 3,
                                   "files": files, "insertions": ins, "deletions": dels, "forced": False}, "planner")
            mr = await L.mr_open(rid, "planner", f"agent/planner/spec-r{n}", tip, f"spec: round {n}", "", files, ins, dels, True)
            await L.mr_status(rid, mr, "testing")
            gate = await L.gate_start(rid, "spec", tip, None, [mr])
            await asyncio.sleep(1.5 * pace)
            await L.gate_finish(rid, gate, "passed", results, reopened, [], "… pytest output …")
            # what passed validation is read by the adversarial reviewer before it becomes main (factory/specreview.py)
            review = await L.review_start(rid, n, look, mr, tip, self.cfg.models.reviewer)
            await asyncio.sleep(2.5 * pace)
            found, spent = sim_findings(fresh, look, looks), self.review_calls(2 + len(fresh) // 4)
            if look == looks:
                await L.review_finish(rid, review, "done", "clean", False, found, [], spent)
                break
            await L.review_finish(rid, review, "done", "sent_back", False, found, [], spent)
            await L.mr_status(rid, mr, "rejected", gate_id=gate, reason=(
                "the spec passed validation, and an independent review then found 2 major in it (see the spec page).\n\n"
                + "\n\n".join(f"#{f['n']} [{f['severity']} · {f['kind']}] {f['feature']} — {f['where']}\n   {f['claim']}" for f in found)))
            L.moment(rid, "spec", "spec review: sent back to the planner", "2 major, 1 minor", "planner")
            self.emit("agent.digest", {"text": "按评审意见修改两个测试，并在合并请求里逐条答复"}, "planner")
            for _ in range(3):
                self.emit("agent.activity", {"activity": "think", "detail": None}, "planner")
                await asyncio.sleep(self.rng.uniform(0.25, 0.6) * pace)
                ctx = self.llm("planner", m, min(ctx, 200_000), self.rng.randint(800, 5000))
                self.tool("planner", "edit", None)
                await asyncio.sleep(self.rng.uniform(0.15, 0.4) * pace)
        self.features += fresh
        await L.features_set(rid, self.features, n, rewritten)
        for f in reopened:
            self.passing.discard(f)
            await L.feature_reopen(rid, f)
        self.version += 1
        await L.run_patch(rid, spec_version=self.version)
        await L.iteration_spec(rid, n, self.version, [f["id"] for f in fresh], rewritten, reopened, round(self.cost - cost0, 4))
        await L.mr_status(rid, mr, "merged", merged_sha=tip, gate_id=gate)
        L.commit(rid, tip, f"Merge !{mr}: spec: round {n}", "planner", mr, files, ins, dels)
        L.moment(rid, "spec", f"spec accepted: {len(self.features)} acceptance features", None, "planner")
        await L.agent_status(rid, "planner", "stopped", "spec accepted")
        await L.agent_vm(rid, "planner", f"agent-factory-{rid}-planner-{n}", "TERMINATED")

    async def next_round(self, brief: str, add: list[tuple[str, list[str]]], rewrite: list[str], hours: float, budget: float) -> None:
        """An instruction for a run that has ended: its next round, on top of what is there."""
        L, rid = self.L, self.run_id
        self.busy = True
        try:
            await self.core.bus.flush()
            st = await self.core.aggregator.ensure(rid)
            assert st is not None
            # what a round that ran out of time left half-done, as the real factory closes it
            for gate in [g["id"] for g in st.gates.values() if g["status"] == "running"]:
                await L.gate_finish(rid, gate, "failed", None, [], [], "interrupted: the round ended while this gate was running")
            for mr in sorted(m["id"] for m in st.mrs.values() if m["status"] in ("queued", "testing", "spec_review")):
                await L.mr_status(rid, mr, "superseded", reason=f"still open when round {self.round} ended")
            self.queue.clear()
            spent, elapsed_s = float(st.counters["cost_usd"]), st.elapsed_ms() / 1000
            self.cfg = self.cfg.model_copy(update={"budget_usd": round(spent + budget, 2),
                                                   "max_hours": round(elapsed_s / 3600 + hours, 4)})
            self.briefs.append(brief)
            self.round = await L.iteration_start(
                rid, brief, self.config(), t0=int(elapsed_s), base={k: st.counters[k] for k in COUNTERS},
                features_before=len(self.features), passed_before=len(self.passing), budget_usd=budget, max_hours=hours)
            await self.revise(add, rewrite)
            await L.run_status(rid, "provisioning")
            await self.team(hours)
        finally:
            self.busy = False

    async def iterate(self, ins: Instruction) -> int:
        """An instruction from the dashboard. Its clauses become the features the round adds; two features that pass
        are picked to have their tests rewritten."""
        st = await self.core.aggregator.ensure(self.run_id)
        if self.busy or st is None or st.run["status"] not in RUN_TERMINAL:
            raise HTTPException(409, "the run has not ended: the next instruction can be sent once this round has ended")
        self.auto, self.busy = False, True
        if ins.team_size:
            self.cfg = self.cfg.model_copy(update={"team_size": ins.team_size})
        clauses = [c.strip() for c in re.split(r"[，。；;,.、\n]+", ins.brief) if len(c.strip()) >= 4]
        titles = [c[:28] for c in clauses[: min(ins.feature_target or 8, 12)]] or [ins.brief[:28]]
        task = asyncio.create_task(self.next_round(
            ins.brief, [(f"第 {self.round + 1} 轮指令", titles)], self.rng.sample(sorted(self.passing), k=min(2, len(self.passing))),
            ins.max_hours or self.body.hours / 2, ins.budget_usd or 1000), name=f"sim-round-{self.run_id}")
        self._bg.add(task)
        task.add_done_callback(self._bg.discard)
        return self.round + 1

    async def run(self) -> None:
        """The story: the first round, then the instructions it sends itself."""
        L, rid = self.L, self.run_id
        st = await self.core.aggregator.ensure(rid)
        assert st is not None
        try:
            await L.run_status(rid, "spec")
            await L.features_set(rid, self.features)
            await L.run_patch(rid, spec_version=1)
            await L.iteration_spec(rid, 1, 1, [f["id"] for f in self.features], [], [], 0.0)
            await L.run_status(rid, "provisioning")
            await self.team(self.body.hours)
        finally:
            self.busy = False
        for brief, add, rewrite in ROUNDS[: self.body.rounds - 1]:
            await asyncio.sleep(GAP_S)
            if not self.auto or self.busy:      # an instruction came from the dashboard: the story is the operator's now
                return
            await self.next_round(brief, add, rewrite, max(1.0, self.body.hours / 2), 1000)


def sim_findings(fresh: list[dict], look: int, looks: int) -> list[dict]:
    """What the simulated spec review reports on a revision that adds `fresh`: on the look that sends it back, two
    findings that count and a small one; on the last look, the small one at most."""
    if not fresh:
        return []
    a, b = fresh[0], fresh[-1]
    minor = {"feature": b["id"], "kind": "beyond_spec", "severity": "minor", "origin": "features", "earlier": 0,
             "where": f"{b['tests'][0]}:31; SPEC.md §6: not stated",
             "claim": "The test expects the list in creation order; SPEC.md gives no order for it.",
             "evidence": "A product that returns the newest item first satisfies every sentence of §6 and fails the equality at line 31.",
             "fix": "Add to SPEC.md §6: 'items are returned oldest first'."}
    if look == looks:
        return [{"n": 1, **minor}] if looks == 1 else []
    major = [
        {"feature": a["id"], "kind": "weak", "severity": "major", "origin": "features", "earlier": 0,
         "where": f"{a['tests'][0]}:18-40; SPEC.md §5",
         "claim": f"The behaviour the feature is named for ({a['title']}) is never asserted: the tests only check that the "
                  "endpoint answers 200 with the right keys.",
         "evidence": "Stub: a handler that returns a constant object with those keys and ignores its input. Every test in the "
                     "file passes against it.",
         "fix": "Assert on the values: create two records, change one, and compare what comes back with what was sent."},
        {"feature": b["id"], "kind": "beyond_spec", "severity": "major", "origin": "features", "earlier": 0,
         "where": f"{b['tests'][0]}:52; SPEC.md §3: not stated",
         "claim": "The test requires status 422 for an empty title; SPEC.md §3 says validation errors are 400.",
         "evidence": "A product that follows §3 answers 400 and fails `assert r.status_code == 422` at line 52.",
         "fix": "Change line 52 to expect 400."}]
    return [{"n": k, **f} for k, f in enumerate(major + [minor], 1)]


SPEC_MD = """# 团队看板协作应用 · 产品规格（模拟数据）

> 这是开发大屏用的合成规格文本，不是真实运行的产物。

## 1. 范围

一个多人协作的看板应用：看板 → 列表 → 卡片，支持成员、标签、评论、清单、截止日期、搜索与导出，变更通过 WebSocket 实时推送。

## 2. 技术栈

- 后端：Bun + TypeScript，`bun:sqlite`，`Bun.serve`（HTTP + WebSocket）
- 前端：React + Vite，构建产物由后端静态托管

## 3. 接口契约（节选）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/auth/register` | 注册，返回 `{user, token}` |
| POST | `/api/boards` | 创建看板 |
| POST | `/api/boards/:id/lists` | 新建列表 |
| POST | `/api/lists/:id/cards` | 新建卡片 |
| PATCH | `/api/cards/:id/move` | 跨列表移动，`{list_id, position}` |
| GET | `/api/boards/:id/events` | WebSocket，推送 `card.*` / `list.*` 事件 |

错误统一为 `{error: {code, message}}`。
"""
FACTORY_YAML = """stack: Bun + TypeScript, bun:sqlite, React + Vite
setup: bun install && bun run build
start: bun run src/server.ts
health: /api/health
"""
TEST_SOURCE = '''"""{fid} {title} — 黑盒验收（模拟数据）"""
from helpers import api, new_user, unique


def test_{slug}_happy_path():
    user = new_user()
    board = api(user).post("/api/boards", json={{"name": unique("board")}}).json()
    assert board["id"]


def test_{slug}_rejects_bad_input():
    user = new_user()
    r = api(user).post("/api/boards", json={{}})
    assert r.status_code == 422 and r.json()["error"]["code"] == "validation_error"
'''


class SimViews:
    """Drill-down answers for a simulated run, in the shapes the orchestrator returns for real ones (docs/API.md)."""

    def __init__(self, core: Core, sim: Sim) -> None:
        self.core, self.sim = core, sim

    def _state(self):
        return self.core.aggregator.states[self.sim.run_id]

    async def team_table_rows(self, run_id: str, table: str, limit: int) -> dict:
        s = self.sim
        if table == "announce":
            rows = [[n + 1, a["author"], a["body"], a["ts"]] for n, a in enumerate(s.announcements)]
            cols = ["id", "author", "body", "created_at"]
        elif table == "assign":
            rows = [[a, f, "owner"] for a, f in sorted(s.assign.items())]
            cols = ["helper", "feature", "role"]
        elif table == "notes":
            rows = [[n + 1, x["author"], x["feature"], x["body"], x["ts"]] for n, x in enumerate(s.notes)]
            cols = ["id", "author", "feature", "body", "created_at"]
        elif table == "subtasks":
            rows = [[t["id"], t["parent"], t["feature"], t["title"], t["status"], t["owner"], t["done_at"]] for t in s.tasks]
            cols = ["id", "parent", "feature", "title", "status", "owner", "done_at"]
        elif table == "landed":
            rows = [[n + 1, x["agent"], x["feature"], x["commit"], x["ok"], x["ts"]] for n, x in enumerate(s.landed)]
            cols = ["id", "agent", "feature", "commit", "ok", "created_at"]
        else:
            cols, rows = [], []
        return {"columns": cols, "rows": rows[-limit:][::-1], "total": len(rows)}

    async def iterate(self, run_id: str, ins: Instruction) -> int:
        return await self.sim.iterate(ins)

    async def spec_view(self, run_id: str) -> dict:
        rounds = "".join(f"\n## 第 {n} 轮指令\n\n> {brief}\n" for n, brief in enumerate(self.sim.briefs[1:], start=2))
        return {"spec_md": SPEC_MD + rounds, "factory_yaml": FACTORY_YAML, "version": self.sim.version, "commit": "0" * 7 + "5pec"}

    async def feature_detail(self, run_id: str, feature_id: str) -> dict:
        st = self._state()
        f = st.features[feature_id]
        slug = f["tests"][0].split("/")[-1].removesuffix(".py").split("_", 2)[-1]
        history = [{"gate": g["id"], "ts": g["finished_at"], "passing": True} for g in st.gates.values()
                   if feature_id in g["newly_passed"]]
        return {"feature": f, "tests": [{"path": f["tests"][0], "source": TEST_SOURCE.format(fid=f["id"], title=f["title"], slug=slug)}],
                "history": history, "mrs": [m for m in st.mrs.values() if m["title"].startswith(feature_id)]}

    async def mr_detail(self, run_id: str, mr_id: int) -> dict:
        m = self._state().mrs[mr_id]
        rng = random.Random(mr_id)
        paths = rng.sample([f"src/{x}.ts" for x in MODULES] + [f"src/routes/{x}.ts" for x in MODULES] + ["src/db/schema.ts",
                           "web/src/App.tsx", "src/realtime/hub.ts", "README.md"], k=min(m["files"], 12))
        return {"mr": m, "body": f"实现 {m['title']}。\n\n- 接口与校验\n- 实时事件\n- 本地跑过对应验收测试",
                "diffstat": [{"path": p, "insertions": rng.randint(3, 120), "deletions": rng.randint(0, 30)} for p in paths],
                "commits": [{"sha": f"{rng.getrandbits(160):040x}", "title": f"{m['title']} · step {k + 1}", "ts": m["created_at"] - k * 60000}
                            for k in range(rng.randint(1, 4))]}

    async def git_overview(self, run_id: str) -> dict:
        st = self._state()
        commits = list(st.commits)
        graph, parent = [], None
        for c in reversed(commits):
            graph.append({"sha": c["sha"], "parents": [parent] if parent else [], "ts": c["ts"], "author": c["author"],
                          "title": c["title"], "refs": []})
            parent = c["sha"]
        if graph:
            graph[-1]["refs"] = ["main"]
        branches = {}
        for m in st.mrs.values():
            branches[m["branch"]] = {"name": m["branch"], "agent": m["agent"], "head": m["head"],
                                     "ahead": 0 if m["status"] == "merged" else 1 + m["id"] % 4, "behind": m["id"] % 7,
                                     "updated_at": m["updated_at"]}
        return {"main": commits[0]["sha"] if commits else None, "branches": sorted(branches.values(), key=lambda b: -b["updated_at"]),
                "graph": graph[::-1], "path": None}

    async def system_status(self) -> dict:
        from .kirocrew.gateway import WORKER_AGENT, boundary
        from .models import CREW_HAIKU, CREW_OPUS, CREW_SONNET

        s = self.sim.core.settings
        problem = "simulated data: this control plane has opened no Kiro Crew session"
        return {"region": s.region, "public_url": s.public_url,
                "sessions": {"available": False, "gateway": None, "agent": WORKER_AGENT, "open": 0,
                             "models": [CREW_OPUS, CREW_SONNET, CREW_HAIKU], "credit_usd": s.credit_usd, "problem": problem,
                             "monitor_kept": True},
                "database": {"file": "simulated", "ok": True},
                "github": {"owner": s.github_owner, "token_present": False, "login": None},
                "posture": boundary(None)}


_SIM_TASKS: set[asyncio.Task] = set()


async def start_simulation(core: Core, body: SimBody) -> str:
    """A synthetic run (kind = "simulation") played by a task of this process; returns its id."""
    run_id = f"sim-{time.strftime('%m%d-%H%M%S')}"
    sim = Sim(core, run_id, body)
    await core.ledger.run_create(run_id, body.name, BRIEF, sim.config(), kind="simulation", repo="demo/af-kanban-sim")
    core.views[run_id] = SimViews(core, sim)
    task = asyncio.create_task(sim.run(), name=f"sim-{run_id}")
    _SIM_TASKS.add(task)
    task.add_done_callback(_SIM_TASKS.discard)
    return run_id


def build_dev_router(core: Core) -> APIRouter:
    router = APIRouter(prefix="/api/dev", dependencies=[Depends(auth.require_session)])

    @router.post("/sim")
    async def start_sim(body: SimBody) -> dict:
        return {"id": await start_simulation(core, body)}

    return router
