"""Step 24 — administrator-only aggregate metrics and account controls."""
from datetime import datetime, time, timedelta, timezone
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from pydantic import BaseModel, ConfigDict, StrictBool
from sqlalchemy import func, or_, select, text, update
from sqlalchemy.orm import Session

from app.database import AuthSession, Document, Message, User, Workspace, get_db, utc_now
from app.routes.auth import require_admin
from app.utils.admin_audit import AdminAuditEvent, record_account_status
from app.utils.admin_storage import storage_snapshot

def prevent_private_cache(response: Response):
    response.headers["Cache-Control"] = "no-store"


router = APIRouter(
    prefix="/admin", tags=["Administration"],
    dependencies=[Depends(require_admin), Depends(prevent_private_cache)],
)


def iso_utc(value):
    return value.replace(tzinfo=timezone.utc).isoformat() if value is not None else None


def count(db, model, *conditions):
    return int(db.scalar(select(func.count()).select_from(model).where(*conditions)) or 0)


def public_user(account):
    return {
        "account_id": account.public_id,
        "display_name": account.display_name,
        "role": account.role,
        "is_active": bool(account.is_active),
        "created_at": iso_utc(account.created_at),
    }


@router.get("/overview")
def overview(db: Session = Depends(get_db)):
    now = utc_now()
    return {
        "accounts": count(db, User),
        "registered_users": count(db, User, User.role == "user"),
        "guests": count(db, User, User.role == "guest"),
        "administrators": count(db, User, User.role == "admin"),
        "active_accounts": count(db, User, User.is_active.is_(True)),
        "inactive_accounts": count(db, User, User.is_active.is_(False)),
        "workspaces": count(db, Workspace),
        "documents": count(db, Document),
        "ready_documents": count(db, Document, Document.status == "ready"),
        "messages": count(db, Message),
        "assistant_messages": count(db, Message, Message.role == "assistant"),
        "live_sessions": count(
            db, AuthSession, AuthSession.revoked_at.is_(None),
            AuthSession.expires_at > now,
            AuthSession.user_id.in_(select(User.id).where(User.is_active.is_(True))),
        ),
        "recorded_upload_bytes": int(db.scalar(select(func.coalesce(func.sum(Document.size_bytes), 0))) or 0),
        "generated_at": iso_utc(now),
    }


@router.get("/activity")
def activity(days: int = Query(14, ge=7, le=90), db: Session = Depends(get_db)):
    today = utc_now().date()
    first_day = today - timedelta(days=days - 1)
    start = datetime.combine(first_day, time.min)
    end = datetime.combine(today + timedelta(days=1), time.min)

    def daily(model, *filters):
        day = func.date(model.created_at)
        rows = db.execute(
            select(day, func.count()).where(
                model.created_at >= start, model.created_at < end, *filters,
            ).group_by(day)
        ).all()
        return {str(key): int(value) for key, value in rows}

    registrations = daily(User, User.role == "user")
    guests = daily(User, User.role == "guest")
    documents = daily(Document)
    answers = daily(Message, Message.role == "assistant")
    points = []
    for i in range(days):
        key = (first_day + timedelta(days=i)).isoformat()
        points.append({
            "date": key, "registrations": registrations.get(key, 0),
            "guests": guests.get(key, 0), "documents": documents.get(key, 0),
            "assistant_messages": answers.get(key, 0),
        })
    return {"days": days, "timezone": "UTC", "points": points}


@router.get("/users")
def list_users(
    q: str = Query("", max_length=120),
    role: Literal["all", "user", "guest", "admin"] = "all",
    status: Literal["all", "active", "inactive"] = "all",
    limit: int = Query(25, ge=1, le=100),
    offset: int = Query(0, ge=0, le=1_000_000),
    db: Session = Depends(get_db),
):
    conditions = []
    term = q.strip()
    if term:
        conditions.append(or_(
            User.public_id.icontains(term, autoescape=True),
            User.display_name.icontains(term, autoescape=True),
        ))
    if role != "all":
        conditions.append(User.role == role)
    if status != "all":
        conditions.append(User.is_active.is_(status == "active"))
    total = count(db, User, *conditions)
    rows = db.scalars(select(User).where(*conditions)
                      .order_by(User.created_at.desc(), User.id.desc())
                      .offset(offset).limit(limit)).all()
    return {"users": [public_user(row) for row in rows], "total": total,
            "offset": offset, "limit": limit}


class AccountStatusRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    is_active: StrictBool


@router.patch("/users/{account_id}/status")
def set_account_status(
    account_id: str, data: AccountStatusRequest,
    administrator: User = Depends(require_admin), db: Session = Depends(get_db),
):
    if not 1 <= len(account_id) <= 32:
        raise HTTPException(404, "Account not found.")
    target = db.scalar(select(User).where(User.public_id == account_id.strip().upper()))
    if target is None:
        raise HTTPException(404, "Account not found.")
    if target.id == administrator.id or target.role == "admin":
        raise HTTPException(409, "Administrator accounts cannot be changed here.")
    if target.is_active == data.is_active:
        return {"user": public_user(target), "changed": False, "revoked_sessions": 0}
    previous = target.is_active
    # Compare-and-set so a concurrent change cannot silently overwrite this one.
    result = db.execute(update(User).where(
        User.id == target.id, User.role.in_(("user", "guest")),
        User.is_active.is_(previous),
    ).values(is_active=data.is_active))
    if result.rowcount != 1:
        db.rollback()
        raise HTTPException(409, "Account changed concurrently. Refresh and retry.")
    # Revoke outstanding sessions on both transitions; reactivation never revives them.
    revoked = db.execute(update(AuthSession).where(
        AuthSession.user_id == target.id, AuthSession.revoked_at.is_(None),
    ).values(revoked_at=utc_now()))
    record_account_status(db, administrator, target, data.is_active)
    db.commit()
    db.refresh(target)
    return {"user": public_user(target), "changed": True,
            "revoked_sessions": int(revoked.rowcount or 0)}


@router.get("/audit")
def audit_log(
    limit: int = Query(25, ge=1, le=100),
    offset: int = Query(0, ge=0, le=1_000_000),
    db: Session = Depends(get_db),
):
    total = count(db, AdminAuditEvent)
    rows = db.scalars(select(AdminAuditEvent)
                      .order_by(AdminAuditEvent.created_at.desc(), AdminAuditEvent.id.desc())
                      .offset(offset).limit(limit)).all()
    return {
        "events": [{
            "id": row.id, "actor": row.actor_account_id, "target": row.target_account_id,
            "action": row.action, "created_at": iso_utc(row.created_at),
        } for row in rows],
        "total": total, "limit": limit, "offset": offset,
    }


@router.get("/system")
def system(db: Session = Depends(get_db)):
    db.execute(text("SELECT 1")).scalar_one()
    # Neither the LLM nor embedding model is queried; no paid calls.
    return {
        "api": "reachable", "database": "reachable",
        "storage": storage_snapshot(), "checked_at": iso_utc(utc_now()),
    }
