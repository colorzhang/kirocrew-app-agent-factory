// Task tree (DASHBOARD.md §3.3.3): the team's own to-do list as a radial tree that grows while they write it.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { hierarchy, tree } from 'd3-hierarchy';
import type { Activity, Feature, Task } from '../../api/types';
import { CanvasStage, type StageFrame } from '../../components/CanvasStage';
import { EmptyState } from '../../components/EmptyState';
import { AgentChip } from '../../components/Chips';
import { Stat } from '../../components/Stat';
import { FloatingTip, Tooltip } from '../../components/Tooltip';
import { translate, useT } from '../../i18n';
import { fmtInt, fmtPct, fmtRunTime } from '../../lib/format';
import { getLiveT, getRunState, useLens, useLiveT, useRunStore } from '../../store/run';
import { sampleAt } from '../../store/timeline';
import { getViewT, openDrawer, useViewT } from '../../store/view';
import { mixColor, type ThemeColors } from '../../theme/colors';
import { buildTree, statusAt, taskTimes, visibleCount, type TreeShape } from './treeModel';
import s from './coordination.module.css';

export const TREE_HEIGHT = 620;
const BUCKETS = 10;
const FLASH_MS = 1500;
const BULK = 40;          // more new nodes than this in one update is a load, not news: no flash
const TWO_PI = Math.PI * 2;
const MAX_LABELS = 120;  // feature ids around the rim stay legible up to about this many
const RECENT = 5;
const ANIMATE_MAX = 1200; // nodes; above this, layout changes snap instead of tweening

interface TNode {
  key: string;
  kind: TreeShape['kind'];
  id: string;
  index: number;
  parent: TNode | null;
  depth: number;
  /** Current and target polar position (radius 0..1). */
  a: number; r: number; ta: number; tr: number;
  /** performance.now() when it appeared (0 = no flash pending). */
  born: number;
  /** Last drawn position and radius, for hit-testing. */
  x: number; y: number; size: number;
  /** Per-frame style: -1 hidden · 0 open · 1 claimed · 2 blocked · 3 feature · 4 feature passing · 5 root · 10+ done bucket. */
  style: number;
}

export interface TreeHit { kind: TNode['kind']; id: string; x: number; y: number }

/** Completion colors run from run start to "now", rounded up to 10 minutes so they do not creep every frame. */
function colorDomain(liveT: number): number {
  return Math.max(600, Math.ceil(liveT / 600) * 600);
}

class TreeRenderer {
  private nodes = new Map<string, TNode>();
  private list: TNode[] = [];
  private tasksSrc: readonly Task[] | null = null;
  private featuresSrc: readonly Feature[] | null = null;
  private visible = -1;
  private height = 1;
  private featureCount = 0;
  private palette: string[] = [];
  private first = true;
  /** The settled picture (guides, links, nodes, labels), re-rasterised only when something in it changes. */
  private layer: HTMLCanvasElement | null = null;
  private cx = 0;
  private cy = 0;
  private R = 1;
  private rootLabel = '';
  hover: TNode | null = null;
  /** Last pointer position over the canvas, and who to tell when the node under it changes because the tree moved. */
  pointer: { x: number; y: number } | null = null;
  onHover: ((node: TNode | null) => void) | null = null;

