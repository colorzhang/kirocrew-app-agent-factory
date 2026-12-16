// The guide's storyboard: what is on screen while each line is said, and what the pointer and the camera do meanwhile.
// It is the same in every language; what is said, typed and written on the cards comes from words.<lang>.mjs.
//
// The example is one real run from the demo package (`scripts/kirocrew-app.sh pack demo`): agentic-crm-swa, an agentic
// CRM built in two rounds by one lead and fifteen helpers. The dashboard scenes replay it in the control room; the
// figures the cards quote are that run's own (its Runs card, Economics and Code pages).
//
// A scene: its narration is the words' `cues`, one caption each (`top` lists the ones shown at the top of the picture);
// `play(d)` acts while the scene is recorded, keyed to the cues (`d.cue(i)`); `prep(d)` gets the page ready before the
// recording starts. `card` scenes are drawn by lib/cards.mjs.
import { endCard, howCard, installCard, resultCard, titleCard } from './lib/cards.mjs';

export const RUN = 'agentic-crm-swa-12112254';
export const LENGTH = 150;      // seconds
// files of the run's repository (at main) that the result card shows
export const ASSETS = {
  'home.png': 'guide/screenshots/02-home-dashboard.png',
  'pipeline.png': 'guide/screenshots/08-pipeline-kanban.png',
  'agents.png': 'guide/screenshots/21-agent-run-console.png',
};
export const CHAPTERS = ['intro', 'setup', 'create', 'spec', 'watch', 'control', 'iterate', 'result'];

