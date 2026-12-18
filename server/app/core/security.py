from datetime import UTC, datetime, timedelta

import jwt
from jwt import ExpiredSignatureError, InvalidTokenError
from pwdlib import PasswordHash
from pwdlib.hashers.bcrypt import BcryptHasher

from app.core.config import get_settings

_ph = PasswordHash((BcryptHasher(),))


def hash_password(p: str) -> str:
    if len(p.encode()) > 72:
        raise ValueError("Password too long (max 72 bytes for bcrypt)")
    return _ph.hash(p)


def verify_password(plain: str, hashed: str) -> bool:
    try:
        return _ph.verify(plain, hashed)
    except Exception:
        return False


def _encode(payload: dict, expires: timedelta) -> str:
    s = get_settings()
    now = datetime.now(UTC)
    payload = {
        **payload,
        "iat": now,
        "exp": now + expires,
        "iss": s.JWT_ISSUER,
        "aud": s.JWT_AUDIENCE,
    }
    # Algorithm is hardcoded: allowing JWT_ALGORITHM=none via env would risk
    # accepting unsigned tokens depending on PyJWT version.
    return jwt.encode(payload, s.JWT_SECRET, algorithm="HS256")


def create_access_token(sub: str, version: int | None = None) -> str:
    # role is deliberately NOT a claim: authorization always re-derives the
    # role from the DB (dependencies.get_current_user), so a stale claim in a
    # long-lived token would be misleading dead weight.
    # `version` (the user's refresh_version at issue time) IS a claim when
    # supplied: logout / password change bump refresh_version, and
    # get_current_user rejects ver-mismatched access tokens immediately —
    # so no-sid tokens (incl. portal roles via /auth/login) are no longer
    # revocation-proof for their TTL (M7).
    s = get_settings()
    payload: dict = {"sub": sub, "type": "access"}
    if version is not None:
        payload["ver"] = int(version)
    return _encode(payload, timedelta(minutes=s.ACCESS_TOKEN_EXPIRE_MINUTES))


def create_refresh_token(sub: str, version: int = 0) -> str:
    s = get_settings()
    return _encode(
        {"sub": sub, "type": "refresh", "ver": version},
        timedelta(days=s.REFRESH_TOKEN_EXPIRE_DAYS),
    )


def create_portal_access_token(sub: str, session_id: str) -> str:
    """Short-lived dashboard access token bound to a PortalSession row.

    The `sid` claim lets get_current_user reject tokens whose portal session
    was revoked (logout / password change / account disable) before expiry.
    """
    s = get_settings()
    return _encode(
        {"sub": sub, "sid": str(session_id), "type": "access"},
        timedelta(minutes=s.PORTAL_ACCESS_TOKEN_MINUTES),
    )


def create_map_assets_token(sub: str) -> str:
    return _encode({"sub": sub, "type": "map-assets"}, timedelta(minutes=5))


def decode_token(token: str) -> dict:
    """Decode + verify signature/expiry/iss/aud. Raises Unauthorized on any failure."""
    from app.core.exceptions import Unauthorized

    s = get_settings()
    try:
        return jwt.decode(
            token,
            s.JWT_SECRET,
            algorithms=["HS256"],
            issuer=s.JWT_ISSUER,
            audience=s.JWT_AUDIENCE,
        )
    except ExpiredSignatureError:
        raise Unauthorized("Token expired") from None
    except InvalidTokenError:
        raise Unauthorized("Invalid token") from None