  /** Rebuild the layout when the visible set of tasks changed. Returns true when it did. */
  private sync(tasks: readonly Task[], features: readonly Feature[], featureById: ReadonlyMap<string, Feature>, cutoff: number | null, now: number): boolean {
    const visible = visibleCount(tasks, cutoff);
    if (tasks === this.tasksSrc && features === this.featuresSrc && visible === this.visible) return false;
    this.tasksSrc = tasks;
    this.featuresSrc = features;
    this.visible = visible;

    const { root: shape } = buildTree(tasks, featureById, cutoff, 1);
    const root = hierarchy(shape);
    tree<TreeShape>().size([TWO_PI, 1]).separation((a, b) => (a.parent === b.parent ? 1 : 2) / Math.max(1, a.depth))(root);
    this.height = Math.max(1, root.height);
    this.featureCount = shape.children.length;
    const fresh: TNode[] = [];
    const list: TNode[] = [];
    const seen = new Set<string>();
    // each() walks breadth-first, so a node's parent already has its state when the node is reached
    root.each((n) => {
      const d = n.data;
      const parent = n.parent ? this.nodes.get(n.parent.data.key) ?? null : null;
      let node = this.nodes.get(d.key);
      if (!node) {
        node = {
          key: d.key, kind: d.kind, id: d.id, index: d.index, parent, depth: n.depth,
          a: parent && parent.kind !== 'root' ? parent.a : n.x ?? 0, r: parent ? parent.r : 0, ta: 0, tr: 0,
          born: 0, x: 0, y: 0, size: 0, style: -1,
        };
        this.nodes.set(d.key, node);
        fresh.push(node);
      }
      node.parent = parent;
      node.depth = n.depth;
      node.index = d.index;
      node.ta = n.x ?? 0;
      node.tr = n.depth === 0 ? 0 : Math.pow(n.depth / this.height, 0.82);
      seen.add(d.key);
      list.push(node);
    });
    for (const key of this.nodes.keys()) if (!seen.has(key)) this.nodes.delete(key);
    if (this.hover && !seen.has(this.hover.key)) {
      this.hover = null;
      this.onHover?.(null);
    }
    if (!this.first && fresh.length <= BULK) for (const node of fresh) node.born = now;
    this.first = false;
    this.list = list;
    return true;
  }

  private link(ctx: CanvasRenderingContext2D, n: TNode) {
    const p = n.parent!;
    if (p.kind === 'root') { ctx.moveTo(p.x, p.y); ctx.lineTo(n.x, n.y); return; }
    const { cx, cy, R } = this;
    const rm = ((p.r + n.r) / 2) * R;
    const pa = p.a - Math.PI / 2, na = n.a - Math.PI / 2;
    ctx.moveTo(p.x, p.y);
    ctx.bezierCurveTo(cx + Math.cos(pa) * rm, cy + Math.sin(pa) * rm, cx + Math.cos(na) * rm, cy + Math.sin(na) * rm, n.x, n.y);
  }

  /** Everything that only changes with the data: ring guides, links, nodes, the product, feature ids. */
  private paint(ctx: CanvasRenderingContext2D, c: ThemeColors) {
    const { list, cx, cy, R } = this;
    ctx.strokeStyle = c.line;
    ctx.lineWidth = 1;
    ctx.setLineDash([2, 5]);
    ctx.beginPath();
    for (let d = 1; d <= this.height; d++) {
      const r = Math.pow(d / this.height, 0.82) * R;
      ctx.moveTo(cx + r, cy);
      ctx.arc(cx, cy, r, 0, TWO_PI);
    }
    ctx.stroke();
    ctx.setLineDash([]);

    // links: neutral first, then links into finished tasks in their completion color
    ctx.lineWidth = 1;
    ctx.strokeStyle = c.line2;
    ctx.beginPath();
    for (const n of list) if (n.parent && n.style >= 0 && n.style < 10) this.link(ctx, n);
    ctx.stroke();
    ctx.globalAlpha = 0.6;
    for (let b = 0; b < BUCKETS; b++) {
      let any = false;
      for (const n of list) {
        if (n.style !== 10 + b || !n.parent) continue;
        if (!any) { ctx.beginPath(); any = true; }
        this.link(ctx, n);
      }
      if (any) { ctx.strokeStyle = this.palette[b]!; ctx.stroke(); }
    }
    ctx.globalAlpha = 1;

    // nodes, one path per style
    const dots = (style: number, fill: string | null, stroke: string | null, lineWidth = 1.2) => {
      let any = false;
      for (const n of list) {
        if (n.style !== style) continue;
        if (!any) { ctx.beginPath(); any = true; }
        if (n.kind === 'feature') ctx.rect(n.x - n.size, n.y - n.size, n.size * 2, n.size * 2);
        else { ctx.moveTo(n.x + n.size, n.y); ctx.arc(n.x, n.y, n.size, 0, TWO_PI); }
      }
      if (!any) return;
      if (fill) { ctx.fillStyle = fill; ctx.fill(); }
      if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lineWidth; ctx.stroke(); }
    };
    dots(0, c.faint, null);
    dots(1, c.muted, null);
    dots(2, c.surface, c.bad, 1.5);
    dots(3, c.surface, c.ink2);
    dots(4, c.ok, null);
    for (let b = 0; b < BUCKETS; b++) dots(10 + b, this.palette[b]!, null);

