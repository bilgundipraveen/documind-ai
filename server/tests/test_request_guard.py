"""Lightweight request security tests; no Groq, FAISS or SQLite required."""
import unittest

from fastapi import FastAPI, Request
from fastapi.testclient import TestClient
from pydantic import BaseModel
from app.utils.request_guard import RequestGuard, WindowLimiter, account_login_limit


class Payload(BaseModel):
    value: str


class GuardTests(unittest.TestCase):
    def make_client(self, *, upload_limit=64, json_limit=32):
        app = FastAPI()
        app.state.request_limiter = WindowLimiter()
        app.add_middleware(RequestGuard, limiter=app.state.request_limiter,
                           api_prefix="/api/v1", upload_body_limit=upload_limit,
                           json_body_limit=json_limit)

        @app.post("/api/v1/auth/login")
        async def login(payload: Payload, request: Request):
            account_login_limit(request, payload.value)
            return {"ok": True}

        @app.post("/api/v1/upload")
        async def upload(request: Request):
            return {"size": len(await request.body())}

        @app.get("/api/v1/noop")
        async def noop():
            return {"ok": True}

        client = TestClient(app)
        self.addCleanup(client.close)
        return client

    def test_account_rate_limit_and_headers(self):
        client = self.make_client()
        for _ in range(15):
            self.assertEqual(client.post("/api/v1/auth/login", json={"value": "USER001"}).status_code, 200)
        res = client.post("/api/v1/auth/login", json={"value": "user001"})
        self.assertEqual(res.status_code, 429, res.text)
        self.assertGreater(int(res.headers["retry-after"]), 0)
        self.assertEqual(res.headers["cache-control"], "no-store")
        self.assertEqual(res.headers["x-content-type-options"], "nosniff")

    def test_request_lengths_and_streamed_upload(self):
        client = self.make_client()
        self.assertEqual(client.post("/api/v1/upload", content=b"x"*64).status_code, 200)
        self.assertEqual(client.post("/api/v1/upload", content=b"x"*65).status_code, 413)
        self.assertEqual(client.post("/api/v1/auth/login", json={"value": "x"*64}).status_code, 413)
        # No Content-Length: the receive wrapper must enforce the real total.
        res = client.post("/api/v1/upload", content=(b"x"*40 for _ in range(2)))
        self.assertEqual(res.status_code, 413, res.text)

    def test_sliding_window_and_bounded_keys(self):
        now = [0.0]
        limiter = WindowLimiter(max_keys=2, clock=lambda: now[0])
        self.assertEqual(limiter.check("one", 1, 10), 0)
        self.assertGreater(limiter.check("one", 1, 10), 0)
        self.assertEqual(limiter.check("two", 1, 10), 0)
        self.assertGreater(limiter.check("three", 1, 10), 0)
        now[0] = 11.0
        self.assertEqual(limiter.check("three", 1, 10), 0)

    def test_ip_rate_limit(self):
        client = self.make_client()
        for i in range(30):
            self.assertEqual(client.post("/api/v1/auth/login", json={"value": str(i)}).status_code, 200)
        res = client.post("/api/v1/auth/login", json={"value": "different"})
        self.assertEqual(res.status_code, 429)


if __name__ == "__main__":
    unittest.main()
