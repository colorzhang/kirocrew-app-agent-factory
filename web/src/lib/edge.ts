// Where this dashboard is opened from. Behind CloudFront the person signs in with the access password; opened from
// Kiro Crew (an iframe on the Agent Factory app's page, factory/kirocrew) the page signs the frame in, so there is no
// password form and no sign-out — the frame asks its parent for a fresh session instead, and for what only the page
// can do in Kiro Crew: open one of the agents' sessions there.
import { useEffect, useState } from 'react';
import { api, type AuthMe } from '../api/client';

/** The message the Kiro Crew page (ui/src/App.tsx) answers with a fresh sign-in of this frame. */
const SIGN_IN = 'agent-factory:signin';
/** The message the Kiro Crew page answers by opening one of the agents' sessions in Kiro Crew's chat. */
const OPEN_SESSION = 'agent-factory:open-session';

let edgeOnce: Promise<AuthMe['edge']> | null = null;

/** The control plane's edge, asked once per page load (it does not change while the page is open). */
export function controlPlaneEdge(): Promise<AuthMe['edge']> {
  edgeOnce ??= api.me().then((me) => me.edge, (e: unknown) => { edgeOnce = null; throw e; });
  return edgeOnce;
}

/** True once the dashboard knows it is opened from Kiro Crew. */
export function useKiroCrew(): boolean {
  const [kiro, setKiro] = useState(false);
  useEffect(() => {
    let alive = true;
    controlPlaneEdge().then((edge) => { if (alive) setKiro(edge === 'kirocrew'); }, () => {});
    return () => { alive = false; };
  }, []);
  return kiro;
}

/** Ask the Kiro Crew page that frames this dashboard to sign it in again and open `next`. False when not framed. */
export function requestKiroCrewSignIn(next: string): boolean {
  if (window.parent === window) return false;
  window.parent.postMessage({ type: SIGN_IN, next }, '*');
  return true;
}

/** True when this dashboard runs in a frame — on the Kiro Crew page, which answers its messages. */
export function isFramed(): boolean {
  return window.parent !== window;
}

/** Ask the Kiro Crew page that frames this dashboard to open the session `key` in Kiro Crew's chat. False when not framed. */
export function openKiroCrewSession(key: string): boolean {
  if (!isFramed()) return false;
  window.parent.postMessage({ type: OPEN_SESSION, key }, '*');
  return true;
}