/** The scenes in the words of one language `t` (words.<lang>.mjs), and `setup(d)`, run once before the first of them. */
export function storyboard(t) {
  const { lang, ui } = t, w = t.scenes;

  // ---------------------------------------------------------------- the control room

  const nav = (id) => `nav[aria-label="pages"] a[href$="/${id}"]`;
  const card = (title) => `main section:has(> header h2:has-text("${title}"))`;
  const DOCK = {
    play: `footer button[aria-label="${ui.play}"]`,
    speed: `footer button[aria-label^="${ui.speed}"]`,
    scrubber: 'canvas[role="slider"]',
    end: `footer button:has-text("${ui.end}"):not([disabled])`,
  };

  /** Sign in to the stand-alone control plane (as a Kiro Crew app the gateway does this). */
  async function setup(d) {
    const { page, env } = d;
    await page.goto(`${env.base}/login`);
    await page.fill('input[type="password"]', env.password);
    await page.click('button[type="submit"]');
    await page.waitForURL((u) => !u.pathname.startsWith('/login'));
  }

  /** Open page `id` of the run: through the nav rail when the control room is already up (the replay cursor and
   *  speed live in the page), by address otherwise. */
  async function visit(d, id) {
    const { page, env } = d, home = `${env.base}/r/${RUN}/`;
    if (!page.url().startsWith(home)) await page.goto(home + id);
    else {
      await page.keyboard.press('Escape');        // a drawer, a menu or a dialog the last scene left open
      if (!new URL(page.url()).pathname.endsWith(`/${id}`)) await page.click(nav(id));
    }
    await page.waitForURL((u) => u.pathname.endsWith(`/${id}`) && !u.search);
    await page.waitForSelector('main h1');
    await page.evaluate(() => { document.getElementById('main').scrollTop = 0; });    // the pages share one scroller
    await d.sleep(1.5);                           // the page's chunk, its data, the first paint of its canvases
  }

  /** The run as it ended. */
  async function atEnd(d) {
    const end = d.page.locator(DOCK.end);
    if (await end.count()) await end.click();
  }

  /** Replay from minute `min` of the run at `speed` minutes a second. */
  async function replay(d, min, speed) {
    const { page } = d, button = page.locator(DOCK.speed);
    for (let i = 0; i < 5 && (await button.innerText()).trim() !== `${speed}×`; i++) await button.click();
    await page.focus(DOCK.scrubber);
    await page.keyboard.press('Home');
    for (let i = 0; i < min; i++) await page.keyboard.press('ArrowRight');
    if (await page.locator(DOCK.play).count()) await page.click(DOCK.play);
  }

  // ---------------------------------------------------------------- the scenes

  const scenes = [
    {
      id: 'title', chapter: 'intro', fade: 0.4, lead: 1.0, tail: 0.5,
      card: () => titleCard(w.title.card, lang),
      async play(d) {
        await d.step(0);
        await d.at(0.3);
        await d.step(1);
        await d.at(1.1);
        await d.step(2);
      },
    },
    {
      id: 'how', chapter: 'intro', fade: 0.3,
      card: () => howCard(w.how.card, lang),
      async play(d) {
        await d.step(0);
        await d.cue(0, 0.2);
        await d.step(1);
        await d.during(0, 0.42);
        await d.step(2);
        await d.cue(1, 0.2);
        await d.step(3);
        await d.during(1, 0.66);
        await d.step(4);
        await d.cue(2, 0.3);
        await d.step(5);
        await d.during(2, 0.68);
        await d.step(6);
        await d.during(2, 0.84);
        await d.step(7);
        await d.cue(2, d.plan.cues[2].end - d.plan.cues[2].start + 0.1);
        await d.step(8);
      },
    },
    {
      id: 'install', chapter: 'setup', fade: 0.3, tail: 0.7,
      card: () => installCard(w.install.card, lang),
      async play(d) {
        const { page } = d, [built, restart] = w.install.notes;
        await d.step(0);
        await d.cue(0, 0.5);
        await page.evaluate(() => window.type('scripts/kirocrew-app.sh install'));
        await page.evaluate((note) => window.note(note), built);
        await d.during(0, 0.6);
        await d.step(1);
        await d.cue(1, 0.2);
        await d.step(2);
        await d.cue(2, 0.2);
        await d.step(3);
        await page.evaluate(() => window.type('kirocrew app config agent-factory set mode factory'));
        await d.sleep(0.25);
        await page.evaluate(() => window.type('kirocrew app disable agent-factory'));
        await page.evaluate(() => window.type('kirocrew app enable agent-factory'));
        await page.evaluate((note) => window.note(note), restart);
      },
    },
    {
      id: 'create', chapter: 'create', tail: 0.6, top: [3],     // the run cards are in the lower half
      async prep(d) {
        await d.page.goto(`${d.env.base}/runs`);
        await d.page.waitForSelector(`[data-run="${RUN}"]`);
        await d.sleep(1);
        await d.park({ x: 640, y: 400 });
      },
      async play(d) {
        const number = (i) => `form input[type="number"] >> nth=${i}`;
        await d.cue(0, 0.6);
        await d.zoom(['input[name="name"]', number(2)], { pad: 44 });
        await d.click('input[name="name"]', { at: [0.3, 0.5] });
        await d.type(w.create.name, { over: 0.8 });
        await d.click('textarea[name="brief"]', { at: [0.3, 0.3] });
        await d.type(w.create.brief, { over: 3.6 });
        await d.cue(2, -0.2);
        await d.zoom([number(0), 'form fieldset >> nth=0'], { pad: 40 });
        await d.retype(number(0), '15', { over: 0.3 });
        const model = (i) => `form fieldset >> nth=0 >> :is(select, input) >> nth=${i}`;   // a list where a gateway offers models
        await d.moveTo(model(0), { at: [0.5, 0.6] });
        await d.moveTo(model(1), { at: [0.5, 0.6], dur: 0.5 });
        await d.retype(number(1), '250', { over: 0.4 });
        await d.retype(number(2), '4', { over: 0.1 });
        await d.cue(3, 0);
        await d.zoom(null);
        await d.exit(`[data-run="${RUN}"]`, { at: [0.5, 0.45], dur: 1.1 });     // the run the rest of the guide follows
      },
    },
    {
      id: 'checklist', chapter: 'spec',
      async prep(d) {
        await visit(d, 'spec');
        await atEnd(d);
        await d.page.locator(card(ui.checklist)).evaluate((e) => { document.getElementById('main').scrollTop = e.getBoundingClientRect().top - 68; });
        await d.sleep(0.6);
        await d.park({ x: 470, y: 420 });
      },
      async play(d) {
        await d.at(0.4);
        await d.zoom({ x: 96, y: 100, width: 980, height: 551 }, { pad: 0, dur: 1.2 });
        await d.cue(0, 1.6);
        await d.wheel(520, { dur: Math.min(3.6, d.plan.dur - d.now() - 0.3) });
      },
    },
    {
      id: 'review', chapter: 'spec', tail: 0.8,
      async prep(d) {
        await visit(d, 'spec');
        await d.park({ x: 470, y: 420 });
      },
      async play(d) {
        const look = 'article[data-review] >> nth=0', pill = `${look} >> header >> text=${ui.hold}`;
        const box = await d.box(card(ui.review));
        await d.at(0.3);
        await d.zoom({ ...box, height: 330 }, { pad: 14 });
        await d.moveTo(`${look} >> header`, { at: [0.55, 1.6], dur: 0.9 });
        await d.cue(1, -0.2);
        await d.moveTo(pill, { at: [0.5, 1.5] });
        await d.spot(pill, { label: w.review.spot });
        await d.at(d.plan.dur - 0.5);
        await d.unspot();
      },
    },
    {
      id: 'overview', chapter: 'watch', top: [3],
      async prep(d) {
        await visit(d, 'overview');
        await atEnd(d);
        const speed = d.page.locator(DOCK.speed);
        for (let i = 0; i < 5 && (await speed.innerText()).trim() !== '1×'; i++) await speed.click();
        await d.park({ x: 620, y: 420 });
      },
      async play(d) {
        await d.cue(0, 0.1);
        await d.click(DOCK.play);                     // a finished run replays from its start
        await d.click(DOCK.speed, { dur: 0.3 });
        await d.sleep(0.2);
        await d.click(DOCK.speed, { dur: 0.1 });      // 1 -> 2 -> 4 minutes a second
        await d.cue(1, -0.1);
        await d.zoom(card(ui.topology), { pad: 8 });
        await d.moveTo({ x: 520, y: 420 }, { dur: 0.9 });
        await d.cue(2, -0.2);
        const numbers = `${card(ui.topology)} + div`;
        await d.zoom(numbers, { pad: 10 });
        await d.moveTo(`${numbers} >> section >> nth=0`, { at: [0.5, 0.6], dur: 0.9 });
        await d.cue(3, -0.5);
        await d.zoom(null, { dur: 0.6 });
        await d.moveTo(DOCK.scrubber, { at: [0.3, 0.45] });
        await d.drag([await d.point(DOCK.scrubber, [0.62, 0.45]), await d.point(DOCK.scrubber, [0.16, 0.45])], { dur: 0.8 });
        await d.exit(nav('swarm'));
      },
    },
    {
      id: 'swarm', chapter: 'watch',
      async prep(d) {
        await visit(d, 'swarm');
        await replay(d, 3, 4);
        await d.park(nav('swarm'));
      },
      async play(d) {
        await d.at(0.2);
        await d.zoom('main canvas >> nth=0', { pad: 6, dur: 1 });
        await d.moveTo({ x: 590, y: 300 }, { dur: 1.1 });
        await d.at(d.plan.dur - 1.5);
        await d.zoom(null, { dur: 0.6 });
        await d.exit(nav('coordination'));
      },
    },
    {
      id: 'coord', chapter: 'watch',
      async prep(d) {
        await visit(d, 'coordination');
        await replay(d, 9, 2);
        await d.park(nav('coordination'));
      },
      async play(d) {
        const flow = await d.box(card(ui.flow));
        await d.at(0.2);
        await d.zoom({ x: flow.x + 40, y: flow.y + 40, width: flow.width - 80, height: flow.height - 150 }, { pad: 0, dur: 1 });
        await d.moveTo({ x: flow.x + flow.width / 2, y: flow.y + 265 }, { dur: 1 });
        await d.during(0, 0.5);
        await d.spot({ x: flow.x + 70, y: flow.y + 205, width: flow.width - 140, height: 130 }, { label: w.coord.spot });
        await d.at(d.plan.dur - 1.3);
        await d.unspot();
        await d.zoom(null, { dur: 0.6 });
        await d.exit(nav('git'));
      },
    },
    {
      id: 'code', chapter: 'watch',
      async prep(d) {
        await visit(d, 'git');
        await replay(d, 21, 2);
        await d.park(nav('git'));
      },
      async play(d) {
        const lanes = card(ui.pipeline);
        await d.at(0.2);
        await d.zoom(lanes, { pad: 0, dur: 1 });
        await d.moveTo(lanes, { at: [0.5, 0.45], dur: 1 });
        await d.during(0, 0.55);
        await d.moveTo(lanes, { at: [0.86, 0.4], dur: 0.9 });
        await d.exit(nav('safety'));
      },
    },
    {
      id: 'safety', chapter: 'control', tail: 1.2,
      async prep(d) {
        await visit(d, 'safety');
        await atEnd(d);
        await d.park(nav('safety'));
      },
      async play(d) {
        const monitor = `main section:has(> header h3:has-text("${ui.monitor}"))`, flagged = card(ui.flagged), row = `${flagged} tbody tr >> nth=1`;
        await d.during(0, 0.3);
        await d.moveTo(monitor, { at: [0.5, 0.42] });
        await d.spot(monitor, { label: w.safety.spot, pad: 0 });
        await d.cue(1, -0.5);
        await d.unspot();
        await d.wheel((await d.box(flagged)).y - 170, { dur: 1.2 });      // the flagged calls, up under the top bar
        await d.moveTo(row, { at: [0.3, 0.5] });
        await d.during(1, 0.5);
        await d.click(row, { at: [0.3, 0.5] });
        await d.page.waitForSelector('[data-drawer="agent"]');
        await d.sleep(0.5);
        const drawer = await d.box('[data-drawer="agent"]');
        await d.zoom({ x: drawer.x, y: drawer.y + drawer.height - 405, width: drawer.width, height: 405 }, { pad: 0, dur: 0.9 });
        await d.moveTo({ x: drawer.x + 200, y: drawer.y + drawer.height - 150 }, { dur: 0.8 });
      },
    },
    {
      id: 'control', chapter: 'control', tail: 0.5,
      async prep(d) {
        await visit(d, 'economics');
        await atEnd(d);
        await d.park({ x: 760, y: 330 });
      },
      async play(d) {
        const budget = await d.box(card(ui.budget));
        await d.cue(0, 0.1);
        await d.click(`button[aria-label="${ui.menu}"]`);
        await d.zoom(['[role="menu"]', { ...budget, height: 170 }], { pad: 26 });
        await d.moveTo(`[role="menu"] >> text=${ui.pause}`, { at: [0.4, 0.5] });
        await d.during(0, 0.42);
        await d.moveTo(`[role="menu"] >> text=${ui.stop}`, { at: [0.4, 0.5] });
        await d.during(0, 0.68);
        await d.moveTo({ x: budget.x + 230, y: budget.y + 100 }, { dur: 0.8 });
      },
    },
    {
      id: 'rounds', chapter: 'iterate', tail: 0.9,
      async prep(d) {
        await visit(d, 'iterations');
        await atEnd(d);
        await d.park({ x: 480, y: 640 });           // under the rings: over them a cell's tooltip comes up
      },
      async play(d) {
        await d.during(0, 0.4);
        await d.click(`main button:has-text("${ui.send}")`);
        await d.page.waitForSelector('[role="dialog"] textarea');
        await d.zoom('[role="dialog"]', { pad: 10 });
        await d.click('[role="dialog"] textarea', { at: [0.3, 0.3] });
        await d.type(w.rounds.instruction, { over: 2.2 });
        await d.cue(1, 1.2);
        await d.moveTo('[data-action="iterate"]', { dur: 0.9 });    // not pressed: the demo package starts no rounds
      },
    },
    {
      id: 'result', chapter: 'result', fade: 0.3, tail: 0.6,
      card: () => resultCard(w.result.card, lang),
      async play(d) {
        await d.step(0);
        await d.at(0.4);
        await d.step(1);
        await d.at(1.1);
        await d.step(2);
        await d.at(1.8);
        await d.step(3);
      },
    },
    {
      id: 'end', chapter: 'result', fade: 0.4, tail: 1.4,
      card: () => endCard(w.end.card, lang),
      async play(d) {
        await d.step(0);
        await d.at(0.9);
        await d.step(1);
      },
    },
  ];

  return { setup, scenes: scenes.map((s) => ({ ...s, cues: w[s.id].cues.map((text, i) => ({ text, top: !!s.top?.includes(i) })) })) };
}
