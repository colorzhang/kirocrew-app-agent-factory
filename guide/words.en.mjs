// The guide in English: what is said (one caption a line), what the cards read, what is typed into the control room,
// and the control room's own labels that the storyboard finds its way by.
export default {
  lang: 'en',
  title: 'Agent Factory on Kiro Crew: a usage guide',
  voice: {
    provider: 'polly', engine: 'generative', id: 'Matthew', region: 'us-west-2',
    // Kiro as in "keer-oh"; and "demo" by its sounds: read as written, the generative voice garbles "demo mode"
    lexicon: { Kiro: 'Keero', demo: '/ˈdɛmoʊ/' },
  },
  say: { id: 'Samantha', rate: 185 },     // the macOS voice of --voice say

  chapters: {
    intro: { title: 'What it is' },
    setup: { title: 'Set up', tag: 'Set up' },
    create: { title: 'Create a run', tag: 'Step 1 · Create a run' },
    spec: { title: 'Approve the spec', tag: 'Step 2 · Approve the spec' },
    watch: { title: 'Watch the team', tag: 'Step 3 · Watch the team' },
    control: { title: 'Stay in control', tag: 'Step 4 · Stay in control' },
    iterate: { title: 'Iterate', tag: 'Step 5 · Iterate' },
    result: { title: 'The result' },
  },

  // as the control room writes them (web/src/**/messages.ts, `en`)
  ui: {
    play: 'Play', speed: 'Replay speed', end: 'Jump to end',
    menu: 'Run controls', pause: 'Pause the team', stop: 'Stop the run', send: 'Send a new instruction',
    checklist: 'Acceptance checklist', review: 'Adversarial review', hold: 'needs a human approval',
    topology: 'Factory topology', flow: 'Read / write flow', pipeline: 'Merge pipeline',
    monitor: 'Real-time monitor', flagged: 'Flagged calls', budget: 'Budget',
  },

  scenes: {
    title: {
      cues: ['This is Agent Factory: an AI software factory that runs inside Kiro Crew.'],
      card: {
        brand: 'on Kiro Crew',
        eyebrow: 'Usage guide · 2.5 minutes',
        headline: 'From a one-line brief<br>to a green <em class="m">main</em>.',
        sub: 'A planner, an adversarial reviewer, one lead and up to 15 helpers:<br>every agent a Kiro Crew session of its own.',
        foot: '<b>DEMO RUN</b>agentic-crm-swa · 93 acceptance features · 2 rounds · $29.77',
        acts: ['think', 'edit', 'build', 'git', 'sql'],
      },
    },
    how: {
      cues: [
        'You give it a one-line brief. A planner turns it into a spec and black-box acceptance tests.',
        'An adversarial reviewer attacks that spec, and you approve it.',
        'Then one lead and up to fifteen helpers, each in its own Kiro Crew session, build until every test passes on main.',
      ],
      card: {
        eyebrow: 'How it works',
        headline: 'One brief in. Tested software out.',
        stations: [
          { name: 'Brief', text: 'One line: what to build.', extra: '“Build an agentic CRM…”' },
          { name: 'Planner', text: 'Writes SPEC.md and black-box acceptance tests.' },
          { name: 'Reviewer', text: 'Attacks the spec: weak tests, gaps, contradictions.' },
          { name: 'You', text: 'Approve the spec. Nothing is built before that.' },
          { name: 'Team', text: '1 lead + up to 15 helpers, a Kiro Crew session each.' },
          { name: 'Merge job', text: 'Grades every merge request in a fresh checkout.' },
          { name: 'main', text: 'Done when every acceptance test passes.' },
        ],
        belt: '<b>NEXT ROUND</b>Send another instruction: the team continues on top of main',
      },
    },
    install: {
      cues: [
        "To set it up, install the app from your checkout, and enable it in Kiro Crew's app library.",
        'It starts in demo mode: replays and simulations, free of charge.',
        'For real runs, switch to factory mode. Agents then spend Kiro credits.',
      ],
      card: {
        eyebrow: 'Set up',
        headline: 'Install the app, then pick a mode.',
        shell: 'agent-factory — zsh',
        where: 'IN KIRO CREW',
        crumb: 'Dashboard <s>›</s> Apps <s>›</s> Library <s>›</s> <b>Agent Factory</b> <em>Enable</em>',
        modes: [
          { name: 'demo', tag: 'default', text: 'The dashboard, replays of finished runs and simulated runs. Nothing is spent.' },
          { name: 'factory', text: 'Real runs. The agents, the monitors and the spec review all run in Kiro Crew, on Kiro credits.' },
        ],
      },
      // the terminal's comments: under the install command, and under the switch to factory mode
      notes: ['# builds web/ and ui/, then: kirocrew app install <this checkout>', '# a changed config takes a restart of the control plane'],
    },
    create: {
      cues: [
        'Step one: create a run. Give it a short name and a brief.',
        'Our demo asks for an agentic CRM.',
        'Set the team size, the models, a hard budget and a time limit.',
        'Or ask the Operator agent to do all this from chat.',
      ],
      name: 'agentic-crm',
      brief: 'An agentic CRM for a cloud company: accounts, leads, a deal pipeline, dashboards and AI agents.',
    },
    checklist: {
      cues: ['Step two: approve the spec. This checklist is what the team will be graded on.'],
    },
    review: {
      cues: [
        'The reviewer found blockers and sent it back once.',
        'Nothing is built until you approve.',
      ],
      spot: 'waits for you',
    },
    overview: {
      cues: [
        'Step three: watch the team work.',
        'Every session reaches models, Git and the shared database through one gateway.',
        'The numbers beside it track tests passed, merge requests and cost.',
        'Drag the timeline to replay any moment.',
      ],
    },
    swarm: {
      cues: [
        'In the swarm, each dot is an agent, parked at the feature it is working on.',
        'Features fill in as they pass on main.',
      ],
    },
    coord: {
      cues: ['Agents coordinate only through Git, and through tables the lead designed.'],
      spot: "the team's own tables",
    },
    code: {
      cues: ['Only the merge job moves main, after grading each merge request in a fresh checkout.'],
    },
    safety: {
      cues: [
        'Step four: stay in control. There is no sandbox, so a monitor checks every tool call before it runs.',
        "Flagged and blocked calls show up here. Click one to read that agent's conversation.",
      ],
      spot: 'every tool call',
    },
    control: {
      cues: ['You can message the lead, pause or stop at any time, and a hard budget caps the spend.'],
    },
    rounds: {
      cues: [
        'Step five: iterate. When everything is green, send a new instruction.',
        'The next round builds on the same repository, team database and history.',
      ],
      instruction: 'Add a dark theme, and CSV export on every list view.',
    },
    result: {
      cues: ['Here, ninety-three features for about thirty dollars. Tests cannot judge looks, so review the result yourself.'],
      card: {
        eyebrow: 'The result · agentic-crm-swa',
        headline: '93 of 93 acceptance features green on main.',
        shots: [
          { src: 'home.png', name: 'HOME DASHBOARD' },
          { src: 'pipeline.png', name: 'SALES PIPELINE' },
          { src: 'agents.png', name: 'AGENT RUN CONSOLE' },
        ],
        facts: [['1 + 15', 'lead + helpers'], ['2', 'rounds'], ['51', 'merge requests merged'], ['1 h 36 min', 'team time'], ['$29.77', 'model cost']],
      },
    },
    end: {
      cues: ['Start in demo mode, then launch your first run.'],
      card: {
        brand: 'on Kiro Crew',
        headline: 'Start in demo mode.<br>Then launch your first run.',
        command: 'scripts/kirocrew-app.sh install',
        docs: '<b>DOCS</b>README.md · docs/ARCHITECTURE.md · docs/API.md · docs/DASHBOARD.md',
      },
    },
  },
};
