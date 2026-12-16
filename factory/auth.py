"""Dashboard login. One operator account; sessions are stateless signed cookies.

Behind CloudFront (the deployed edge) the admin password lives in SSM, and requests must carry the secret header
CloudFront adds (X-AF-Origin-Auth): anything arriving without it is refused before authentication is even considered
(the security group already limits the port to CloudFront's address range — this closes the gap of someone else's
distribution pointing at the host).

As a Kiro Crew app (settings.edge == "kirocrew", factory/kirocrew) there is no password and no CloudFront: the gateway
vouches for the dashboard owner on each request its API proxy signs, and the framed dashboard signs in with a one-time
ticket the app's page fetched that way. That cookie crosses sites, so a state-changing request that rides it must come
from the dashboard's own origin.
"""
from __future__ import annotations

import hashlib
import hmac
import secrets as pysecrets
import time
from collections import defaultdict, deque

from fastapi import HTTPException, Request, Response

from .config import secrets, settings
from .kirocrew import edge

COOKIE = "af_session"
SESSION_S = 7 * 24 * 3600
SAFE_METHODS = ("GET", "HEAD", "OPTIONS")
_attempts: dict[str, deque[float]] = defaultdict(lambda: deque(maxlen=20))


def kirocrew() -> bool:
    return settings().edge == "kirocrew"


def _admin_password() -> str:
    pw = secrets().param(settings().admin_password_param)
    if not pw:
        raise HTTPException(503, "admin password is not provisioned (scripts/infra.sh deploy)")
    return pw


def _key() -> bytes:
    if kirocrew():
        return edge.session_key()
    # sessions die when the admin password is rotated
    return hashlib.sha256(("af-session:" + _admin_password()).encode()).digest()


def _sign(payload: str) -> str:
    return hmac.new(_key(), payload.encode(), hashlib.sha256).hexdigest()


def check_origin(request: Request) -> None:
    s = settings()
    if s.dev or s.edge == "kirocrew":
        return
    expected = secrets().param(s.origin_auth_param)
    got = request.headers.get("x-af-origin-auth", "")
    if not expected or not hmac.compare_digest(got, expected):
        raise HTTPException(403, "direct access is not allowed")


def client_ip(request: Request) -> str:
    fwd = request.headers.get("x-forwarded-for", "")
    return fwd.split(",")[0].strip() or (request.client.host if request.client else "?")


def _set_cookie(response: Response, value: str, max_age: int) -> None:
    if kirocrew():
        # The dashboard is a cross-site frame on Kiro Crew's page: only a SameSite=None cookie reaches it there, and
        # Partitioned keeps this one to that embedding. A *.localhost origin is a secure context, so Secure holds on
        # its plain http.
        response.headers.append(
            "set-cookie", f"{COOKIE}={value}; Max-Age={max_age}; Path=/; HttpOnly; Secure; SameSite=None; Partitioned")
    else:
        response.set_cookie(COOKIE, value, max_age=max_age, httponly=True, samesite="lax", secure=not settings().dev,
                            path="/")


def start_session(response: Response) -> None:
    """Sign this browser in: a fresh session cookie."""
    payload = f"{int(time.time()) + SESSION_S}.{pysecrets.token_hex(8)}"
    _set_cookie(response, f"{payload}.{_sign(payload)}", SESSION_S)


def login(request: Request, response: Response, password: str) -> None:
    if kirocrew():
        raise HTTPException(403, "this control room signs in through Kiro Crew: open the Agent Factory page there")
    ip = client_ip(request)
    recent = _attempts[ip]
    now = time.monotonic()
    while recent and now - recent[0] > 60:
        recent.popleft()
    if len(recent) >= 10:
        raise HTTPException(429, "too many attempts; wait a minute")
    recent.append(now)
    if not hmac.compare_digest(password.encode(), _admin_password().encode()):
        raise HTTPException(401, "wrong password")
    start_session(response)


def logout(response: Response) -> None:
    if kirocrew():
        _set_cookie(response, "", 0)
    else:
        response.delete_cookie(COOKIE, path="/")


def _has_session(request: Request) -> bool:
    token = request.cookies.get(COOKIE, "")
    payload, _, sig = token.rpartition(".")
    if not payload or not hmac.compare_digest(sig, _sign(payload)):
        return False
    try:
        return int(payload.split(".")[0]) > time.time()
    except ValueError:
        return False


async def is_authenticated(request: Request) -> bool:
    if kirocrew() and await edge.principal(request) == edge.OWNER:
        return True
    return _has_session(request)


async def require_session(request: Request) -> None:
    check_origin(request)
    if kirocrew():
        kind = await edge.principal(request)
        if kind == edge.OWNER:
            return
        if kind == edge.INVALID:
            raise HTTPException(401, "the Kiro Crew proxy signature does not verify")
        if kind is not None:
            # signed by the gateway for someone other than the owner: an agent reaches the factory through its tools
            raise HTTPException(403, f"a {kind} caller cannot use this endpoint")
        if not _has_session(request):
            raise HTTPException(401, "not signed in")
        if request.method not in SAFE_METHODS and not edge.same_origin(request):
            raise HTTPException(403, "cross-origin request refused")
        return
    if not _has_session(request):
        raise HTTPException(401, "not signed in")
