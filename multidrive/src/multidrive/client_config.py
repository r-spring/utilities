"""Explicit default OAuth client, separate from already authorized accounts.

The client can come from a Desktop client JSON (`auth configure --client-secrets`)
or be imported from multigmail's encrypted store (`--import-multigmail`), which is
decrypted in memory only and re-encrypted under multidrive's own key.
"""

from __future__ import annotations

import re
from pathlib import Path

from . import config
from .crypto import SecretFile, foreign_key
from .errors import ConfigError


def client_file() -> SecretFile:
    return SecretFile(config.home() / "oauth-client.enc")


def project_number(client_id: str | None) -> str | None:
    """Google client ids start with the owning Cloud project's NUMBER: `<number>-xxxx...`."""
    match = re.match(r"^(\d+)-", client_id or "")
    return match.group(1) if match else None


def configure_client(
    client_id: str, client_secret: str, audience: str, domain: str | None, source: str = "json"
) -> None:
    domain = (domain or "").strip().lower()
    if audience == "internal" and (not domain or domain in {"gmail.com", "googlemail.com"}):
        raise ConfigError("An internal OAuth client requires its Workspace --domain")
    if not client_id or not client_secret:
        raise ConfigError("OAuth client record is missing client_id or client_secret")
    client_file().write({
        "client_id": client_id, "client_secret": client_secret,
        "audience": audience, "domain": domain, "source": source,
    })


def import_multigmail_client(src_home: str | Path | None = None) -> dict:
    """Copy multigmail's configured default client into multidrive's store.

    Reads `<src_home>/oauth-client.enc`, resolving multigmail's key the way
    multigmail does (MULTIGMAIL_MASTER_KEY, MULTIGMAIL_PASSPHRASE + salt.bin, or
    master.key). Nothing is written to the multigmail folder and nothing secret is
    returned: the result carries only the project number and audience.
    """
    src = Path(src_home).expanduser() if src_home else config.multigmail_home()
    enc = src / "oauth-client.enc"
    if not enc.exists():
        raise ConfigError(
            f"{enc} not found; point --import-multigmail at multigmail's home directory"
        )
    key = foreign_key(src, config.MULTIGMAIL_ENV_MASTER_KEY, config.MULTIGMAIL_ENV_PASSPHRASE)
    record = SecretFile(enc, key).read({})
    client_id, client_secret = record.get("client_id"), record.get("client_secret")
    if not client_id or not client_secret:
        raise ConfigError(f"{enc} decrypted but holds no client_id/client_secret")
    audience = record.get("audience") or "external"
    configure_client(
        client_id, client_secret, audience, record.get("domain"), source=f"multigmail:{src}"
    )
    return {"project_number": project_number(client_id), "audience": audience, "source": str(src)}


def client_summary() -> dict:
    """Non-secret description of the configured client, for `auth show`."""
    record = client_file().read({})
    if not record:
        return {"configured": False}
    return {
        "configured": True,
        "project_number": project_number(record.get("client_id")),
        "audience": record.get("audience"),
        "domain": record.get("domain") or None,
        "source": record.get("source", "json"),
    }


def configured_client(email: str | None) -> tuple[str, str]:
    record = client_file().read({})
    if not record:
        raise ConfigError(
            "No default OAuth client configured. Run: multidrive auth configure "
            "--import-multigmail (reuse multigmail's Desktop client), or multidrive auth "
            "configure --client-secrets client.json --audience external with a Desktop app "
            "client. The client's Google Cloud project must have the Drive API enabled."
        )
    if record["audience"] == "internal":
        if not email or email.rsplit("@", 1)[-1].lower() != record["domain"]:
            raise ConfigError(
                f"Configured OAuth client is internal to {record['domain']}. "
                "Use an External OAuth app for personal Gmail or another organization. "
                "Changing this local setting alone does not change Google's audience."
            )
    return record["client_id"], record["client_secret"]
