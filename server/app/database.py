"""DocuMind AI — Step 18: SQLite / SQLAlchemy 2.x data foundation.

This module defines storage, not authentication. No account is created on
import or initialization, and existing RAG endpoints are not connected yet.
All timestamps are stored as naive UTC in SQLite.
"""
from datetime import datetime, timezone
from pathlib import Path
from app.config import DATA_ROOT
from uuid import uuid4

from sqlalchemy import (
    Boolean, CheckConstraint, DateTime, ForeignKey, Index, Integer,
    JSON, String, Text, UniqueConstraint, create_engine, event,
)
from sqlalchemy.dialects.sqlite import insert
from sqlalchemy.engine import Engine, URL
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, sessionmaker

SERVER_DIR = Path(__file__).resolve().parents[1]
DATABASE_PATH = DATA_ROOT / "data" / "documind.sqlite3"


def utc_now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def new_id() -> str:
    return str(uuid4())


class Base(DeclarativeBase):
    pass


class AccountCounter(Base):
    """Persistent allocation counters for guest and registered public IDs."""
    __tablename__ = "account_counters"
    __table_args__ = (
        CheckConstraint("role IN ('guest', 'user')", name="ck_counter_role"),
        CheckConstraint("last_value >= 0", name="ck_counter_nonnegative"),
    )
    role: Mapped[str] = mapped_column(String(16), primary_key=True)
    last_value: Mapped[int] = mapped_column(Integer, nullable=False, default=0)


class User(Base):
    __tablename__ = "users"
    __table_args__ = (
        CheckConstraint("role IN ('guest', 'user', 'admin')", name="ck_user_role"),
        CheckConstraint(
            "(role = 'guest' AND password_hash IS NULL) OR "
            "(role IN ('user', 'admin') AND password_hash IS NOT NULL AND "
            "length(password_hash) > 0)",
            name="ck_user_password",
        ),
        CheckConstraint(
            "(role = 'guest' AND substr(public_id, 1, 5) = 'GUEST' "
            "AND length(public_id) >= 8 AND substr(public_id, 6) NOT GLOB '*[^0-9]*') OR "
            "(role = 'user' AND substr(public_id, 1, 4) = 'USER' "
            "AND length(public_id) >= 7 AND substr(public_id, 5) NOT GLOB '*[^0-9]*') OR "
            "(role = 'admin' AND public_id = 'ADMIN001')",
            name="ck_user_public_id",
        ),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    public_id: Mapped[str] = mapped_column(String(32), nullable=False, unique=True)
    role: Mapped[str] = mapped_column(String(16), nullable=False)
    display_name: Mapped[str | None] = mapped_column(String(120))
    password_hash: Mapped[str | None] = mapped_column(String(512))
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=utc_now)


class AuthSession(Base):
    """Future opaque authentication sessions. Never store raw bearer tokens."""
    __tablename__ = "auth_sessions"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    token_hash: Mapped[str] = mapped_column(String(64), nullable=False, unique=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=utc_now)
    expires_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, index=True)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime)


class Workspace(Base):
    """One independent document-chat workspace, mapped to a future FAISS session."""
    __tablename__ = "workspaces"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    title: Mapped[str] = mapped_column(String(200), nullable=False, default="New workspace")
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=utc_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=utc_now, onupdate=utc_now)


class Document(Base):
    __tablename__ = "documents"
    __table_args__ = (
        UniqueConstraint("workspace_id", "sha256", name="uq_document_workspace_hash"),
        CheckConstraint("size_bytes >= 0", name="ck_document_size"),
        CheckConstraint("page_count >= 0", name="ck_document_pages"),
        CheckConstraint("status IN ('pending', 'processing', 'ready', 'failed')", name="ck_document_status"),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    workspace_id: Mapped[str] = mapped_column(ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False, index=True)
    original_name: Mapped[str] = mapped_column(String(260), nullable=False)
    storage_key: Mapped[str] = mapped_column(String(512), nullable=False)
    sha256: Mapped[str] = mapped_column(String(64), nullable=False)
    size_bytes: Mapped[int] = mapped_column(Integer, nullable=False)
    page_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="pending")
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=utc_now)


class Message(Base):
    __tablename__ = "messages"
    __table_args__ = (
        CheckConstraint("role IN ('user', 'assistant')", name="ck_message_role"),
        Index("ix_messages_workspace_order", "workspace_id", "id"),
        {"sqlite_autoincrement": True},
    )
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    workspace_id: Mapped[str] = mapped_column(ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False)
    role: Mapped[str] = mapped_column(String(16), nullable=False)
    content: Mapped[str] = mapped_column(Text, nullable=False)
    sources: Mapped[list] = mapped_column(JSON, nullable=False, default=list)
    details: Mapped[dict] = mapped_column(JSON, nullable=False, default=dict)
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=utc_now)
    edited_at: Mapped[datetime | None] = mapped_column(DateTime)


def make_engine(path: Path) -> Engine:
    db_engine = create_engine(
        URL.create("sqlite", database=str(path.resolve())),
        connect_args={"check_same_thread": False, "timeout": 5},
    )

    @event.listens_for(db_engine, "connect")
    def configure_sqlite(connection, _record):
        cursor = connection.cursor()
        try:
            cursor.execute("PRAGMA foreign_keys = ON")
            cursor.execute("PRAGMA busy_timeout = 5000")
        finally:
            cursor.close()

    return db_engine


engine = make_engine(DATABASE_PATH)
SessionLocal = sessionmaker(bind=engine, expire_on_commit=False)


def initialize_database(db_engine: Engine = engine) -> None:
    """Create missing tables and seed counters; repeatable, not a migration."""
    db_path = db_engine.url.database
    if db_path and db_path != ":memory:":
        Path(db_path).parent.mkdir(parents=True, exist_ok=True)
        with db_engine.connect() as connection:
            connection.exec_driver_sql("PRAGMA journal_mode = WAL")
    Base.metadata.create_all(db_engine)
    with db_engine.begin() as connection:
        connection.execute(
            insert(AccountCounter).values([
                {"role": "guest", "last_value": 0},
                {"role": "user", "last_value": 0},
            ]).on_conflict_do_nothing(index_elements=["role"])
        )


def get_db():
    """Future FastAPI dependency: one session per request; callers commit explicitly."""
    db = SessionLocal()
    try:
        yield db
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()
