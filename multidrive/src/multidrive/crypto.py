"""Encryption of credentials at rest (same scheme as multigmail).

Refresh tokens are long-lived bearer credentials for a Drive, so they never touch
disk in cleartext. Key resolution order:

1. MULTIDRIVE_MASTER_KEY  -- urlsafe-base64 32-byte Fernet key (secret managers, CI)
2. MULTIDRIVE_PASSPHRASE  -- scrypt-derived key, salt stored beside the store
3. master.key file        -- generated on first use, private to the user

`foreign_key` resolves another store's key the same way (used to read multigmail's
OAuth client) but never creates anything in that store.
"""

from __future__ import annotations

import base64
import json
import os
import uuid
from pathlib import Path

from cryptography.fernet import Fernet, InvalidToken
from cryptography.hazmat.primitives.kdf.scrypt import Scrypt

from . import config
from .errors import ConfigError

_SCRYPT_N = 2**15
_SCRYPT_R = 8
_SCRYPT_P = 1


def _scrypt(passphrase: str, salt: bytes) -> bytes:
    kdf = Scrypt(salt=salt, length=32, n=_SCRYPT_N, r=_SCRYPT_R, p=_SCRYPT_P)
    return base64.urlsafe_b64encode(kdf.derive(passphrase.encode()))


def _derive_from_passphrase(passphrase: str, salt_file: Path) -> bytes:
    if salt_file.exists():
        salt = salt_file.read_bytes()
    else:
        salt = os.urandom(16)
        write_private(salt_file, salt)
    return _scrypt(passphrase, salt)


def write_private(path: Path, data: bytes) -> None:
    """Create privately: 0600 on Unix, protected user/SYSTEM DACL on Windows."""
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    tmp = path.with_name(path.name + "." + uuid.uuid4().hex + ".tmp")
    try:
        if os.name == "nt":
            _write_windows_private(tmp, data)
        else:
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "wb") as output:
                output.write(data)
                output.flush()
                os.fsync(output.fileno())
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def _write_windows_private(path: Path, data: bytes) -> None:
    import ntsecuritycon
    import pywintypes
    import win32api
    import win32con
    import win32file
    import win32security

    token = win32security.OpenProcessToken(win32api.GetCurrentProcess(), win32con.TOKEN_QUERY)
    try:
        user = win32security.GetTokenInformation(token, win32security.TokenUser)[0]
    finally:
        token.Close()
    acl = win32security.ACL()
    for sid in (user, win32security.ConvertStringSidToSid("S-1-5-18")):
        acl.AddAccessAllowedAce(win32security.ACL_REVISION, ntsecuritycon.FILE_ALL_ACCESS, sid)
    descriptor = win32security.SECURITY_DESCRIPTOR()
    descriptor.SetSecurityDescriptorDacl(1, acl, 0)
    descriptor.SetSecurityDescriptorControl(
        win32security.SE_DACL_PROTECTED, win32security.SE_DACL_PROTECTED
    )
    attributes = pywintypes.SECURITY_ATTRIBUTES()
    attributes.SECURITY_DESCRIPTOR = descriptor
    handle = win32file.CreateFile(
        str(path), win32con.GENERIC_WRITE, 0, attributes,
        win32con.CREATE_NEW, win32con.FILE_ATTRIBUTE_NORMAL, None,
    )
    try:
        win32file.WriteFile(handle, data)
        win32file.FlushFileBuffers(handle)
    finally:
        handle.Close()


def _validated(raw: str, env_name: str) -> bytes:
    key = raw.strip().encode()
    try:
        Fernet(key)
    except Exception as exc:
        raise ConfigError(
            f"{env_name} is not a valid Fernet key (urlsafe base64 of 32 bytes)"
        ) from exc
    return key


def load_key() -> bytes:
    env_key = os.environ.get(config.ENV_MASTER_KEY)
    if env_key:
        return _validated(env_key, config.ENV_MASTER_KEY)

    passphrase = os.environ.get(config.ENV_PASSPHRASE)
    if passphrase:
        return _derive_from_passphrase(passphrase, config.home() / "salt.bin")

    path = config.key_path()
    if path.exists():
        return path.read_bytes().strip()
    key = Fernet.generate_key()
    write_private(path, key)
    return key


def foreign_key(store_home: Path, master_env: str, passphrase_env: str) -> bytes:
    """Resolve another store's key exactly as that store would, without creating anything.

    Used for `auth configure --import-multigmail`: multigmail's key comes from
    MULTIGMAIL_MASTER_KEY, else MULTIGMAIL_PASSPHRASE with its salt.bin, else its
    master.key. A missing key is an error here, never a reason to generate one.
    """
    env_key = os.environ.get(master_env)
    if env_key:
        return _validated(env_key, master_env)
    passphrase = os.environ.get(passphrase_env)
    if passphrase:
        salt_file = store_home / "salt.bin"
        if not salt_file.exists():
            raise ConfigError(f"{passphrase_env} is set but {salt_file} does not exist")
        return _scrypt(passphrase, salt_file.read_bytes())
    key_file = store_home / "master.key"
    if not key_file.exists():
        raise ConfigError(
            f"no key found for {store_home}: set {master_env} or {passphrase_env}, "
            f"or point at a store that has master.key"
        )
    return key_file.read_bytes().strip()


class SecretFile:
    """A JSON document encrypted at rest with Fernet."""

    def __init__(self, path: Path, key: bytes | None = None):
        self.path = path
        self._key = key

    @property
    def key(self) -> bytes:
        if self._key is None:
            self._key = load_key()
        return self._key

    def read(self, default: dict | None = None) -> dict:
        if not self.path.exists():
            return dict(default or {})
        raw = self.path.read_bytes()
        if not raw:
            return dict(default or {})
        try:
            plain = Fernet(self.key).decrypt(raw)
        except InvalidToken as exc:
            raise ConfigError(
                f"cannot decrypt {self.path}: wrong master key or passphrase. "
                "The file is intact; supply the original key rather than deleting it."
            ) from exc
        return json.loads(plain)

    def write(self, data: dict) -> None:
        blob = Fernet(self.key).encrypt(json.dumps(data, separators=(",", ":")).encode())
        write_private(self.path, blob)
