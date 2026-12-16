import { jsx as n, jsxs as o, Fragment as W } from "react/jsx-runtime";
import { useState as f, useRef as y, useCallback as D, useEffect as N } from "react";
import { useAppApi as ee, useAppInfo as te, useTheme as ne, useChatLauncher as re, activeLocale as oe, appWebOriginStatus as ie } from "@kirocrew/app-sdk";
import { PageHeader as ae, Badge as se, Btn as P, Card as x, CardTitle as k } from "@kirocrew/app-sdk/ui";
const ce = "agent-factory-operator", le = "agent-factory:signin", de = "agent-factory:open-session", pe = /^[A-Za-z0-9._-]{1,200}$/, he = 3e3, ue = 3e4, me = 3, L = 1360, ge = {
  en: {
    subtitle: { demo: "Demo mode: simulated runs only", factory: "Factory mode: real runs on AWS" },
    operator: "Ask the operator",
    operatorDraft: "What is the Agent Factory doing right now?",
    newTab: "Open in a tab",
    starting: "Starting the control plane…",
    startingHint: "Its first start installs the Python packages it needs, which takes a minute or two.",
    setup: "Set up the control plane",
    setupHint: (t) => `Config: ${t}. This page checks again every few seconds and opens the control room once everything is in place.`,
    frameError: "The control room did not open",
    retry: "Try again",
    loop: "The control room keeps asking to sign in again.",
    remote: "The control room opens on this machine only",
    remoteHint: (t) => t === "remote-front-door" ? "This dashboard came through a tunnel, a relay or a published address, which has no app origin to frame. Open Kiro Crew on its own machine (http://localhost) to see the control room here." : "This dashboard address cannot frame app pages (IPv6 loopback, or an app name that is not a host name). Open Kiro Crew at http://localhost instead.",
    runs: "Runs"
  },
  zh: {
    subtitle: { demo: "演示模式：只有模拟运行", factory: "工厂模式：在 AWS 上真实运行" },
    operator: "问 Operator",
    operatorDraft: "Agent Factory 现在在做什么？",
    newTab: "在新标签页打开",
    starting: "控制面启动中…",
    startingHint: "第一次启动要先装好它的 Python 依赖，大约一两分钟。",
    setup: "配置控制面",
    setupHint: (t) => `配置文件：${t}。本页每隔几秒重新检查一次，一切就绪后自动打开控制室。`,
    frameError: "控制室没能打开",
    retry: "重试",
    loop: "控制室反复要求重新登录。",
    remote: "控制室只能在本机打开",
    remoteHint: (t) => t === "remote-front-door" ? "这个 Dashboard 是经隧道、中继或公开地址打开的，没有可以内嵌 app 页面的本机来源。请在运行 Kiro Crew 的这台机器上用 http://localhost 打开，就能在这里看到控制室。" : "这个 Dashboard 地址无法内嵌 app 页面（IPv6 回环地址，或 app 名不是合法主机名）。请改用 http://localhost 打开 Kiro Crew。",
    runs: "运行"
  }
};
function R(t) {
  if (t && typeof t == "object" && "status" in t && "body" in t && typeof t.status == "number" && typeof t.body == "string") {
    const p = t.status, m = t.body;
    try {
      const d = JSON.parse(m);
      if (d && typeof d == "object") {
        const v = "detail" in d ? d.detail : "error" in d ? d.error : void 0;
        if (typeof v == "string") return `${p}: ${v}`;
      }
    } catch {
    }
    return m ? `${p}: ${m.slice(0, 300)}` : `HTTP ${p}`;
  }
  return t instanceof Error ? t.message : String(t);
}
function xe() {
  const t = ee(), p = te(), m = ne(), { openChat: d } = re(), v = oe().toLowerCase().startsWith("zh") ? "zh" : "en", i = ge[v], g = `/apps/${p.name}/api`, a = ie(p.name), [s, G] = f(null), [F, j] = f(null), [z, Y] = f(null), [T, w] = f(null), [_, J] = f(null), K = y(null), b = y([]), U = y(m.mode);
  U.current = m.mode;
  const [S, X] = f({ width: 0, height: 0 }), E = y(null), Z = D((e) => {
    var r;
    (r = E.current) == null || r.disconnect(), E.current = null, e && (E.current = new ResizeObserver(([c]) => {
      X({ width: c.contentRect.width, height: c.contentRect.height });
    }), E.current.observe(e));
  }, []), $ = S.width > 0 && S.width < L ? S.width / L : 1;
  N(() => {
    let e = !0, r;
    const c = async () => {
      try {
        const h = await t.get(`${g}/kirocrew/status`);
        if (!e || (G(h), j(null), h.ready)) return;
      } catch (h) {
        if (!e) return;
        j(R(h));
      }
      r = window.setTimeout(c, he);
    };
    return c(), () => {
      e = !1, window.clearTimeout(r);
    };
  }, [t, g]);
  const C = D(async (e) => {
    const { ticket: r } = await t.post(`${g}/kirocrew/ticket`, {});
    return `${a.origin}/kirocrew/enter?${new URLSearchParams({ ticket: r, next: e, theme: U.current })}`;
  }, [t, g, a.origin]), O = D(async (e) => {
    if (!a.origin) return;
    const r = Date.now();
    if (b.current = b.current.filter((c) => r - c < ue), b.current.length >= me) {
      w(i.loop);
      return;
    }
    b.current.push(r);
    try {
      await fetch(new URL("/api/health", a.origin), { mode: "no-cors", cache: "no-store" });
      const c = await C(e);
      w(null), Y(c);
    } catch (c) {
      w(R(c));
    }
  }, [C, a.origin, i.loop]), u = (s == null ? void 0 : s.ready) === !0, A = y(O);
  A.current = O, N(() => {
    u && a.origin && A.current("/");
  }, [u, a.origin]);
  const M = y(d);
  M.current = d, N(() => {
    if (!a.origin) return;
    const e = new URL(a.origin).origin, r = `${p.name}-`, c = (h) => {
      var B;
      if (h.origin !== e || h.source !== ((B = K.current) == null ? void 0 : B.contentWindow)) return;
      const l = h.data;
      if (!(!l || typeof l != "object" || !("type" in l)))
        if (l.type === le) {
          const V = "next" in l && typeof l.next == "string" && l.next.startsWith("/") ? l.next : "/";
          A.current(V);
        } else l.type === de && "key" in l && typeof l.key == "string" && l.key.startsWith(r) && pe.test(l.key) && M.current({ slotKey: l.key });
    };
    return window.addEventListener("message", c), () => window.removeEventListener("message", c);
  }, [a.origin, p.name]), N(() => {
    !u || a.origin || t.get(`${g}/runs`).then(J, (e) => w(R(e)));
  }, [u, a.origin, t, g]);
  const q = async () => {
    const e = window.open("about:blank", "_blank");
    e && (e.opener = null);
    try {
      const r = await C("/");
      e ? e.location.href = r : window.open(r, "_blank", "noopener");
    } catch (r) {
      e == null || e.close(), w(R(r));
    }
  }, H = /* @__PURE__ */ n(
    ae,
    {
      title: "Agent Factory",
      subtitle: u && s ? i.subtitle[s.mode] : void 0,
      actions: /* @__PURE__ */ o("div", { style: { display: "flex", alignItems: "center", gap: 8 }, children: [
        u && s && /* @__PURE__ */ n(se, { variant: s.mode === "factory" ? "aim" : "muted", children: s.mode }),
        /* @__PURE__ */ n(P, { onClick: () => d({ agent: ce, message: i.operatorDraft, autoSend: !1 }), children: i.operator }),
        u && a.origin && /* @__PURE__ */ n(P, { onClick: () => void q(), children: i.newTab })
      ] })
    }
  ), I = { flex: 1, minHeight: 0, display: "flex", flexDirection: "column", gap: 12, padding: "0 24px 24px" }, Q = {
    margin: "6px 0 0",
    padding: "8px 10px",
    borderRadius: 6,
    background: "rgba(127,127,127,.14)",
    whiteSpace: "pre-wrap",
    wordBreak: "break-all",
    fontSize: 12
  };
  return !s || !s.ready ? /* @__PURE__ */ o(W, { children: [
    H,
    /* @__PURE__ */ n("div", { style: I, children: s ? /* @__PURE__ */ o(x, { children: [
      /* @__PURE__ */ n(k, { children: i.setup }),
      /* @__PURE__ */ n("p", { className: "text-sm", children: s.problem }),
      /* @__PURE__ */ n("ol", { style: { margin: "8px 0", paddingLeft: 20 }, children: (s.steps ?? []).map((e, r) => /* @__PURE__ */ o("li", { className: "text-sm", style: { marginTop: 6 }, children: [
        e.text,
        e.command && /* @__PURE__ */ n("pre", { style: Q, children: e.command })
      ] }, r)) }),
      s.config_file && /* @__PURE__ */ n("p", { className: "text-sm text-muted", children: i.setupHint(s.config_file) })
    ] }) : /* @__PURE__ */ o(x, { children: [
      /* @__PURE__ */ n(k, { children: i.starting }),
      /* @__PURE__ */ n("p", { className: "text-sm text-muted", children: i.startingHint }),
      F && /* @__PURE__ */ n("p", { className: "text-sm text-muted", children: F })
    ] }) })
  ] }) : a.origin ? /* @__PURE__ */ o(W, { children: [
    H,
    /* @__PURE__ */ o("div", { style: I, children: [
      T && /* @__PURE__ */ o(x, { children: [
        /* @__PURE__ */ n(k, { children: i.frameError }),
        /* @__PURE__ */ n("p", { className: "text-sm text-muted", children: T }),
        /* @__PURE__ */ n(P, { onClick: () => {
          b.current = [], O("/");
        }, children: i.retry })
      ] }),
      z && /* @__PURE__ */ n(
        "div",
        {
          ref: Z,
          style: {
            flex: 1,
            minHeight: 0,
            position: "relative",
            overflow: "hidden",
            border: "1px solid rgba(127,127,127,.25)",
            borderRadius: 10
          },
          children: /* @__PURE__ */ n(
            "iframe",
            {
              ref: K,
              src: z,
              title: "Agent Factory",
              allow: "clipboard-write",
              style: {
                position: "absolute",
                top: 0,
                left: 0,
                border: 0,
                ...$ < 1 ? {
                  width: L,
                  height: S.height / $,
                  transform: `scale(${$})`,
                  transformOrigin: "0 0"
                } : { width: "100%", height: "100%" }
              }
            }
          )
        }
      )
    ] })
  ] }) : /* @__PURE__ */ o(W, { children: [
    H,
    /* @__PURE__ */ o("div", { style: I, children: [
      /* @__PURE__ */ o(x, { children: [
        /* @__PURE__ */ n(k, { children: i.remote }),
        /* @__PURE__ */ n("p", { className: "text-sm text-muted", children: i.remoteHint(a.reason) })
      ] }),
      _ && _.length > 0 && /* @__PURE__ */ o(x, { children: [
        /* @__PURE__ */ n(k, { children: i.runs }),
        /* @__PURE__ */ n("table", { className: "text-sm", style: { width: "100%", borderCollapse: "collapse", marginTop: 8 }, children: /* @__PURE__ */ n("tbody", { children: _.slice(0, 20).map((e) => /* @__PURE__ */ o("tr", { children: [
          /* @__PURE__ */ o("td", { style: { padding: "4px 8px 4px 0" }, children: [
            e.name,
            e.kind === "simulation" ? " (sim)" : ""
          ] }),
          /* @__PURE__ */ n("td", { style: { padding: "4px 8px" }, children: e.status }),
          /* @__PURE__ */ o("td", { style: { padding: "4px 8px" }, children: [
            e.features_passed,
            "/",
            e.features_total
          ] }),
          /* @__PURE__ */ o("td", { style: { padding: "4px 0 4px 8px", textAlign: "right" }, children: [
            "$",
            e.cost_usd.toFixed(2)
          ] })
        ] }, e.id)) }) })
      ] }),
      T && /* @__PURE__ */ n("p", { className: "text-sm text-muted", children: T })
    ] })
  ] });
}
export {
  xe as default
};
