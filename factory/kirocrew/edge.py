"""Kiro Crew's side of the door: what the gateway signs, and the sessions the framed dashboard gets from it.

As a Kiro Crew app the control plane is the app's backend, bound to loopback, and two ways reach it:

  the API proxy     /apps/agent-factory/api/<path> -> /api/<path>. The gateway strips cookies and Authorization, signs
                    each request with the app's secret (X-KiroCrew-Proxy-V2 over method, target and body, with a
                    single-use nonce) and — the manifest sets backend.signedPrincipal — adds a signed claim naming who
                    it authenticated: the dashboard owner (the app's page) or an agent's tool call (/api/agent-tools).
  the web origin    http://agent-factory.apps.localhost:<dashboard port>, relayed unsigned with the app's own cookies.
                    The dashboard runs there, in an iframe on the app's page.

The page asks for a ticket through the proxy (owner only); the frame trades it for the ordinary session cookie at
/kirocrew/enter (routes.py). The frame is cross-site to the page, so that cookie is SameSite=None, which means SameSite
no longer keeps other pages out: every state-changing request that rides it must come from the dashboard's own origin
(`same_origin`).

Formats are Kiro Crew's App Kit contract (docs/app-kit/api-reference.md, "Reverse Proxy Authentication").
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import secrets as pysecrets
import time

from fastapi import Request

SECRET_ENV = "KIROCREW_PROXY_SECRET"
SKEW_S = 60          # a signature or claim older (or newer) than this is refused
TICKET_S = 120       # a ticket is good for one entry this long after the page asked for it

OWNER = "owner-session"   # the dashboard owner, signed in to Kiro Crew
AGENT_TOOL = "agent-tool"  # a tool call from an agent session (or a cron) through the gateway
INVALID = "invalid"        # signature headers that do not verify
_KINDS = frozenset({OWNER, AGENT_TOOL, "app-token", "none"})
_CLAIM_KEYS = frozenset({"version", "kind", "ownerId", "issuedAt", "requestId"})
_HEX = frozenset("0123456789abcdef")
_UNSET = object()
_PROCESS_KEY = pysecrets.token_bytes(32)


class ReplayCache:
    """Ids accepted inside their freshness window. A repeat is refused, and so is a new id while the cache is full:
    evicting a live id would make its request replayable."""

    def __init__(self, max_entries: int = 4096) -> None:
        self._max = max_entries
        self._seen: dict[str, float] = {}

    def accept(self, key: str, expires_at: float, now: float) -> bool:
        for k in [k for k, exp in self._seen.items() if exp < now]:
            del self._seen[k]
        if key in self._seen or len(self._seen) >= self._max:
            return False
        self._seen[key] = expires_at
        return True


_nonces, _claims, _tickets = ReplayCache(), ReplayCache(), ReplayCache()


def secret() -> str:
    """The app's proxy secret, which the gateway hands its backend at spawn (and to no one else)."""
    return os.environ.get(SECRET_ENV, "")


def _hex32(value: object) -> bool:
    return isinstance(value, str) and len(value) == 32 and set(value) <= _HEX


def _mac(key: bytes, message: str) -> str:
    return hmac.new(key, message.encode(), hashlib.sha256).hexdigest()


def _same(expected: str, given: str) -> bool:
    # bytes, not str: compare_digest raises on a str holding non-ASCII, and the header is the caller's text
    return hmac.compare_digest(expected.encode("utf-8", "surrogatepass"), given.encode("utf-8", "surrogatepass"))


def raw_target(request: Request) -> str:
    """The request-target exactly as it came off the wire (percent-encoded path and query): the bytes the gateway
    signed. Rebuilding it from the decoded path would differ as soon as the query holds a space or non-ASCII. (Some
    ASGI servers put the query in raw_path too; the path is what precedes it.)"""
    raw = (request.scope.get("raw_path") or request.scope["path"].encode()).split(b"?", 1)[0]
    query = request.scope.get("query_string") or b""
    return raw.decode("latin-1") + ("?" + query.decode("latin-1") if query else "")


def verify_request(signature: str, nonce: str, *, method: str, target: str, body: bytes, key: str, now: float,
                   nonces: ReplayCache) -> bool:
    """X-KiroCrew-Proxy-V2 (`<ts>:<hmac>`) with its X-KiroCrew-Proxy-Nonce: the gateway forwarded this exact request,
    and this is the first time it arrives."""
    if not key or not signature or not _hex32(nonce):
        return False
    ts_text, _, mac = signature.partition(":")
    if not (ts_text.isascii() and ts_text.isdigit()) or len(ts_text) > 12 or not mac:
        return False
    ts = int(ts_text)
    if not now - SKEW_S <= ts <= now + SKEW_S:
        return False
    body_hash = hashlib.sha256(body).hexdigest()
    if not _same(_mac(key.encode(), f"v2:{ts_text}:{nonce}:{method}:{target}:{body_hash}"), mac):
        return False
    return nonces.accept(nonce, ts + SKEW_S, now)


