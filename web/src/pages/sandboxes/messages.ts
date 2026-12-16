import { registerMessages } from '../../i18n';

registerMessages('sandboxes', {
  zh: {
    sub: '每个 agent 一个 Kiro Crew session，在这台机器上自己的工作区里干活',
    replay: '回放 {t}',
    grid: {
      title: '会话网格', empty: '还没有会话', emptyHint: '团队开工后，每个 agent 打开一个 Kiro Crew session',
      opened: '已打开 {n} 个', noSession: '没有会话', idle: '无正在执行的命令', compact: '紧凑模式：悬停看详情，点击开抽屉',
      caption: '会话状态、session key 和打开过的会话数来自 agent 记录。暂停或中止运行时，agent 当前的回合被停下、会话保留（SUSPENDED）；结束运行、停掉或移除 agent 时，它的回合被停下，工厂不再驱动这个会话（TERMINATED）——会话本身留在 Kiro Crew 里，从 agent 抽屉可以打开。',
      captionReplay: '回放：会话状态和打开次数由 vm.state 事件重建，活动来自时间线每分钟采样；session key 是当前的。',
    },
    life: {
      title: '生命周期', running: '打开中', suspended: '已暂停', terminated: '已结束', launched: '累计打开',
      empty: '还没有会话状态变化', emptyHint: '第一个会话打开后出现', loading: '正在加载 vm.state 历史…', historyFail: '历史加载失败，仅显示最近事件',
      launch: '打开', terminate: '结束', now: '现在', none: '没有会话', lanes: '{n} 个 agent',
      caption: '每行一个 agent，色带是它的会话在各时段的状态；来自 vm.state 事件（历史接口 + 实时事件）。没有事件的 agent 用会话打开的时间补一段。',
    },
    iso: {
      title: '会话边界', inPlace: '{a} / {b} 项具备', allOk: '全部具备', missing: '{n} 项不具备', empty: '还没有边界属性', emptyHint: '控制面报告会话边界后，这里列出它具备和不具备的属性',
      loadFail: '系统状态加载失败', simNote: '当前运行是模拟数据：没有真实的会话，这张表描述的是真实运行。',
      diagram: '会话边界示意', session: 'Kiro Crew session', tools: '工具调用', toolsSub: '以你的系统用户运行', workspace: '工作区', workspaceSub: 'git clone · 本机目录',
      monitor: '实时监控', monitorSub: '放行 · 标记 · 拦截', hook: '钩子', hookSub: '每次调用，执行之前',
      internet: '互联网', internetSub: '有网络 · 没有隔离', machine: '本机其他目录', machineSub: '不限制写入位置',
      c1: '一个 agent 一个会话', c1d: '每个 agent 是一个 Kiro Crew session，在自己的工作区目录（一份 git clone）里干活。',
      c2: '每次调用先过钩子', c2d: '工具调用执行之前，钩子先去问实时监控；拿不到裁决，这次调用就被拒绝。',
      c3: '你的用户，有网络', c3d: '工具以操作者本人的系统用户运行，能访问网络：没有网络隔离。',
      c4: '不限制写入位置', c4d: '工作区只是起点，不是围栏：这个用户能写的地方，工具都能写。',
      caption: '左图是会话边界的示意图（不随数据变化）；右侧清单来自 GET /api/system 的 posture。打叉的是这种运行方式不具备的属性（例如没有网络隔离、不限制写入位置），不是故障。',
    },
    kiro: {
      title: 'Kiro Crew', available: '可以打开会话', unavailable: '不能打开会话', noReason: '控制面没有给出原因',
      gateway: '网关地址', agent: 'agent', open: '驱动中的会话', models: '可用模型', modelsCount: '{n} 个', credit: 'credit 单价', creditValue: '1 credit = {usd}',
      queue: 'Kiro Crew 默认同时跑 4 个无人值守的回合，其余的排队等候。',
      loadFail: '系统状态加载失败', loading: '正在加载系统状态…',
      caption: '来自 GET /api/system 的 sessions（每 30 秒刷新）；不随回放变化。credit 单价是一个 Kiro credit 在预算里折算的美元数。',
    },
  },
  en: {
    sub: 'Every agent is one Kiro Crew session, working in its own workspace on this machine',
    replay: 'Replay {t}',
    grid: {
      title: 'Session grid', empty: 'No sessions yet', emptyHint: 'Each agent opens a Kiro Crew session when the team starts',
      opened: '{n} opened', noSession: 'No session', idle: 'No command running', compact: 'Compact mode: hover for details, click for the drawer',
      caption: 'Session state, session key and the number of sessions opened come from the agent record. Pausing or halting the run stops each agent’s current turn and keeps its session (SUSPENDED); stopping the run, or stopping or removing an agent, stops its turn and the factory lets go of the session (TERMINATED) — the session itself stays in Kiro Crew and opens from the agent drawer.',
      captionReplay: 'Replay: session state and the opened count are rebuilt from vm.state events, activity from the per-minute timeline; the session key is the current one.',
    },
    life: {
      title: 'Lifecycle', running: 'Open', suspended: 'Paused', terminated: 'Ended', launched: 'Opened in total',
      empty: 'No session state changes yet', emptyHint: 'Appears when the first session opens', loading: 'Loading vm.state history…', historyFail: 'History failed to load — recent events only',
      launch: 'open', terminate: 'end', now: 'now', none: 'no session', lanes: '{n} agents',
      caption: 'One row per agent; the band is the state of its session over time, from vm.state events (history API + live events). Agents without events get one segment from the time their session opened.',
    },
    iso: {
      title: 'Session boundary', inPlace: '{a} / {b} in place', allOk: 'All in place', missing: '{n} not in place', empty: 'No boundary properties yet', emptyHint: 'Lists what the session boundary has and does not have once the control plane reports it',
      loadFail: 'Failed to load system status', simNote: 'This run is simulated data: it has no real sessions, and this list describes real runs.',
      diagram: 'Session boundary', session: 'Kiro Crew session', tools: 'Tool calls', toolsSub: 'run as your OS user', workspace: 'Workspace', workspaceSub: 'git clone · local directory',
      monitor: 'Real-time monitor', monitorSub: 'allow · flag · block', hook: 'Hook', hookSub: 'every call, before it runs',
      internet: 'Internet', internetSub: 'network · not isolated', machine: 'Rest of this machine', machineSub: 'writes not confined',
      c1: 'One session per agent', c1d: 'Each agent is one Kiro Crew session, working in its own workspace directory (a git clone).',
      c2: 'The hook comes first', c2d: 'Before a tool call runs, the hook asks the real-time monitor; without a verdict the call is refused.',
      c3: 'Your user, with network', c3d: 'Tools run as the operator’s own OS user and can reach the network: there is no network isolation.',
      c4: 'No write confinement', c4d: 'The workspace is where a session starts, not a fence: tools can write wherever this user can.',
      caption: 'The diagram is explanatory (it does not change with data); the checklist is `posture` from GET /api/system. A cross marks a property this way of running does not have (no network isolation, no write confinement, for example), not a fault.',
    },
    kiro: {
      title: 'Kiro Crew', available: 'Can open sessions', unavailable: 'Cannot open sessions', noReason: 'The control plane gave no reason',
      gateway: 'Gateway', agent: 'Agent', open: 'Sessions being driven', models: 'Models', modelsCount: '{n} offered', credit: 'Credit rate', creditValue: '1 credit = {usd}',
      queue: 'Kiro Crew runs 4 unattended turns at once by default; the rest wait in line.',
      loadFail: 'Failed to load system status', loading: 'Loading system status…',
      caption: 'From `sessions` in GET /api/system (refreshed every 30 s); not affected by replay. The credit rate is what one Kiro credit counts as in budgets.',
    },
  },
});
