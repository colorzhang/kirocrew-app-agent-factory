import { registerMessages } from '../../i18n';

registerMessages('mrDrawer', {
  zh: {
    notFound: '没有找到合并请求 !{id}', notFoundHint: '它可能已经不在最近的快照里',
    agent: 'agent', branch: '分支', head: '分支头', merged: '合入提交', gate: '门禁', created: '创建', updated: '更新', pr: 'GitHub PR',
    protected: '触及规格保护路径，先复核再排队', reason: '原因', features: '落地的验收项', noFeatures: '这次合入没有让新的验收项变绿',
    body: '描述', noBody: '没有填写描述', diffstat: '文件改动', files: '{n} 个文件', commits: '提交', noCommits: '没有提交记录',
    more: '另有 {n} 个文件', detailFail: '详情暂不可用', detailFailHint: '描述、逐文件统计和提交列表来自编排器的 Git 仓库：{msg}',
    loading: '正在加载详情…', source: '状态来自运行流（实时）；描述、逐文件统计与提交来自 GET /mrs/:id。', time: '运行时间',
  },
  en: {
    notFound: 'Merge request !{id} not found', notFoundHint: 'It may no longer be in the recent snapshot',
    agent: 'Agent', branch: 'Branch', head: 'Branch head', merged: 'Merge commit', gate: 'Gate', created: 'Created', updated: 'Updated', pr: 'GitHub PR',
    protected: 'Touches spec-owned paths — reviewed before it may queue', reason: 'Reason', features: 'Features landed', noFeatures: 'This merge turned no new feature green',
    body: 'Description', noBody: 'No description', diffstat: 'Files changed', files: '{n} files', commits: 'Commits', noCommits: 'No commits recorded',
    more: '{n} more files', detailFail: 'Details unavailable', detailFailHint: 'Description, per-file stats and commits come from the orchestrator\'s Git repository: {msg}',
    loading: 'Loading details…', source: 'Status comes from the run stream (live); description, per-file stats and commits from GET /mrs/:id.', time: 'run time',
  },
});
