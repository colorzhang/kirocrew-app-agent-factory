import { registerMessages } from '../../i18n';

registerMessages('gateDrawer', {
  zh: {
    notFound: '没有找到门禁 #{id}', loading: '正在加载门禁详情…', duration: '耗时', elapsed: '已跑', started: '开始', tip: '被测提交', base: '基线',
    mrs: '合并请求', noMrs: '这次门禁不含合并请求（main 复检）', passed: '通过', results: '验收项结果', resultsRunning: '门禁还在跑，结束后出现逐项结果',
    noResults: '没有逐项结果', pass: '通过', fail: '未通过', newly: '新通过', regress: '回退', unknown: '未测',
    newlyList: '新通过的验收项', regressList: '回退的验收项', log: '门禁日志', noLog: '没有日志', detailFail: '详情暂不可用',
    source: '来自 GET /gates/:id：results 为每个验收项在这次门禁里的通过情况；时长按运行时间计。', time: '运行时间',
  },
  en: {
    notFound: 'Gate #{id} not found', loading: 'Loading gate details…', duration: 'Duration', elapsed: 'Elapsed', started: 'Started', tip: 'Tested commit', base: 'Base',
    mrs: 'Merge requests', noMrs: 'No merge requests in this gate (main re-check)', passed: 'Passing', results: 'Feature results', resultsRunning: 'The gate is still running — per-feature results appear when it finishes',
    noResults: 'No per-feature results', pass: 'pass', fail: 'fail', newly: 'newly passed', regress: 'regressed', unknown: 'not run',
    newlyList: 'Newly passing features', regressList: 'Regressed features', log: 'Gate log', noLog: 'No log', detailFail: 'Details unavailable',
    source: 'From GET /gates/:id: `results` is each feature\'s outcome in this gate; durations are in run time.', time: 'run time',
  },
});
