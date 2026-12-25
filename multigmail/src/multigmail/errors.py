"""Exception hierarchy. Every failure mode a caller may want to branch on has a class."""

from __future__ import annotations


class MultiGmailError(Exception):
    """Base class for all connector errors."""

    code = "error"

    def as_dict(self) -> dict:
        return {"code": self.code, "message": str(self)}


class ConfigError(MultiGmailError):
    code = "config_error"


class AccountNotFound(MultiGmailError):
    code = "account_not_found"


class AccountExists(MultiGmailError):
    code = "account_exists"


class AuthError(MultiGmailError):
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
        d["remedy"] = f"multigmail auth add --alias {self.alias} --reauth"
        return d


class ApiError(MultiGmailError):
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
    code = "rate_limited"


class CursorExpired(MultiGmailError):
    code = "cursor_expired"


class BadRequest(MultiGmailError):
    """The caller passed an argument the connector refuses (e.g. an unsafe path)."""

    code = "bad_request"


class TooLarge(MultiGmailError):
    code = "too_large"


class DraftsNotEnabled(MultiGmailError):
    """The account was connected read-only; drafting needs a one-time re-consent."""

    code = "drafts_not_enabled"


class ManageNotEnabled(MultiGmailError):
    """Labels/filters need the opt-in manage tier (one `--manage` re-consent)."""

    code = "manage_not_enabled"


class ContactsNotEnabled(MultiGmailError):
    """Contacts need the opt-in contacts tier (one `--contacts` re-consent)."""

    code = "contacts_not_enabled"


class SendNotEnabled(MultiGmailError):
    """Sending a saved draft needs the per-account send switch (`multigmail auth send`)."""

    code = "send_not_enabled"


class ForbiddenOperation(MultiGmailError):
    """A Gmail call outside the read + draft surface was attempted."""

    code = "forbidden_operation"
