"""Isolated Step 24 acceptance tests (temporary DB, no LLM or FAISS calls)."""
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.orm import sessionmaker

from app.database import (
    User, Workspace, Document, Message, get_db, initialize_database, make_engine,
)
from app.routes import admin, auth
from app.utils.auth_service import create_admin
from app.utils.admin_storage import directory_stats


class AdminTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.engine = make_engine(Path(self.temp.name) / "test.sqlite3")
        initialize_database(self.engine)
        self.Session = sessionmaker(bind=self.engine, expire_on_commit=False)

        def db_override():
            with self.Session() as db:
                yield db

        app = FastAPI()
        app.include_router(auth.router, prefix="/api/v1")
        app.include_router(admin.router, prefix="/api/v1")
        app.dependency_overrides[get_db] = db_override
        self.client = TestClient(app)
        self.addCleanup(self.temp.cleanup)
        self.addCleanup(self.engine.dispose)
        self.addCleanup(self.client.close)

        # Test-only passwords; none are used by the live application.
        self.admin_password = "TestAdminPassword-123"
        self.user_password = "TestUserPassword-123"
        with self.Session.begin() as db:
            create_admin(db, self.admin_password)
        self.admin_headers = self.login("ADMIN001", self.admin_password)
        reg = self.client.post("/api/v1/auth/register", json={
            "display_name": "Example Test User", "password": self.user_password,
        })
        self.assertEqual(reg.status_code, 201, reg.text)
        self.account_id = reg.json()["user"]["account_id"]
        self.user_headers = {"Authorization": "Bearer " + reg.json()["access_token"]}
        guest = self.client.post("/api/v1/auth/guest")
        self.assertEqual(guest.status_code, 201, guest.text)
        self.guest_headers = {"Authorization": "Bearer " + guest.json()["access_token"]}
        with self.Session.begin() as db:
            account = db.scalar(select(User).where(User.public_id == self.account_id))
            workspace = Workspace(user_id=account.id, title="Private title")
            db.add(workspace)
            db.flush()
            db.add(Document(
                workspace_id=workspace.id, original_name="secret.pdf",
                storage_key="secret-location", sha256="a"*64, size_bytes=100,
                page_count=1, status="ready",
            ))
            db.add(Message(workspace_id=workspace.id, role="assistant", content="private-answer"))

    def login(self, account_id, password):
        response = self.client.post("/api/v1/auth/login", json={
            "account_id": account_id, "password": password,
        })
        self.assertEqual(response.status_code, 200, response.text)
        return {"Authorization": "Bearer " + response.json()["access_token"]}

    def test_every_admin_endpoint_requires_role(self):
        endpoints = ["/overview", "/activity", "/users", "/audit", "/system"]
        for path in endpoints:
            with self.subTest(path=path):
                self.assertEqual(self.client.get("/api/v1/admin"+path).status_code, 401)
                for headers in (self.user_headers, self.guest_headers):
                    self.assertEqual(self.client.get("/api/v1/admin"+path, headers=headers).status_code, 403)
        response = self.client.patch(f"/api/v1/admin/users/{self.account_id}/status",
                                     headers=self.user_headers, json={"is_active": False})
        self.assertEqual(response.status_code, 403)

    def test_aggregate_and_privacy(self):
        response = self.client.get("/api/v1/admin/overview", headers=self.admin_headers)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.headers.get("cache-control"), "no-store")
        result = response.json()
        self.assertEqual(result["accounts"], 3)
        self.assertEqual(result["documents"], 1)
        self.assertEqual(result["assistant_messages"], 1)
        self.assertEqual(result["recorded_upload_bytes"], 100)
        for secret in ("private-answer", "Private title", "secret.pdf", "secret-location", "password_hash", "token_hash"):
            self.assertNotIn(secret, response.text)
        result = self.client.get("/api/v1/admin/activity?days=7", headers=self.admin_headers)
        self.assertEqual(result.status_code, 200, result.text)
        self.assertEqual(len(result.json()["points"]), 7)
        self.assertEqual(sum(row["documents"] for row in result.json()["points"]), 1)

    def test_filter_and_pagination(self):
        response = self.client.get("/api/v1/admin/users", headers=self.admin_headers,
                                   params={"q":"example test", "role":"user", "status":"active", "limit":1})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["total"], 1)
        self.assertEqual(response.json()["users"][0]["account_id"], self.account_id)
        self.assertNotIn("password_hash", response.text)
        response = self.client.get("/api/v1/admin/users?q=%25&limit=1", headers=self.admin_headers)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["total"], 0)

    def test_deactivate_reactivate_audit_and_preserve_data(self):
        url = f"/api/v1/admin/users/{self.account_id}/status"
        result = self.client.patch(url, headers=self.admin_headers, json={"is_active":False})
        self.assertEqual(result.status_code, 200, result.text)
        self.assertFalse(result.json()["user"]["is_active"])
        self.assertGreaterEqual(result.json()["revoked_sessions"], 1)
        self.assertEqual(self.client.get("/api/v1/auth/me",headers=self.user_headers).status_code,401)
        self.assertEqual(self.client.post("/api/v1/auth/login",json={
            "account_id":self.account_id,"password":self.user_password}).status_code,401)
        duplicate=self.client.patch(url,headers=self.admin_headers,json={"is_active":False})
        self.assertFalse(duplicate.json()["changed"])
        result=self.client.patch(url,headers=self.admin_headers,json={"is_active":True})
        self.assertEqual(result.status_code,200,result.text)
        self.assertEqual(self.client.get("/api/v1/auth/me",headers=self.user_headers).status_code,401)
        fresh=self.login(self.account_id,self.user_password)
        self.assertEqual(self.client.get("/api/v1/auth/me",headers=fresh).status_code,200)
        audit=self.client.get("/api/v1/admin/audit",headers=self.admin_headers).json()
        self.assertEqual(audit["total"],2)
        self.assertEqual({row["action"] for row in audit["events"]},{"account_activated","account_deactivated"})
        self.assertTrue(all(row["target"]==self.account_id for row in audit["events"]))
        with self.Session() as db:
            self.assertIsNotNone(db.scalar(select(Document).where(Document.original_name=="secret.pdf")))

    def test_protected_admin_and_invalid_input(self):
        response=self.client.patch("/api/v1/admin/users/ADMIN001/status",headers=self.admin_headers,json={"is_active":False})
        self.assertEqual(response.status_code,409)
        response=self.client.patch(f"/api/v1/admin/users/{self.account_id}/status",headers=self.admin_headers,json={"is_active":"false"})
        self.assertEqual(response.status_code,422)
        response=self.client.patch("/api/v1/admin/users/UNKNOWN/status",headers=self.admin_headers,json={"is_active":False})
        self.assertEqual(response.status_code,404)

    def test_system_snapshot(self):
        with patch("app.routes.admin.storage_snapshot",return_value={"directories":{},"disk":None}):
            response=self.client.get("/api/v1/admin/system",headers=self.admin_headers)
        self.assertEqual(response.status_code,200,response.text)
        self.assertEqual(response.json()["database"],"reachable")


class StorageTests(unittest.TestCase):
    def test_bounded_counts(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            (root/"a").write_bytes(b"abc")
            (root/"nested").mkdir()
            (root/"nested"/"b").write_bytes(b"12345")
            result=directory_stats(root)
            self.assertEqual(result["bytes"],8)
            self.assertEqual(result["files"],2)
            self.assertTrue(result["complete"])
            self.assertFalse(directory_stats(root,max_entries=1)["complete"])
            self.assertEqual(directory_stats(root/"missing")["status"],"missing")


if __name__ == "__main__":
    unittest.main()
