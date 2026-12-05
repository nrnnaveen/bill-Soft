import base64
import hashlib
import hmac
import json
import os
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from typing import Optional

from fastapi import Depends, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy.orm import Session

from ..database import get_db
from ..models import User

_PBKDF2_ITERATIONS = 120_000
_TOKEN_TTL_SECONDS = 60 * 60 * 24 * 30
_DEFAULT_DEV_SECRET = "shop-billing-dev-secret-change-in-production"

# Short-lived in-memory cache for verified Supabase tokens (keyed by sha256(token))
_SUPABASE_TOKEN_CACHE: dict[str, tuple[float, "AuthenticatedIdentity"]] = {}
_SUPABASE_CACHE_TTL = 30.0

security_scheme = HTTPBearer(auto_error=False)


@dataclass
class AuthenticatedIdentity:
    auth_uid: str
    email: Optional[str] = None
    full_name: Optional[str] = None
    role: str = "owner"
    provider: str = "local"  # "supabase" or "local"
    local_user: Optional[User] = None


def _get_secret_key() -> bytes:
    secret = (
        os.getenv("AUTH_SECRET_KEY")
        or os.getenv("SUPABASE_SERVICE_ROLE_KEY")
        or _DEFAULT_DEV_SECRET
    )
    return secret.encode("utf-8")


def hash_password(password: str) -> str:
    salt = os.urandom(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, _PBKDF2_ITERATIONS)
    return f"pbkdf2_sha256${_PBKDF2_ITERATIONS}${salt.hex()}${dk.hex()}"


def verify_password(password: str, stored_hash: str) -> bool:
    try:
        parts = stored_hash.split("$")
        if len(parts) != 4 or parts[0] != "pbkdf2_sha256":
            return False
        iterations = int(parts[1])
        salt = bytes.fromhex(parts[2])
        expected = bytes.fromhex(parts[3])
        actual = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations)
        return hmac.compare_digest(actual, expected)
    except Exception:
        return False


def create_access_token(user: User) -> str:
    payload = {
        "sub": f"local:{user.id}",
        "username": user.username,
        "role": user.role,
        "exp": int(time.time()) + _TOKEN_TTL_SECONDS,
    }
    payload_bytes = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    b64_payload = base64.urlsafe_b64encode(payload_bytes).decode("ascii").rstrip("=")
    sig = hmac.new(_get_secret_key(), b64_payload.encode("ascii"), hashlib.sha256).digest()
    b64_sig = base64.urlsafe_b64encode(sig).decode("ascii").rstrip("=")
    return f"{b64_payload}.{b64_sig}"


def decode_access_token(token: str) -> Optional[dict]:
    try:
        parts = token.split(".")
        if len(parts) != 2:
            return None
        b64_payload, b64_sig = parts
        expected_sig = hmac.new(
            _get_secret_key(), b64_payload.encode("ascii"), hashlib.sha256
        ).digest()
        expected_b64 = base64.urlsafe_b64encode(expected_sig).decode("ascii").rstrip("=")
        if not hmac.compare_digest(b64_sig, expected_b64):
            return None
        padding = "=" * (-len(b64_payload) % 4)
        payload = json.loads(base64.urlsafe_b64decode(b64_payload + padding).decode("utf-8"))
        if payload.get("exp", 0) < int(time.time()):
            return None
        return payload
    except Exception:
        return None


def _b64url_decode(segment: str) -> bytes:
    padding = "=" * (-len(segment) % 4)
    return base64.urlsafe_b64decode(segment + padding)


