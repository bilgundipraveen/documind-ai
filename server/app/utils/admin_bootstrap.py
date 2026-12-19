"""Create ADMIN001 locally, with an interactive password prompt. Never resets it."""
import sys
from getpass import getpass

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError

from app.database import SessionLocal, User, initialize_database
from app.utils.admin_audit import AdminAuditEvent  # register table with Base
from app.utils.auth_service import create_admin, validate_password


def main():
    initialize_database()
    with SessionLocal() as db:
        if db.scalar(select(User.id).where(User.public_id == "ADMIN001")) is not None:
            print("ADMIN001 already exists. Use your existing password. No changes made.")
            return
    if not sys.stdin.isatty():
        raise SystemExit("Run this command in an interactive terminal.")
    password = getpass("New administrator password (15–128 characters): ")
    confirmation = getpass("Confirm password: ")
    if password != confirmation:
        raise SystemExit("Passwords do not match. No account created.")
    try:
        validate_password(password)
        with SessionLocal.begin() as db:
            create_admin(db, password)
    except (ValueError, IntegrityError) as exc:
        raise SystemExit("Administrator creation failed. Verify the password requirements or whether ADMIN001 already exists.") from None
    print("Administrator ADMIN001 created. Sign in using the Admin tab.")


if __name__ == "__main__":
    main()
