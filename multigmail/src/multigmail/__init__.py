"""multigmail: one connector over many Gmail accounts, read-only by default."""

from .aggregator import MultiGmail
from .credentials import CredentialManager
from .cursors import CursorStore
from .gmail import GmailClient
from .http import HttpClient
from .store import Account, AccountStore

__version__ = "0.2.0"
__all__ = [
    "Account",
    "AccountStore",
    "CredentialManager",
    "CursorStore",
    "GmailClient",
    "HttpClient",
    "MultiGmail",
]
