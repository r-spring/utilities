"""Exception hierarchy. Every failure mode a caller may want to branch on has a class."""

from __future__ import annotations


class MultiDriveError(Exception):
    """Base class for all connector errors."""

    code = "error"

    def as_dict(self) -> dict:
        return {"code": self.code, "message": str(self)}


class ConfigError(MultiDriveError):
    code = "config_error"


class AccountNotFound(MultiDriveError):
    code = "account_not_found"


class AccountExists(MultiDriveError):
    code = "account_exists"


class AuthError(MultiDriveError):
    """Token acquisition failed for a reason that may be transient."""

    code = "auth_error"


class ReauthRequired(AuthError):
    """Refresh token is dead (revoked/expired/password change).

    This is the only condition that forces a human back through the browser,
    and it is scoped to a single account.
    """

    code = "reauth_required"

    def __init__(self, alias: str, detail: str = ""):
        self.alias = alias
        self.detail = detail
        msg = f"account {alias!r} needs one-time re-authorization"
        if detail:
            msg += f": {detail}"
        super().__init__(msg)

    def as_dict(self) -> dict:
        d = super().as_dict()
        d["alias"] = self.alias
        d["remedy"] = f"multidrive auth add --alias {self.alias} --reauth"
        return d


class ApiError(MultiDriveError):
    code = "api_error"

    def __init__(self, message: str, status: int | None = None, payload: dict | None = None):
        super().__init__(message)
        self.status = status
        self.payload = payload or {}

    def as_dict(self) -> dict:
        d = super().as_dict()
        d["status"] = self.status
        return d


class RateLimited(ApiError):
    """429, or 403 rateLimitExceeded/userRateLimitExceeded, after the retry budget ran out."""

    code = "rate_limited"


class PermissionDenied(ApiError):
    """A real 403 (insufficientPermissions, forbidden, ...). Never retried."""

    code = "forbidden"


class NotFound(ApiError):
    code = "not_found"


class DriveApiDisabled(ApiError):
    """403 accessNotConfigured: the OAuth client's Cloud project has the Drive API off."""

    code = "drive_api_disabled"


class ExportTooLarge(ApiError):
    """Google refuses to export native files above its export size limit."""

    code = "export_too_large"


class DocsApiDisabled(ApiError):
    """403 accessNotConfigured from docs.googleapis.com: the Docs API is off in the project."""

    code = "docs_api_disabled"


class WriteUncertain(ApiError):
    """A write got no clear answer (network failure or 5xx). It is never retried."""

    code = "write_uncertain"


class CursorExpired(MultiDriveError):
    code = "cursor_expired"


class ForbiddenOperation(MultiDriveError):
    """A request outside the allowed set was attempted and never sent.

    Reads allow only HTTP GET to a Drive read endpoint. Writes allow only the three
    operations in `http.WRITE_RULES`.
    """

    code = "forbidden_operation"


class WriteNotEnabled(MultiDriveError):
    """The account is on the read only tier. Only its holder can change that."""

    code = "write_not_enabled"

    def __init__(self, alias: str, reason: str = ""):
        self.alias = alias
        self.reason = reason
        msg = f"account {alias!r} is read only"
        if reason:
            msg += f": {reason}"
        else:
            msg += (
                "; its holder turns writing on in a terminal with: "
                f"multidrive auth add --alias {alias} --reauth --write"
            )
        super().__init__(msg)

    def as_dict(self) -> dict:
        d = super().as_dict()
        d["alias"] = self.alias
        if not self.reason:
            d["remedy"] = f"multidrive auth add --alias {self.alias} --reauth --write"
        return d


class WriteDisabled(MultiDriveError):
    """MULTIDRIVE_WRITE=off: this process refuses every write tool."""

    code = "write_disabled"


class Conflict(MultiDriveError):
    """The file changed after the caller read it. Nothing was written."""

    code = "conflict"


class WriteRefused(MultiDriveError):
    """A write tool declined before sending anything. `code` says why."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


class ReadRefused(MultiDriveError):
    """drive_read cannot render this file as text. `code` says why."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


class TooLarge(MultiDriveError):
    code = "too_large"
