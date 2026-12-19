"""Single-process resource controls, independent of the database and AI models."""
from collections import deque
from hashlib import sha256
from math import ceil
from threading import Lock
from time import monotonic

from starlette.responses import JSONResponse
from starlette.exceptions import HTTPException
from starlette.datastructures import Headers, MutableHeaders


class WindowLimiter:
    """Bounded sliding windows; no evicting still-live keys to bypass limits."""
    def __init__(self, max_keys=10000, clock=monotonic):
        self.max_keys = max_keys
        self.clock = clock
        self.entries = {}
        self.lock = Lock()
        self.last_cleanup = 0.0

    def check(self, key, limit, seconds):
        now = self.clock()
        with self.lock:
            if now - self.last_cleanup >= 30 or len(self.entries) >= self.max_keys:
                self.entries = {k: (q, duration) for k, (q, duration) in self.entries.items()
                                if q and q[-1] + duration > now}
                self.last_cleanup = now
            if key not in self.entries:
                if len(self.entries) >= self.max_keys:
                    return 30
                self.entries[key] = (deque(), seconds)
            queue, _ = self.entries[key]
            while queue and queue[0] + seconds <= now:
                queue.popleft()
            if len(queue) >= limit:
                return max(1, ceil(queue[0] + seconds - now))
            queue.append(now)
        return 0


AI_PATHS = {"/query", "/query/stream", "/summarize", "/quiz", "/financial/analyze"}


def reject_rate(wait):
    if wait:
        raise HTTPException(429, "Too many requests. Please wait and try again.",
                            headers={"Retry-After": str(wait)})


def account_login_limit(request, account_id):
    limiter = getattr(request.app.state, "request_limiter", None)
    if limiter:
        key = sha256(account_id.strip().upper().encode()).hexdigest()
        reject_rate(limiter.check(("login-account", key), 15, 900))


def authenticated_limit(request, user_id, api_prefix="/api/v1"):
    limiter = getattr(request.app.state, "request_limiter", None)
    if not limiter:
        return
    path = request.url.path.rstrip("/")
    if path.startswith(api_prefix + "/"):
        path = path[len(api_prefix):]
    if request.method == "POST" and path in AI_PATHS:
        reject_rate(limiter.check(("user-ai", user_id), 15, 60))
    elif request.method == "POST" and path == "/upload":
        reject_rate(limiter.check(("user-upload", user_id), 8, 600))
    elif request.method == "POST" and path == "/workspaces":
        reject_rate(limiter.check(("user-create-workspace", user_id), 15, 600))


class RequestGuard:
    """ASGI guard: avoids buffering or consuming streaming responses."""
    def __init__(self, app, limiter, api_prefix, upload_body_limit,
                 json_body_limit=64*1024, max_ai_concurrency=3, production=False):
        self.app = app
        self.limiter = limiter
        self.api_prefix = api_prefix
        self.upload_body_limit = upload_body_limit
        self.json_body_limit = json_body_limit
        self.max_ai_concurrency = max_ai_concurrency
        self.production = production
        self.active_ai = 0
        self.lock = Lock()

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        path = scope.get("path", "").rstrip("/")
        method = scope["method"]
        is_api = path == self.api_prefix or path.startswith(self.api_prefix + "/")
        route = path[len(self.api_prefix):] if is_api else path
        headers = Headers(scope=scope)
        # Trust only the ASGI client address provided by a correctly configured server.
        # Do not read arbitrary X-Forwarded-For headers here.
        peer = scope.get("client") or ("unknown", 0)
        peer = peer[0]

        async def secure_send(message):
            if message["type"] == "http.response.start":
                h = MutableHeaders(scope=message)
                h["X-Content-Type-Options"] = "nosniff"
                h["X-Frame-Options"] = "DENY"
                h["Referrer-Policy"] = "no-referrer"
                h["Cache-Control"] = "no-store"
                if self.production:
                    h["Strict-Transport-Security"] = "max-age=31536000"
            await send(message)

        async def error(code, detail, wait=0):
            response = JSONResponse({"detail": detail}, status_code=code,
                                    headers={"Retry-After": str(wait)} if wait else None)
            await response(scope, receive, secure_send)

        if is_api and method != "OPTIONS":
            wait = self.limiter.check(("ip-api", peer), 360, 60)
            if not wait and method == "POST":
                if route == "/auth/login":
                    wait = self.limiter.check(("ip-login", peer), 30, 300)
                elif route in {"/auth/guest", "/auth/register"}:
                    wait = self.limiter.check(("ip-create-account", peer), 12, 3600)
                elif route in AI_PATHS:
                    wait = self.limiter.check(("ip-ai", peer), 30, 60)
                elif route == "/upload":
                    wait = self.limiter.check(("ip-upload", peer), 15, 600)
            if wait:
                return await error(429, "Too many requests. Please wait and try again.", wait)

        body_limit = self.upload_body_limit if route == "/upload" and method == "POST" else self.json_body_limit
        length = headers.get("content-length")
        if length is not None:
            try:
                if int(length) < 0:
                    raise ValueError
                if int(length) > body_limit:
                    return await error(413, "Request body exceeds the allowed size.")
            except ValueError:
                return await error(400, "Invalid request length.")
        received = 0

        async def limited_receive():
            nonlocal received
            message = await receive()
            if message["type"] == "http.request":
                received += len(message.get("body", b""))
                if received > body_limit:
                    raise HTTPException(413, "Request body exceeds the allowed size.")
            return message

        acquired = False
        if is_api and method == "POST" and route in AI_PATHS:
            with self.lock:
                if self.active_ai < self.max_ai_concurrency:
                    self.active_ai += 1
                    acquired = True
            if not acquired:
                return await error(429, "AI processing is busy. Please try again shortly.", 10)
        try:
            await self.app(scope, limited_receive, secure_send)
        finally:
            if acquired:
                with self.lock:
                    self.active_ai -= 1