def verify_supabase_jwt_hs256(token: str, jwt_secret: str, expected_supabase_url: str = "") -> Optional[AuthenticatedIdentity]:
    """Verifies a Supabase HS256 JWT locally (signature, exp, aud, iss, sub)."""
    try:
        parts = token.split(".")
        if len(parts) != 3:
            return None
        b64_hdr, b64_payload, b64_sig = parts
        header = json.loads(_b64url_decode(b64_hdr).decode("utf-8"))
        if header.get("alg") != "HS256":
            return None

        signing_input = f"{b64_hdr}.{b64_payload}".encode("ascii")
        expected_sig = hmac.new(jwt_secret.encode("utf-8"), signing_input, hashlib.sha256).digest()
        expected_b64 = base64.urlsafe_b64encode(expected_sig).decode("ascii").rstrip("=")
        if not hmac.compare_digest(b64_sig, expected_b64):
            return None

        claims = json.loads(_b64url_decode(b64_payload).decode("utf-8"))
        now = int(time.time())
        if claims.get("exp", 0) <= now:
            return None
        if claims.get("aud") != "authenticated":
            return None
        sub = claims.get("sub")
        if not sub or not isinstance(sub, str):
            return None

        if expected_supabase_url:
            expected_iss = expected_supabase_url.rstrip("/") + "/auth/v1"
            if claims.get("iss") != expected_iss:
                return None

        user_meta = claims.get("user_metadata") or {}
        return AuthenticatedIdentity(
            auth_uid=sub,
            email=claims.get("email"),
            full_name=user_meta.get("full_name") or claims.get("email"),
            role=claims.get("role") or "authenticated",
            provider="supabase",
        )
    except Exception:
        return None


def verify_supabase_token_via_api(token: str, supabase_url: str, api_key: str) -> Optional[AuthenticatedIdentity]:
    """Verifies a Supabase access token against Supabase Auth /auth/v1/user."""
    token_digest = hashlib.sha256(token.encode("utf-8")).hexdigest()
    cached = _SUPABASE_TOKEN_CACHE.get(token_digest)
    now = time.time()
    if cached and cached[0] > now:
        return cached[1]

    url = f"{supabase_url.rstrip('/')}/auth/v1/user"
    req = urllib.request.Request(
        url,
        headers={
            "apikey": api_key,
            "Authorization": f"Bearer {token}",
        },
        method="GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            if resp.status != 200:
                return None
            data = json.loads(resp.read().decode("utf-8"))
            uid = data.get("id")
            if not uid:
                return None
            meta = data.get("user_metadata") or {}
            identity = AuthenticatedIdentity(
                auth_uid=str(uid),
                email=data.get("email"),
                full_name=meta.get("full_name") or data.get("email"),
                role=data.get("role") or "authenticated",
                provider="supabase",
            )
            _SUPABASE_TOKEN_CACHE[token_digest] = (now + _SUPABASE_CACHE_TTL, identity)
            return identity
    except (urllib.error.URLError, urllib.error.HTTPError, Exception):
        return None


def get_current_identity(
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(security_scheme),
    db: Session = Depends(get_db),
) -> AuthenticatedIdentity:
    if not credentials or not credentials.credentials:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authentication required. Please sign in.",
        )

    token = credentials.credentials.strip()

    # 1. Try Supabase JWT verification if 3-part JWT
    if token.count(".") == 2:
        supabase_url = os.getenv("SUPABASE_URL", "").strip()
        jwt_secret = os.getenv("SUPABASE_JWT_SECRET", "").strip()
        service_or_anon_key = (
            os.getenv("SUPABASE_ANON_KEY", "").strip()
            or os.getenv("SUPABASE_SERVICE_ROLE_KEY", "").strip()
        )

        if jwt_secret:
            ident = verify_supabase_jwt_hs256(token, jwt_secret, supabase_url)
            if ident:
                return ident

        if supabase_url and service_or_anon_key:
            ident = verify_supabase_token_via_api(token, supabase_url, service_or_anon_key)
            if ident:
                return ident

        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or expired Supabase session token.",
        )

    # 2. Try local backend HMAC token (2-part token)
    payload = decode_access_token(token)
    if not payload or not payload.get("sub"):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or expired session token.",
        )

    sub = str(payload["sub"])
    uid_str = sub.split(":", 1)[1] if sub.startswith("local:") else sub
    try:
        user_id = int(uid_str)
    except ValueError:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid session subject.",
        )

    user = db.query(User).filter(User.id == user_id, User.is_active == True).first()
    if not user:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="User account not found or inactive.",
        )

    return AuthenticatedIdentity(
        auth_uid=f"local:{user.id}",
        email=user.email,
        full_name=user.full_name,
        role=user.role,
        provider="local",
        local_user=user,
    )


def get_current_user(
    identity: AuthenticatedIdentity = Depends(get_current_identity),
) -> User:
    if identity.local_user is not None:
        return identity.local_user
    raise HTTPException(
        status_code=status.HTTP_400_BAD_REQUEST,
        detail="Account is managed by Supabase Auth.",
    )
