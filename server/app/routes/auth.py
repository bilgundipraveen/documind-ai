"""Step 19 — authentication API. Include router alongside the existing query router."""
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Response, Request
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import BaseModel, ConfigDict, Field, SecretStr
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.database import get_db
from app.config import ALLOW_GUESTS, ALLOW_REGISTRATION, API_PREFIX
from app.utils.request_guard import account_login_limit, authenticated_limit
from app.utils.auth_service import (
    AuthError, Authenticated, authenticate_password, create_account,
    issue_session, resolve_session, revoke_session,
)

router = APIRouter(prefix="/auth", tags=["Authentication"])
bearer = HTTPBearer(auto_error=False)


class RegisterRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    display_name: str = Field(min_length=1, max_length=120)
    password: SecretStr


class LoginRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    account_id: str = Field(min_length=1, max_length=32)
    password: SecretStr


class PublicAccount(BaseModel):
    account_id: str
    role: str
    display_name: str | None


class AuthResponse(BaseModel):
    user: PublicAccount
    access_token: str
    token_type: str = "bearer"
    expires_at: datetime


def public_account(account):
    return PublicAccount(account_id=account.public_id, role=account.role, display_name=account.display_name)


def unauthorized(message="Invalid or expired session."):
    return HTTPException(status_code=401, detail=message, headers={"WWW-Authenticate": "Bearer"})


def get_current_auth(request: Request, credentials: HTTPAuthorizationCredentials | None = Depends(bearer),
                     db: Session = Depends(get_db)) -> Authenticated:
    if credentials is None or credentials.scheme.lower() != "bearer":
        raise unauthorized()
    try:
        auth = resolve_session(db, credentials.credentials)
        authenticated_limit(request, auth.account.id, API_PREFIX)
        return auth
    except AuthError as exc:
        raise unauthorized() from exc


def get_current_user(auth: Authenticated = Depends(get_current_auth)):
    return auth.account


def require_admin(auth: Authenticated = Depends(get_current_auth)):
    if auth.account.role != "admin":
        raise HTTPException(status_code=403, detail="Administrator access required.")
    return auth.account


def finish_login(db, account, response):
    issued = issue_session(db, account)
    result = AuthResponse(user=public_account(account), access_token=issued.token,
                          expires_at=issued.record.expires_at.replace(tzinfo=timezone.utc))
    db.commit()
    response.headers["Cache-Control"] = "no-store"
    return result


@router.post("/guest", response_model=AuthResponse, status_code=201)
def guest(response: Response, db: Session = Depends(get_db)):
    if not ALLOW_GUESTS:
        raise HTTPException(403, "Guest access is disabled on this deployment.")
    try:
        return finish_login(db, create_account(db, "guest"), response)
    except IntegrityError as exc:
        db.rollback()
        raise HTTPException(status_code=409, detail="Account creation failed; try again.") from exc


@router.post("/register", response_model=AuthResponse, status_code=201)
def register(data: RegisterRequest, response: Response, db: Session = Depends(get_db)):
    if not ALLOW_REGISTRATION:
        raise HTTPException(403, "Public registration is disabled on this deployment.")
    name = data.display_name.strip()
    if not name:
        raise HTTPException(status_code=422, detail="Display name is required.")
    try:
        account = create_account(db, "user", password=data.password.get_secret_value(), display_name=name)
        return finish_login(db, account, response)
    except ValueError as exc:
        db.rollback()
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except IntegrityError as exc:
        db.rollback()
        raise HTTPException(status_code=409, detail="Account creation failed; try again.") from exc


@router.post("/login", response_model=AuthResponse)
def login(data: LoginRequest, response: Response, request: Request, db: Session = Depends(get_db)):
    account_login_limit(request, data.account_id)
    try:
        account = authenticate_password(db, data.account_id, data.password.get_secret_value())
        return finish_login(db, account, response)
    except AuthError as exc:
        raise unauthorized("Invalid account ID or password.") from exc


@router.get("/me", response_model=PublicAccount)
def me(response: Response, account=Depends(get_current_user)):
    response.headers["Cache-Control"] = "no-store"
    return public_account(account)


@router.post("/logout")
def logout(response: Response, auth: Authenticated = Depends(get_current_auth),
           db: Session = Depends(get_db)):
    revoke_session(db, auth)
    db.commit()
    response.headers["Cache-Control"] = "no-store"
    return {"message": "Logged out."}


@router.get("/admin-check")
def admin_check(account=Depends(require_admin)):
    return {"account_id": account.public_id, "role": account.role}
