"""Administrative action history (no raw tokens, passwords or document text)."""
from datetime import datetime

from sqlalchemy import DateTime, Index, Integer, String
from sqlalchemy.orm import Mapped, mapped_column

from app.database import Base, utc_now


class AdminAuditEvent(Base):
    __tablename__ = "admin_audit_events"
    __table_args__ = (Index("ix_admin_audit_time", "created_at", "id"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    actor_account_id: Mapped[str] = mapped_column(String(32), nullable=False)
    target_account_id: Mapped[str] = mapped_column(String(32), nullable=False)
    action: Mapped[str] = mapped_column(String(40), nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=utc_now)


def record_account_status(db, actor, target, active: bool):
    db.add(AdminAuditEvent(
        actor_account_id=actor.public_id,
        target_account_id=target.public_id,
        action="account_activated" if active else "account_deactivated",
    ))
