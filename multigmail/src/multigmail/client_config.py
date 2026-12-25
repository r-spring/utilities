"""Explicit default OAuth client, separate from already-authorized mailboxes."""

from . import config
from .crypto import SecretFile
from .errors import ConfigError


def client_file() -> SecretFile:
    return SecretFile(config.home() / "oauth-client.enc")


def configure_client(client_id: str, client_secret: str, audience: str, domain: str | None):
    domain = (domain or "").strip().lower()
    if audience == "internal" and (not domain or domain in {"gmail.com", "googlemail.com"}):
        raise ConfigError("An internal OAuth client requires its Workspace --domain")
    client_file().write({
        "client_id": client_id, "client_secret": client_secret,
        "audience": audience, "domain": domain,
    })


def configured_client(email: str | None) -> tuple[str, str]:
    record = client_file().read({})
    if not record:
        raise ConfigError(
            "No default OAuth client configured. For mixed personal/work Gmail, create an "
            "External OAuth app and Desktop app client, then run: multigmail auth configure "
            "--client-secrets client.json --audience external. Existing mailbox clients are "
            "not silently reused; --client-account ALIAS selects one explicitly."
        )
    if record["audience"] == "internal":
        if not email or email.rsplit("@", 1)[-1].lower() != record["domain"]:
            raise ConfigError(
                f"Configured OAuth client is internal to {record['domain']}. "
                "Use an External OAuth app for personal Gmail or another organization. "
                "Changing this local setting alone does not change Google's audience."
            )
    return record["client_id"], record["client_secret"]