    // the product at the centre
    const rootNode = list[0]!;
    ctx.beginPath();
    ctx.arc(rootNode.x, rootNode.y, 6, 0, TWO_PI);
    ctx.fillStyle = c.accent;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(rootNode.x, rootNode.y, 10.5, 0, TWO_PI);
    ctx.strokeStyle = c.accent;
    ctx.globalAlpha = 0.45;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.globalAlpha = 1;
    this.label(ctx, c, translate('coordination.tree.root'), rootNode.x, rootNode.y + 25);

    // feature ids around the rim, each at the middle of its own wedge
    if (this.featureCount <= MAX_LABELS) {
      ctx.font = `10px ${c.mono}`;
      ctx.textBaseline = 'middle';
      for (const n of list) {
        if (n.kind !== 'feature') continue;
        const ang = n.a - Math.PI / 2;
        const flip = Math.cos(ang) < 0;
        ctx.save();
        ctx.translate(cx + Math.cos(ang) * (R + 10), cy + Math.sin(ang) * (R + 10));
        ctx.rotate(flip ? ang + Math.PI : ang);
        ctx.textAlign = flip ? 'right' : 'left';
        ctx.fillStyle = n.style === 4 ? c.ok : c.muted;
        ctx.fillText(n.id || translate('coordination.tree.unfiled'), 0, 0);
        ctx.restore();
      }
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
    }
  }

  draw(f: StageFrame) {
    const { ctx, colors: c, now } = f;
    const st = getRunState();
    const viewT = getViewT();
    const sample = viewT == null ? null : sampleAt(viewT);
    const tasks = st.lens.tasks;
    let dirty = this.sync(tasks, st.features, st.featureById, viewT, now) || f.resized || f.themeChanged || !this.layer;
    const rootLabel = translate('coordination.tree.root');
    if (rootLabel !== this.rootLabel) { this.rootLabel = rootLabel; dirty = true; } // language switch: the layer holds text
    if (f.themeChanged || this.palette.length === 0) {
      this.palette = Array.from({ length: BUCKETS }, (_, i) => mixColor(c.warn, c.bad, i / (BUCKETS - 1)));
    }
    const list = this.list;
    if (list.length <= 1) return;

    const cx = (this.cx = f.width / 2), cy = (this.cy = f.height / 2);
    const R = (this.R = Math.max(40, Math.min(f.width, f.height) / 2 - (this.featureCount <= MAX_LABELS ? 42 : 16)));
    const times = taskTimes(tasks);
    const domain = colorDomain(getLiveT());
    const count = list.length;
    const scale = count > 1500 ? 0.6 : count > 600 ? 0.8 : 1;
    // Tweening means repainting every link each frame: fine for hundreds of tasks, too slow for thousands — those snap.
    const k = f.reducedMotion || count > ANIMATE_MAX ? 1 : 1 - Math.exp(-f.dt / 170);

    // ---- positions and style; anything that moved or changed look invalidates the cached layer
    let moved = false;
    for (const n of list) {
      const da = n.ta - n.a, dr = n.tr - n.r;
      if (da !== 0 || dr !== 0) {
        n.a = Math.abs(da) < 1e-4 ? n.ta : n.a + da * k;
        n.r = Math.abs(dr) < 1e-4 ? n.tr : n.r + dr * k;
        moved = true;
      }
      const ang = n.a - Math.PI / 2;
      n.x = cx + Math.cos(ang) * n.r * R;
      n.y = cy + Math.sin(ang) * n.r * R;
      let style: number;
      if (n.kind === 'root') {
        style = 5;
        n.size = 6;
      } else if (n.kind === 'feature') {
        const feature = st.featureById.get(n.id);
        style = feature?.passing && (viewT == null || (feature.passed_t ?? Infinity) <= viewT) ? 4 : 3;
        n.size = 3.6 * scale;
      } else {
        const task = tasks[n.index];
        if (!task) {
          style = -1;
        } else {
          const doneT = times.done[n.index]!;
          const status = statusAt(task, doneT, viewT);
          n.size = (n.depth <= 2 ? 3.4 : 2.8) * scale + (status === 'claimed' ? 0.6 : 0);
          // Completion time picks the color: early = --warn, late = --bad. No timestamp → middle of the scale.
          style = status === 'done'
            ? 10 + (Number.isNaN(doneT) ? BUCKETS >> 1 : Math.max(0, Math.min(BUCKETS - 1, Math.floor((doneT / domain) * BUCKETS))))
            : status === 'claimed' ? 1 : status === 'blocked' ? 2 : 0;
        }
      }
      if (style !== n.style) { n.style = style; dirty = true; }
    }
    if (moved) {
      dirty = true;
      // The tree re-flowed under a resting pointer: the hovered node may have slid away.
      const under = this.pointer ? this.hit(this.pointer.x, this.pointer.y) : null;
      if (under !== this.hover) {
        this.hover = under;
        this.onHover?.(under);
      }
    }

    // ---- settled picture: repaint off-screen only when needed, then blit
    const layer = (this.layer ??= document.createElement('canvas'));
    const lw = Math.round(f.width * f.dpr), lh = Math.round(f.height * f.dpr);
    if (layer.width !== lw || layer.height !== lh) { layer.width = lw; layer.height = lh; dirty = true; }
    if (dirty) {
      const lctx = layer.getContext('2d')!;
      lctx.setTransform(f.dpr, 0, 0, f.dpr, 0, 0);
      lctx.clearRect(0, 0, f.width, f.height);
      this.paint(lctx, c);
    }
    ctx.drawImage(layer, 0, 0, f.width, f.height);

    // ---- live overlay
    // hovered node: its path back to the product
    const hover = this.hover;
    if (hover) {
      ctx.strokeStyle = c.ink2;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      for (let n: TNode | null = hover; n?.parent; n = n.parent) this.link(ctx, n);
      ctx.stroke();
    }

    // claimed: the owner's current activity as a dot in the middle
    const byActivity = new Map<Activity, TNode[]>();
    for (const n of list) {
      if (n.style !== 1) continue;
      const owner = tasks[n.index]?.owner;
      if (!owner) continue;
      const activity = sample ? sample.activityOf(owner) : st.agentById.get(owner)?.activity ?? 'off';
      let arr = byActivity.get(activity);
      if (!arr) byActivity.set(activity, (arr = []));
      arr.push(n);
    }
    for (const [activity, arr] of byActivity) {
      ctx.beginPath();
      for (const n of arr) { const r = n.size * 0.58; ctx.moveTo(n.x + r, n.y); ctx.arc(n.x, n.y, r, 0, TWO_PI); }
      ctx.fillStyle = c.act[activity];
      ctx.fill();
    }

    // newly written tasks flash once
    if (!f.reducedMotion) {
      for (const n of list) {
        if (!n.born) continue;
        const p = (now - n.born) / FLASH_MS;
        if (p >= 1) { n.born = 0; continue; }
        const e = 1 - Math.pow(1 - p, 3);
        ctx.globalAlpha = 1 - p;
        ctx.beginPath();
        ctx.arc(n.x, n.y, n.size + 1, 0, TWO_PI);
        ctx.fillStyle = c.ink;
        ctx.fill();
        ctx.beginPath();
        ctx.arc(n.x, n.y, n.size + 2 + 14 * e, 0, TWO_PI);
        ctx.strokeStyle = c.accent;
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    }

    if (hover && hover.style >= 0) {
      ctx.beginPath();
      ctx.arc(hover.x, hover.y, hover.size + 4, 0, TWO_PI);
      ctx.strokeStyle = c.ink;
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
  }

  private label(ctx: CanvasRenderingContext2D, c: ThemeColors, text: string, x: number, y: number) {
    ctx.font = `600 11px ${c.serif}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = c.surface;
    ctx.lineWidth = 4;
    ctx.strokeText(text, x, y);
    ctx.fillStyle = c.accent;
    ctx.fillText(text, x, y);
    ctx.textAlign = 'left';
  }

  hit(x: number, y: number): TNode | null {
    let best: TNode | null = null, bestD = 100;
    for (const n of this.list) {
      if (n.style < 0) continue;
      const d = (n.x - x) ** 2 + (n.y - y) ** 2;
      if (d < bestD) { bestD = d; best = n; }
    }
    return best;
  }
}

function TreeTip({ hit }: { hit: TreeHit }) {
  const t = useT();
  const st = getRunState();
  const viewT = getViewT();
  if (hit.kind === 'root') {
    return (
      <div className={s.tip}>
        <div className={s.tipHead}><b>{t('coordination.tree.root')}</b></div>
        <div className={s.tipBody}>{st.run?.name}</div>
      </div>
    );
  }
  if (hit.kind === 'feature') {
    const feature = st.featureById.get(hit.id);
    let n = 0, d = 0;
    const times = taskTimes(st.lens.tasks);
    st.lens.tasks.forEach((task, i) => {
      if ((task.feature ?? '') !== hit.id || task.status === 'dropped' || (viewT != null && times.created[i]! > viewT)) return;
      n++;
      if (statusAt(task, times.done[i]!, viewT) === 'done') d++;
    });
    return (
      <div className={s.tip}>
        <div className={s.tipHead}>
          <b className="mono">{hit.id || t('coordination.tree.unfiled')}</b>
          {feature && <span className="muted">{t(`common.feature.${feature.passing ? 'passing' : 'failing'}`)}</span>}
        </div>
        {feature && <div className={s.tipBody}>{feature.title}</div>}
        <div className={s.tipRow}>{t('coordination.tree.tipTasks', { n, d })}</div>
        {feature && <div className={s.tipHint}>{t('coordination.tree.tipClickFeature')}</div>}
      </div>
    );
  }
  const index = st.lens.tasks.findIndex((x) => x.id === hit.id);
  const task = st.lens.tasks[index];
  if (!task) return null;
  const times = taskTimes(st.lens.tasks);
  const status = statusAt(task, times.done[index]!, viewT);
  const created = times.created[index]!, done = times.done[index]!;
  return (
    <div className={s.tip}>
      <div className={s.tipHead}>
        <b className="mono">{task.id}</b>
        <span className={s[`st_${status}`]}>{t(`common.taskStatus.${status}`)}</span>
      </div>
      <div className={s.tipBody}>{task.title}</div>
      <dl className={s.tipGrid}>
        <dt>{t('coordination.tree.tipOwner')}</dt>
        <dd className="mono">{task.owner ?? <span className="muted">{t('coordination.tree.tipNoOwner')}</span>}</dd>
        {task.feature && <><dt>{t('coordination.tree.tipFeature')}</dt><dd className="mono">{task.feature}</dd></>}
        {!Number.isNaN(created) && <><dt>{t('coordination.tree.tipCreatedAt')}</dt><dd className="mono">{fmtRunTime(created)}</dd></>}
        {status === 'done' && !Number.isNaN(done) && <><dt>{t('coordination.tree.tipDoneAt')}</dt><dd className="mono">{fmtRunTime(done)}</dd></>}
      </dl>
      {task.owner && <div className={s.tipHint}>{t('coordination.tree.tipClickAgent', { id: task.owner })}</div>}
    </div>
  );
}

function TreeSide() {
  const t = useT();
  const lens = useLens();
  const viewT = useViewT();
  const liveT = useLiveT(15_000);
  const maxHours = useRunStore((st) => st.run?.config.max_hours ?? 0);
  // One bar per hour of the run's time limit (so bars keep their width as the run goes on), at least the hours elapsed.
  const hours = Math.max(Math.ceil(liveT / 3600), maxHours > 0 && maxHours <= 24 ? Math.ceil(maxHours) : 8, 1);
  const liveHours = colorDomain(liveT) / 3600;
  const stats = useMemo(() => buildTree(lens.tasks, getRunState().featureById, viewT, hours).stats, [lens.tasks, viewT, hours]);
  const recent = useMemo(() => {
    const times = taskTimes(lens.tasks);
    return lens.tasks
      .map((task, i) => ({ task, created: times.created[i]!, status: statusAt(task, times.done[i]!, viewT) }))
      .filter((x) => x.task.status !== 'dropped' && !Number.isNaN(x.created) && (viewT == null || x.created <= viewT))
      .sort((a, b) => b.created - a.created)
      .slice(0, RECENT);
  }, [lens.tasks, viewT]);
  const max = Math.max(1, ...stats.perHour);
  const anyDone = stats.perHour.some((n) => n > 0);
  // Same early → late ramp as the tree: a bar shows the colors its hour spans.
  const ramp = (hour: number) => `color-mix(in srgb, var(--bad) ${Math.round(Math.min(1, hour / liveHours) * 100)}%, var(--warn))`;
  return (
    <aside className={s.treeSide}>
      <div className={s.treeStats}>
        <Stat label={t('coordination.tree.written')} value={stats.written} />
        <Stat label={t('coordination.tree.claimed')} value={stats.claimed} sub={t('coordination.tree.claimedSub')} />
        <Stat
          label={t('coordination.tree.done')} value={stats.done} tone="accent"
          sub={t('coordination.tree.doneSub', { p: stats.written ? fmtPct(stats.done / stats.written) : '–' })}
        />
        <Stat label={t('coordination.tree.depth')} value={stats.depth} sub={t('coordination.tree.depthSub')} />
      </div>

      <div className={s.treeBlock}>
        <div className="label">{t('coordination.tree.perHour')}</div>
        {anyDone ? (
          <>
            <div className={s.hist}>
              {stats.perHour.map((n, h) => (
                <Tooltip key={h} content={t('coordination.tree.hourTip', { n: h + 1, c: fmtInt(n) })}>
                  <span className={s.histCol}>
                    {stats.perHour.length <= 12 && <em>{n > 0 ? fmtInt(n) : ''}</em>}
                    <i style={{ height: `${(n / max) * 100}%`, background: `linear-gradient(90deg, ${ramp(h)}, ${ramp(h + 1)})` }} />
                  </span>
                </Tooltip>
              ))}
            </div>
            {stats.perHour.length > 1 && (
              <div className={s.histAxis}><span>{t('common.units.h', { n: 1 })}</span><span>{t('common.units.h', { n: stats.perHour.length })}</span></div>
            )}
          </>
        ) : <div className={s.histEmpty}>{t('coordination.tree.perHourEmpty')}</div>}
      </div>

      {recent.length > 0 && (
        <div className={s.treeBlock}>
          <div className="label">{t('coordination.tree.recent')}</div>
          <ul className={s.recent}>
            {recent.map(({ task, created, status }) => (
              <li key={task.id} title={task.title}>
                <i className={s[`dot_${status}`]} />
                <span className="truncate">{task.title}</span>
                {task.owner ? <AgentChip id={task.owner} size="sm" dot={false} /> : <span className={s.recentTime}>{fmtRunTime(created)}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}

      <ul className={s.treeLegend}>
        <li><i className={s.lgOpen} />{t('coordination.tree.legendOpen')}</li>
        <li><i className={s.lgClaimed} />{t('coordination.tree.legendClaimed')}</li>
        <li>
          <span className={s.lgRamp} />
          <span>{t('coordination.tree.legendDone')}<span className={s.lgRampEnds}>{t('coordination.tree.early')} → {t('coordination.tree.late')}</span></span>
        </li>
        <li><i className={s.lgBlocked} />{t('coordination.tree.legendBlocked')}</li>
        <li><i className={s.lgFeature} />{t('coordination.tree.legendFeature')}</li>
      </ul>
    </aside>
  );
}

export function TaskTree() {
  const t = useT();
  const lens = useLens();
  const renderer = useMemo(() => new TreeRenderer(), []);
  const [tip, setTip] = useState<TreeHit | null>(null);

  const canvas = useRef<HTMLCanvasElement | null>(null);
  const show = useCallback((node: TNode | null) => {
    const el = canvas.current;
    if (!el) return;
    const task = node?.kind === 'task' ? getRunState().lens.tasks[node.index] : undefined;
    el.style.cursor = task?.owner || (node?.kind === 'feature' && node.id) ? 'pointer' : 'default';
    if (!node) { setTip(null); return; }
    const r = el.getBoundingClientRect();
    setTip({ kind: node.kind, id: node.id, x: r.left + node.x, y: r.top + node.y - node.size });
  }, []);
  useEffect(() => {
    renderer.onHover = show;
    return () => { renderer.onHover = null; };
  }, [renderer, show]);

  const move = (e: React.PointerEvent<HTMLCanvasElement>) => {
    canvas.current = e.currentTarget;
    renderer.pointer = { x: e.nativeEvent.offsetX, y: e.nativeEvent.offsetY };
    const node = renderer.hit(renderer.pointer.x, renderer.pointer.y);
    if (node === renderer.hover) return;
    renderer.hover = node;
    show(node);
  };
  const leave = () => {
    renderer.pointer = null;
    renderer.hover = null;
    setTip(null);
  };
  const click = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const node = renderer.hit(e.nativeEvent.offsetX, e.nativeEvent.offsetY);
    if (!node) return;
    if (node.kind === 'feature' && node.id) openDrawer('feature', node.id);
    const owner = node.kind === 'task' ? getRunState().lens.tasks[node.index]?.owner : null;
    if (owner) openDrawer('agent', owner);
  };

  if (lens.tasks.length === 0) {
    return lens.ok
      ? <EmptyState title={t('coordination.tree.empty')} hint={t('coordination.tree.emptyHint')} />
      : <EmptyState title={t('coordination.tree.emptyLens')} hint={t('coordination.tree.emptyLensHint')} />;
  }
  return (
    <div className={s.treeBox}>
      <div className={s.treeWrap}>
        <div className={s.treeCanvas}>
          <CanvasStage
            draw={(f) => renderer.draw(f)} height={TREE_HEIGHT}
            onPointerMove={move} onPointerLeave={leave} onClick={click}
            role="img" aria-label={t('coordination.tree.title')}
          />
          <FloatingTip x={tip?.x ?? null} y={tip?.y ?? null}>{tip ? <TreeTip hit={tip} /> : null}</FloatingTip>
        </div>
        <TreeSide />
      </div>
    </div>
  );
}