def verify_principal(header: str, *, method: str, target: str, body: bytes, key: str, now: float,
                     ids: ReplayCache) -> str | None:
    """X-KiroCrew-Principal (`<base64url canonical JSON>.<hmac>`): the kind of caller the gateway authenticated for
    this exact request, or None."""
    if not key or not header or "." not in header or len(header) > 4096:
        return None
    encoded, _, mac = header.rpartition(".")
    try:
        claim = json.loads(base64.b64decode(encoded + "=" * (-len(encoded) % 4), altchars=b"-_", validate=True))
    except (ValueError, UnicodeError):
        return None
    if not isinstance(claim, dict) or set(claim) != _CLAIM_KEYS or claim["version"] != 1:
        return None
    kind, owner, issued, request_id = claim["kind"], claim["ownerId"], claim["issuedAt"], claim["requestId"]
    if not isinstance(kind, str) or kind not in _KINDS or not isinstance(owner, str) or (kind == OWNER) != bool(owner):
        return None
    if isinstance(issued, bool) or not isinstance(issued, int) or not now - SKEW_S <= issued <= now + SKEW_S:
        return None
    if not _hex32(request_id):
        return None
    message = "\n".join(("kirocrew-proxy-principal-v1", str(issued), method, target, hashlib.sha256(body).hexdigest(),
                         encoded))
    if not _same(_mac(key.encode(), message), mac):
        return None
    return kind if ids.accept(request_id, issued + SKEW_S, now) else None


async def principal(request: Request) -> str | None:
    """Who the gateway vouches for on this request: OWNER, AGENT_TOOL, "app-token" or "none" (signed, but for nobody
    in particular); INVALID when it carries signature headers that do not verify; None when it is not one the API
    proxy signed (the web origin, or any other local caller). Nonces are single-use, so the answer is kept on the
    request and asked for as often as needed."""
    known = getattr(request.state, "kirocrew_principal", _UNSET)
    if known is not _UNSET:
        return known  # type: ignore[return-value]
    headers, kind = request.headers, None
    signature = headers.get("x-kirocrew-proxy-v2", "")
    if signature:
        body, target, now, key = await request.body(), raw_target(request), time.time(), secret()
        kind = INVALID
        if verify_request(signature, headers.get("x-kirocrew-proxy-nonce", ""), method=request.method, target=target,
                          body=body, key=key, now=now, nonces=_nonces):
            kind = verify_principal(headers.get("x-kirocrew-principal", ""), method=request.method, target=target,
                                    body=body, key=key, now=now, ids=_claims) or "none"
    request.state.kirocrew_principal = kind
    return kind


def same_origin(request: Request) -> bool:
    """A browser request from the dashboard's own origin. Browsers send Origin on every state-changing fetch and form
    post; one that rides the session cookie from any other page — another app's framed page included, all app origins
    being the one site apps.localhost — is not this."""
    origin, host = request.headers.get("origin", ""), request.headers.get("host", "")
    return bool(origin and host) and origin in (f"http://{host}", f"https://{host}")


def session_key() -> bytes:
    """Signs the dashboard's session cookies. Derived from the app's secret, so a session outlives a backend restart and
    dies with the secret; a process started without one (not by Kiro Crew) keeps a key of its own."""
    key = secret()
    return hashlib.sha256(("af-session:" + key).encode()).digest() if key else _PROCESS_KEY


def _ticket_key() -> bytes:
    return hashlib.sha256(b"af-ticket:" + session_key()).digest()


def mint_ticket(now: float | None = None) -> str:
    payload = f"{int(time.time() if now is None else now) + TICKET_S}.{pysecrets.token_hex(16)}"
    return f"{payload}.{_mac(_ticket_key(), payload)}"


def redeem_ticket(ticket: str, now: float | None = None) -> bool:
    """A ticket from mint_ticket, presented for the first time and in time."""
    now = time.time() if now is None else now
    payload, _, mac = ticket.rpartition(".")
    expires, _, nonce = payload.partition(".")
    if not mac or not (expires.isascii() and expires.isdigit()) or len(expires) > 12 or not _hex32(nonce):
        return False
    if not _same(_mac(_ticket_key(), payload), mac) or now > int(expires):
        return False
    return _tickets.accept(nonce, int(expires), now)
