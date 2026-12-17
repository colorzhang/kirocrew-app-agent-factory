// The guide in Chinese: what is said (one caption a line), what the cards read, what is typed into the control room,
// and the control room's own labels that the storyboard finds its way by. The terms are the control room's and
// README.zh-CN.md's: lead, helper, planner and agent stay as they are, a feature is a 验收项, the spec is the 规格.
export default {
  lang: 'zh',
  title: 'Kiro Crew 上的 Agent Factory：使用指南',
  voice: {
    provider: 'polly', engine: 'neural', id: 'Zhiyu', region: 'us-west-2',
    rate: '110%',     // at her own pace the guide does not fit its two and a half minutes
    lexicon: {},
  },
  say: { id: 'Tingting', rate: 180 },     // the macOS voice of --voice say

  chapters: {
    intro: { title: '它是什么' },
    setup: { title: '安装', tag: '安装' },
    create: { title: '新建运行', tag: '第 1 步 · 新建运行' },
    spec: { title: '批准规格', tag: '第 2 步 · 批准规格' },
    watch: { title: '看团队干活', tag: '第 3 步 · 看团队干活' },
    control: { title: '保持掌控', tag: '第 4 步 · 保持掌控' },
    iterate: { title: '迭代', tag: '第 5 步 · 迭代' },
    result: { title: '结果' },
  },

  // as the control room writes them (web/src/**/messages.ts, `zh`)
  ui: {
    play: '播放', speed: '回放倍速', end: '回到结尾',
    menu: '运行控制', pause: '暂停全队', stop: '结束运行', send: '发送新指令',
    checklist: '验收清单', review: '对抗评审', hold: '需人工批准',
    topology: '工厂拓扑', flow: '读写流', pipeline: '合并流水线',
    monitor: '实时监控', flagged: '被标记的调用', budget: '预算',
  },

  scenes: {
    title: {
      cues: ['这是 Agent Factory，一个跑在 Kiro Crew 里的 AI 软件开发工厂。'],
      card: {
        brand: '跑在 Kiro Crew 里',
        eyebrow: '使用指南 · 2.5 分钟',
        headline: '从一句话需求<br>到全绿的 <em class="m">main</em>',
        sub: '一个 planner、一轮对抗评审、一个 lead 加最多 15 个 helper：<br>每个 agent 一个自己的 Kiro Crew 会话。',
        foot: '<b>示例运行</b>agentic-crm-swa · 93 条验收项 · 2 轮 · $29.77',
        acts: ['思考', '改文件', '构建', 'Git', '数据库'],
      },
    },
    how: {
      cues: [
        '你给它一句话需求，planner 把它写成规格和黑盒验收测试。',
        '对抗评审专挑这份规格的毛病，再由你来批准。',
        '然后，一个 lead 带着最多十五个 helper，每个 agent 一个 Kiro Crew 会话，一直做到 main 分支上的测试全部通过。',
      ],
      card: {
        eyebrow: '它怎么运转',
        headline: '一句话需求进去，测过的软件出来。',
        stations: [
          { name: '需求', text: '一句话：要造什么。', extra: '“做一个带 AI agent 的 CRM……”' },
          // nine characters to a line: the breaks are set where a phrase ends
          { name: 'planner', text: '写出 SPEC.md<br>和黑盒验收测试。' },
          { name: '对抗评审', text: '专挑规格的毛病：<br>测试太弱、遗漏、<br>自相矛盾。' },
          { name: '你', text: '批准规格。<br>此前团队不开工。' },
          { name: '团队', text: '1 个 lead + 最多<br>15 个 helper，<br>一人一个<br>Kiro Crew 会话。' },
          { name: '合并作业', text: '每个合并请求<br>都在新检出里评分。' },
          { name: 'main', text: '验收测试全部通过，<br>才算完成。' },
        ],
        belt: '<b>下一轮</b>再发一条指令：团队在现有 main 之上继续',
      },
    },
    install: {
      cues: [
        '先从本地检出安装 app，再到 Kiro Crew 的应用库里启用。',
        '默认是 demo 模式：只有回放和模拟运行，不花钱。',
        '真实运行要切到 factory 模式，agent 要花 Kiro credits。',
      ],
      card: {
        eyebrow: '安装',
        headline: '先装上 app，再选模式。',
        shell: 'agent-factory — zsh',
        where: '在 KIRO CREW 里',
        crumb: 'Dashboard <s>›</s> Apps <s>›</s> Library <s>›</s> <b>Agent Factory</b> <em>Enable</em>',
        modes: [
          { name: 'demo', tag: '默认', text: '大屏、已结束运行的回放和模拟运行，不花钱。' },
          { name: 'factory', text: '真实运行：agent 花 Kiro credits，监控和规格评审调 Amazon Bedrock。' },
        ],
      },
      // the terminal's comments: under the install command, and under the switch to factory mode
      notes: ['# 构建 web/ 和 ui/，然后 kirocrew app install <这份检出>', '# 改了配置之后，重启控制面才生效'],
    },
    create: {
      cues: [
        '第一步，新建运行：填个名称，写一句话需求。',
        '这个例子要做一个带 AI agent 的 CRM。',
        '再设好团队规模、模型、预算和时长上限。',
        '也可以让 Operator 在对话里替你开。',
      ],
      name: 'agentic-crm',
      brief: '给一家云计算公司做一个带 AI agent 的 CRM：客户、线索、销售管道和仪表盘。',
    },
    checklist: {
      cues: ['第二步，批准规格：验收清单就是团队的评分标准。'],
    },
    review: {
      cues: [
        '对抗评审发现阻断问题，退回改了一次。',
        '你批准了，团队才开工。',
      ],
      spot: '等你批准',
    },
    overview: {
      cues: [
        '第三步，看团队干活。',
        '每个会话都经同一个网关访问模型、代码仓库和共享数据库。',
        '旁边是验收通过数、合并请求，还有成本。',
        '拖动时间轴，回放任意时刻。',
      ],
    },
    swarm: {
      cues: [
        '在蜂群这一页，每个点是一个 agent，停在它正在做的验收项旁边。',
        '在 main 分支上通过的验收项会亮起来。',
      ],
    },
    coord: {
      cues: ['agent 之间只靠 Git，和 lead 自己设计的表来协调。'],
      spot: '团队自建的表',
    },
    code: {
      cues: ['只有合并作业能移动 main 分支，每个合并请求先在新检出里评分。'],
    },
    safety: {
      cues: [
        '第四步，保持掌控：agent 没有沙箱，每个工具调用执行前都先过实时监控。',
        '被标记和拦截的调用列在这里，点一条就能看那个 agent 的对话。',
      ],
      spot: '每个工具调用',
    },
    control: {
      cues: ['你随时可以给 lead 留言、暂停或结束运行，预算到上限就熔断。'],
    },
    rounds: {
      cues: [
        '第五步，迭代：验收项全部通过之后，再发一条新指令。',
        '下一轮在同一个仓库、团队数据库和全部历史之上继续。',
      ],
      instruction: '加上深色主题，并让每个列表页都能导出 CSV。',
    },
    result: {
      cues: ['这个例子里，九十三条验收项只花了约三十美元。测试看不出好不好看，成品要你亲自过目。'],
      card: {
        eyebrow: '结果 · agentic-crm-swa',
        headline: '93 条验收项，在 main 上全部通过。',
        shots: [
          { src: 'home.png', name: '首页仪表盘' },
          { src: 'pipeline.png', name: '销售管道' },
          { src: 'agents.png', name: 'agent 运行控制台' },
        ],
        facts: [['1 + 15', 'lead + helper'], ['2', '轮'], ['51', '合入的合并请求'], ['1 小时 36 分', '团队用时'], ['$29.77', '模型成本']],
      },
    },
    end: {
      cues: ['先用 demo 模式试试，再开始你的第一次运行。'],
      card: {
        brand: '跑在 Kiro Crew 里',
        headline: '先用 demo 模式试一试，<br>再开始你的第一次运行。',
        command: 'scripts/kirocrew-app.sh install',
        docs: '<b>文档</b>README.md · docs/ARCHITECTURE.md · docs/API.md · docs/DASHBOARD.md',
      },
    },
  },
};
