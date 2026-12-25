"""Encryption of credentials at rest.

Refresh tokens are long-lived bearer credentials for a mailbox, so they never
touch disk in cleartext. Key resolution order:

1. MULTIGMAIL_MASTER_KEY  -- urlsafe-base64 32-byte Fernet key (secret managers, CI)
2. MULTIGMAIL_PASSPHRASE  -- scrypt-derived key, salt stored beside the store
3. master.key file        -- generated on first use, mode 0600
"""

from __future__ import annotations

import base64
import contextlib
import json
import os
import tempfile
import time
import uuid
from pathlib import Path

from cryptography.fernet import Fernet, InvalidToken
from cryptography.hazmat.primitives.kdf.scrypt import Scrypt

from . import config
from .errors import ConfigError

_SCRYPT_N = 2**15
_SCRYPT_R = 8
_SCRYPT_P = 1


def _derive_from_passphrase(passphrase: str, salt_file: Path) -> bytes:
    if salt_file.exists():
        salt = salt_file.read_bytes()
    else:
        salt = os.urandom(16)
        write_private(salt_file, salt)
    kdf = Scrypt(salt=salt, length=32, n=_SCRYPT_N, r=_SCRYPT_R, p=_SCRYPT_P)
    return base64.urlsafe_b64encode(kdf.derive(passphrase.encode()))


def write_private(path: Path, data: bytes) -> None:
    """Write privately from the moment the file exists (no widen-then-narrow window).

    The temp file is unique per call, so two processes saving the same store --
    the MCP server and a CLI command -- can never share one temp file and install
    each other's half-written blob. On Unix mkstemp creates it 0600; on Windows
    it is created with a protected user/SYSTEM-only DACL (POSIX modes mean
    nothing there).
    """
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    if os.name == "nt":
        fd = None
        tmp = str(path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp"))
    else:
        fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.", suffix=".tmp")
    try:
        if fd is None:
            _write_windows_private(Path(tmp), data)
        else:
            try:
                _write_all(fd, data)
                os.fsync(fd)
            finally:
                os.close(fd)
        _retry_sharing(lambda: os.replace(tmp, path))
    except BaseException:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(tmp)
        raise


def create_private(path: Path, data: bytes) -> None:
    """Create a NEW private file: refuse if anything, file or link, holds the name."""
    if os.name == "nt":
        _write_windows_private(path, data)
        return
    # O_EXCL: never replace an existing file, and never follow a planted symlink.
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        _write_all(fd, data)
    finally:
        os.close(fd)


def _write_all(fd: int, data: bytes) -> None:
    view = memoryview(data)
    while view:
        view = view[os.write(fd, view):]


def _retry_sharing(fn):
    """Windows refuses to replace a file another handle has open, or to open one that
    is mid-replace (PermissionError); those windows are brief, so retry for ~1 s."""
    for attempt in range(100):
        try:
            return fn()
        except PermissionError:
            if os.name != "nt" or attempt == 99:
                raise
            time.sleep(0.01)


def _write_windows_private(path: Path, data: bytes) -> None:
    """CREATE_NEW with a protected user/SYSTEM-only DACL; fails if the name exists."""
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
        win32con.CREATE_NEW,
        # Open-reparse-point: a planted link at this name makes CREATE_NEW fail
        # instead of being followed.
        win32con.FILE_ATTRIBUTE_NORMAL | win32file.FILE_FLAG_OPEN_REPARSE_POINT,
        None,
    )
    try:
        win32file.WriteFile(handle, data)
        win32file.FlushFileBuffers(handle)
    finally:
        handle.Close()


def load_key() -> bytes:
    env_key = os.environ.get(config.ENV_MASTER_KEY)
    if env_key:
        key = env_key.strip().encode()
        try:
            Fernet(key)
        except Exception as exc:
            raise ConfigError(
                f"{config.ENV_MASTER_KEY} is not a valid Fernet key "
                "(urlsafe base64 of 32 bytes); generate one with "
                "`multigmail keygen`"
            ) from exc
        return key

    passphrase = os.environ.get(config.ENV_PASSPHRASE)
    if passphrase:
        return _derive_from_passphrase(passphrase, config.home() / "salt.bin")

    path = config.key_path()
    if path.exists():
        return path.read_bytes().strip()
    key = Fernet.generate_key()
    write_private(path, key)
    return key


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
        raw = _retry_sharing(self.path.read_bytes)
        if not raw:
            return dict(default or {})
        try:
            plain = Fernet(self.key).decrypt(raw)
        except InvalidToken as exc:
            raise ConfigError(
                f"cannot decrypt {self.path}: wrong master key or passphrase. "
                "The file is intact -- supply the original key rather than deleting it."
            ) from exc
        return json.loads(plain)

    def write(self, data: dict) -> None:
        blob = Fernet(self.key).encrypt(json.dumps(data, separators=(",", ":")).encode())
        write_private(self.path, blob)
