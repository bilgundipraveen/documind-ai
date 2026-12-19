"""Server-side authentication primitives; no application routes here."""
from dataclasses import dataclass
from datetime import timedelta
import hashlib
import re
import secrets

from argon2 import PasswordHasher, Type
from argon2.exceptions import InvalidHashError, VerificationError
from sqlalchemy import select, update
from sqlalchemy.orm import Session

from app.database import AccountCounter, AuthSession, User, utc_now

MIN_PASSWORD_LENGTH = 15
MAX_PASSWORD_LENGTH = 128
SESSION_HOURS = {"guest": 24, "user": 24, "admin": 2}
PASSWORD_HASHER = PasswordHasher(time_cost=2, memory_cost=19456, parallelism=1, type=Type.ID)
_DUMMY_HASH = PASSWORD_HASHER.hash(secrets.token_urlsafe(32))
_TOKEN_PATTERN = re.compile(r"[A-Za-z0-9_-]{43}", re.ASCII)


class AuthError(Exception):
    """Expected authentication failure."""


def validate_password(password: str) -> None:
    if not MIN_PASSWORD_LENGTH <= len(password) <= MAX_PASSWORD_LENGTH:
        raise ValueError(f"Use a password between {MIN_PASSWORD_LENGTH} and {MAX_PASSWORD_LENGTH} characters.")


def hash_password(password: str) -> str:
    validate_password(password)
    return PASSWORD_HASHER.hash(password)


def _verify_password(stored_hash: str, candidate: str) -> bool:
    try:
        return PASSWORD_HASHER.verify(stored_hash, candidate)
    except (VerificationError, InvalidHashError):
        return False


def allocate_public_id(db: Session, role: str) -> str:
    """Increment the counter inside the same transaction as account creation."""
    if role not in {"guest", "user"}:
        raise ValueError("Unsupported public account role.")
    updated = db.execute(
        update(AccountCounter).where(AccountCounter.role == role)
        .values(last_value=AccountCounter.last_value + 1)
    )
    if updated.rowcount != 1:
        raise RuntimeError("Account counter missing; run init_db.py.")
    sequence = db.scalar(select(AccountCounter.last_value).where(AccountCounter.role == role))
    return f"{role.upper()}{sequence:03d}"


def create_account(db: Session, role: str, *, password: str | None = None,
                   display_name: str | None = None) -> User:
    if role not in {"guest", "user"}:
        raise ValueError("Public account creation supports guest and user only.")
    if role == "guest" and password is not None:
        raise ValueError("Guests do not have passwords.")
    if role == "user" and password is None:
        raise ValueError("A password is required.")
    encoded = hash_password(password) if password is not None else None
    account = User(public_id=allocate_public_id(db, role), role=role,
                   display_name=display_name, password_hash=encoded)
    db.add(account)
    db.flush()
    return account


def create_admin(db: Session, password: str, display_name: str = "Administrator") -> User:
    """Only called by the local administrator CLI, never a public endpoint."""
    if db.scalar(select(User.id).where(User.public_id == "ADMIN001")) is not None:
        raise ValueError("ADMIN001 already exists. No account was changed.")
    account = User(public_id="ADMIN001", role="admin", display_name=display_name,
                   password_hash=hash_password(password))
    db.add(account)
    db.flush()
    return account


def authenticate_password(db: Session, public_id: str, password: str) -> User:
    if not 1 <= len(password) <= MAX_PASSWORD_LENGTH:
        raise AuthError("Invalid account ID or password.")
    account = db.scalar(select(User).where(User.public_id == public_id.strip().upper()))
    eligible = account is not None and account.role in {"user", "admin"} and account.is_active and bool(account.password_hash)
    stored_hash = account.password_hash if eligible else _DUMMY_HASH
    valid = _verify_password(stored_hash, password)
    if not eligible or not valid:
        raise AuthError("Invalid account ID or password.")
    if PASSWORD_HASHER.check_needs_rehash(account.password_hash):
        account.password_hash = hash_password(password)
    return account


def token_digest(token: str) -> str:
    return hashlib.sha256(token.encode("ascii")).hexdigest()


@dataclass(frozen=True)
class IssuedSession:
    token: str
    record: AuthSession


def issue_session(db: Session, account: User) -> IssuedSession:
    if not account.is_active or account.role not in SESSION_HOURS:
        raise AuthError("Account is unavailable.")
    # Recheck eligibility with a write statement inside the same transaction
    # as session creation. SQLite serializes it with admin status changes.
    eligible = db.execute(update(User).where(
        User.id == account.id, User.role == account.role, User.is_active.is_(True),
    ).values(is_active=User.is_active).execution_options(synchronize_session=False))
    if eligible.rowcount != 1:
        raise AuthError("Account is unavailable.")
    token = secrets.token_urlsafe(32)
    record = AuthSession(
        user_id=account.id, token_hash=token_digest(token),
        expires_at=utc_now() + timedelta(hours=SESSION_HOURS[account.role]),
    )
    db.add(record)
    db.flush()
    return IssuedSession(token, record)


@dataclass(frozen=True)
class Authenticated:
    account: User
    record: AuthSession


def resolve_session(db: Session, token: str) -> Authenticated:
    if not isinstance(token, str) or not _TOKEN_PATTERN.fullmatch(token):
        raise AuthError("Invalid or expired session.")
    pair = db.execute(
        select(AuthSession, User).join(User, AuthSession.user_id == User.id)
        .where(AuthSession.token_hash == token_digest(token),
               AuthSession.revoked_at.is_(None), AuthSession.expires_at > utc_now(),
               User.is_active.is_(True))
    ).one_or_none()
    if pair is None:
        raise AuthError("Invalid or expired session.")
    return Authenticated(account=pair[1], record=pair[0])


def revoke_session(db: Session, authenticated: Authenticated) -> None:
    authenticated.record.revoked_at = utc_now()
    db.flush()
