// i18n: every page / layout module keeps its own dictionary and registers it on import.
//
//   registerMessages('swarm', { zh: { title: '蜂群', berth: { idle: '空闲' } }, en: { title: 'Swarm', berth: { idle: 'Idle' } } });
//   const t = useT();  t('swarm.berth.idle');  t('common.units.items', { n: 3 });
//
// Keys are `<namespace>.<dotted path>`; `{name}` placeholders are replaced from `vars`.
import { useCallback } from 'react';
import { useLang, viewStore, type Lang } from '../store/view';

export type MessageTree = { [key: string]: string | MessageTree };
export type TVars = Record<string, string | number>;
export type TFn = (key: string, vars?: TVars) => string;

const dict: Record<Lang, Map<string, string>> = { zh: new Map(), en: new Map() };

function flatten(prefix: string, tree: MessageTree, out: Map<string, string>) {
  for (const k in tree) {
    const v = tree[k]!;
    const key = `${prefix}.${k}`;
    if (typeof v === 'string') out.set(key, v); else flatten(key, v, out);
  }
}

/** Register (or extend) the dictionary of one namespace. Call at module top level. */
export function registerMessages(ns: string, messages: { zh: MessageTree; en: MessageTree }) {
  flatten(ns, messages.zh, dict.zh);
  flatten(ns, messages.en, dict.en);
  if (import.meta.env.DEV) {
    const zh = new Map<string, string>(), en = new Map<string, string>();
    flatten(ns, messages.zh, zh);
    flatten(ns, messages.en, en);
    for (const k of zh.keys()) if (!en.has(k)) console.warn(`[i18n] missing en: ${k}`);
    for (const k of en.keys()) if (!zh.has(k)) console.warn(`[i18n] missing zh: ${k}`);
  }
}

const warned = new Set<string>();

/** Translate outside React (canvas loops, event handlers). Unknown keys fall back to zh, then to the key itself. */
export function translate(key: string, vars?: TVars, lang: Lang = viewStore.get().lang): string {
  let s = dict[lang].get(key) ?? dict.zh.get(key);
  if (s === undefined) {
    if (import.meta.env.DEV && !warned.has(key)) { warned.add(key); console.warn(`[i18n] unknown key: ${key}`); }
    return key;
  }
  if (vars) s = s.replace(/\{(\w+)\}/g, (m, name: string) => (name in vars ? String(vars[name]) : m));
  return s;
}

/** True when `key` is registered (use for optional labels such as status names coming from the server). */
export function hasMessage(key: string): boolean {
  return dict.zh.has(key) || dict.en.has(key);
}

/** `t(key, fallback)` variant: translate when registered, otherwise return `fallback` (server-provided enums). */
export function translateOr(key: string, fallback: string, vars?: TVars): string {
  return hasMessage(key) ? translate(key, vars) : fallback;
}

/** Hook: returns `t`, whose identity changes with the language so memoised children re-render. */
export function useT(): TFn {
  const lang = useLang();
  return useCallback<TFn>((key, vars) => translate(key, vars, lang), [lang]);
}

export { useLang };
export type { Lang };
