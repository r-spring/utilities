"""Per-account Google Contacts (People API) read surface. Read-only.

Every People call goes through PeopleClient._get, which accepts only the paths in
READ_PATHS and only GET. There is no create, update or delete method, and
tests/test_people.py greps this module for write verbs so one cannot be added
quietly. The grant is contacts.readonly; see config.CONTACTS_READONLY_SCOPE.

Like GmailClient._call, a request that gets a 401 refreshes the token once and
replays, so an expired access token is not a re-authorization prompt.
"""

from __future__ import annotations

from .config import PEOPLE_API
from .credentials import CredentialManager
from .errors import ApiError, ForbiddenOperation
from .http import HttpClient

SEARCH_PATH = "/people:searchContacts"
READ_PATHS = frozenset({SEARCH_PATH})
# Fields returned per contact. The People API requires an explicit readMask.
READ_MASK = "names,emailAddresses,phoneNumbers"


def summarize(person: dict) -> dict:
    """Terse, model-facing view of one person: name, emails, phones, resource id."""
    names = person.get("names") or []
    name = names[0].get("displayName") if names else None
    return {
        "resource": person.get("resourceName"),
        "name": name,
        "emails": [e.get("value") for e in person.get("emailAddresses") or [] if e.get("value")],
        "phones": [p.get("value") for p in person.get("phoneNumbers") or [] if p.get("value")],
    }


class PeopleClient:
    def __init__(self, alias: str, creds: CredentialManager, http: HttpClient):
        self.alias = alias
        self.creds = creds
        self.http = http

    async def _get(self, path: str, params: dict) -> dict:
        if path not in READ_PATHS:
            raise ForbiddenOperation(f"{path} is outside the contacts read surface")
        token = await self.creds.access_token(self.alias)
        url = f"{PEOPLE_API}{path}"
        headers = {"Authorization": f"Bearer {token}", "Accept": "application/json"}
        try:
            return await self.http.request_json("GET", url, headers=headers, params=params)
        except ApiError as exc:
            if exc.status != 401:
                raise
        token = await self.creds.access_token(self.alias, rejected=token)
        headers["Authorization"] = f"Bearer {token}"
        return await self.http.request_json("GET", url, headers=headers, params=params)

    async def search(self, query: str, page_size: int = 10) -> list[dict]:
        """People whose name, email or phone matches `query` (people:searchContacts)."""
        data = await self._get(
            SEARCH_PATH, {"query": query, "readMask": READ_MASK, "pageSize": page_size}
        )
        return [summarize(r.get("person") or {}) for r in data.get("results") or []]
