"""multidrive: one connector over many Google Drive accounts, read only by default."""

__version__ = "0.2.1"

from .aggregator import MultiDrive
from .credentials import CredentialManager
from .cursors import CursorStore
from .drive import DriveClient
from .http import HttpClient
from .store import Account, AccountStore

__all__ = [
    "Account",
    "AccountStore",
    "CredentialManager",
    "CursorStore",
    "DriveClient",
    "HttpClient",
    "MultiDrive",
]
