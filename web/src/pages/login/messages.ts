import { registerMessages } from '../../i18n';

registerMessages('login', {
  zh: {
    title: '进入控制室', sub: '一个 lead 加 N 个 helper，每个 agent 一个 Kiro Crew session，只靠 Git 和一个共享数据库，把验收清单一条一条做绿。',
    password: '访问口令', placeholder: '输入口令', submit: '登录', submitting: '登录中…',
    wrong: '口令不对，请再试一次。', tooMany: '尝试次数过多，请稍后再试。', unreachable: '连不上控制面，请确认后端已启动。',
    hint: '口令由部署时的环境变量设定；会话保存在 HttpOnly cookie 中。',
    kiroTitle: '从 Kiro Crew 进入', kiroBody: '这间控制室由 Kiro Crew 负责登录，没有口令：正在请它重新登录；如果一直停在这里，请在 Kiro Crew 里重新打开 Agent Factory 页面。',
  },
  en: {
    title: 'Enter the control room', sub: 'One lead and N helpers, each a Kiro Crew session, coordinate through Git and one shared database to turn an acceptance checklist green.',
    password: 'Access password', placeholder: 'Enter password', submit: 'Sign in', submitting: 'Signing in…',
    wrong: 'Wrong password. Try again.', tooMany: 'Too many attempts. Try again later.', unreachable: 'Cannot reach the control plane. Is the backend running?',
    hint: 'The password is set by the deployment environment; the session lives in an HttpOnly cookie.',
    kiroTitle: 'Opened from Kiro Crew', kiroBody: 'Kiro Crew signs you in to this control room; there is no password. It is being asked to sign you in again — if this page stays, reopen the Agent Factory page in Kiro Crew.',
  },
});
