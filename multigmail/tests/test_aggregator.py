"""Cross-account search: ordering, pagination, isolation, single reads."""

from __future__ import annotations

import pytest

from conftest import FakeMessage
from multigmail.errors import AccountNotFound, CursorExpired

DAY = 86_400_000


def msgs(prefix: str, days: list[int], **kw) -> list[FakeMessage]:
    return [
        FakeMessage(id=f"{prefix}{d}", internal_date=d * DAY, subject=f"{prefix} day {d}", **kw)
        for d in days
    ]


async def test_search_merges_accounts_in_global_date_order(google, build):
    google.add_mailbox("work", msgs("w", [10, 7, 4]))
    google.add_mailbox("personal", msgs("p", [9, 8, 1]))
    google.add_mailbox("side", msgs("s", [6, 5]))
    multi = build(["work", "personal", "side"])

    result = await multi.search(limit=8)
    dates = [row["date"] for row in result["results"]]
    assert dates == sorted(dates, reverse=True)
    assert [row["uid"] for row in result["results"]] == [
        "work:w10", "personal:p9", "personal:p8", "work:w7",
        "side:s6", "side:s5", "work:w4", "personal:p1",
    ]
    assert result["count"] == 8
    assert "cursor" not in result  # everything consumed
    assert "errors" not in result


async def test_pagination_yields_each_message_exactly_once(google, build):
    google.add_mailbox("work", msgs("w", list(range(1, 31))))
    google.add_mailbox("personal", msgs("p", list(range(1, 31))))
    multi = build(["work", "personal"])

    seen: list[str] = []
    cursor = None
    pages = 0
    while True:
        page = await multi.search(limit=7, cursor=cursor)
        seen.extend(row["uid"] for row in page["results"])
        cursor = page.get("cursor")
        pages += 1
        if not cursor or pages > 20:
            break

    assert len(seen) == 60
    assert len(set(seen)) == 60, "no duplicates across page boundaries"
    dates = [int(uid.split(":")[1][1:]) for uid in seen]
    assert dates == sorted(dates, reverse=True), "ordering holds across pages"


async def test_cursor_is_single_use_and_expires(google, build):
    google.add_mailbox("work", msgs("w", list(range(1, 20))))
    multi = build(["work"])
    page = await multi.search(limit=5)
    cursor = page["cursor"]
    await multi.search(limit=5, cursor=cursor)
    with pytest.raises(CursorExpired):
        await multi.search(limit=5, cursor=cursor)


async def test_one_broken_account_does_not_sink_the_search(google, build):
    google.add_mailbox("work", msgs("w", [5, 4]))
    google.add_mailbox("dead", msgs("d", [6]))
    multi = build(["work", "dead"])
    google.dead_grants.add("dead")

    result = await multi.search(limit=10)
    assert [r["uid"] for r in result["results"]] == ["work:w5", "work:w4"]
    assert result["errors"][0]["acct"] == "dead"
    assert result["errors"][0]["code"] == "reauth_required"
    assert result["errors"][0]["remedy"].startswith("multigmail auth add")


async def test_search_scoped_to_named_accounts(google, build):
    google.add_mailbox("work", msgs("w", [5]))
    google.add_mailbox("personal", msgs("p", [6]))
    multi = build(["work", "personal"])

    result = await multi.search(accounts=["work"], limit=10)
    assert result["accounts"] == ["work"]
    assert [r["uid"] for r in result["results"]] == ["work:w5"]

    with pytest.raises(AccountNotFound):
        await multi.search(accounts=["ghost"])


async def test_query_is_forwarded_to_every_account(google, build):
    google.add_mailbox("work", [FakeMessage("w1", 5 * DAY, subject="invoice 42")])
    google.add_mailbox("personal", [FakeMessage("p1", 6 * DAY, subject="lunch")])
    multi = build(["work", "personal"])

    result = await multi.search(query="subject:invoice", limit=10)
    assert [r["uid"] for r in result["results"]] == ["work:w1"]


async def test_hydration_is_lazy(google, build):
    """A limit of 3 must not hydrate 60 messages just because they exist."""
    google.add_mailbox("work", msgs("w", list(range(1, 31))))
    google.add_mailbox("personal", msgs("p", list(range(1, 31))))
    multi = build(["work", "personal"])

    await multi.search(limit=3)
    gets = [c for c in google.gmail_calls if c.count("/") == 2]
    assert len(gets) <= 20, f"over-fetched {len(gets)} messages for a 3-result page"


async def test_thread_mode_collapses_conversations(google, build):
    google.add_mailbox(
        "work",
        [
            FakeMessage("m1", 1 * DAY, thread_id="t1", subject="Re: plan", sender="a@x.com"),
            FakeMessage("m2", 5 * DAY, thread_id="t1", subject="Re: plan", sender="b@x.com"),
            FakeMessage("m3", 3 * DAY, thread_id="t2", subject="other"),
        ],
    )
    multi = build(["work"])

    result = await multi.search(kind="threads", limit=10)
    rows = result["results"]
    assert [r["uid"] for r in rows] == ["work:t1", "work:t2"]
    assert rows[0]["messages"] == 2
    assert rows[0]["date"].startswith("1970-01-06")  # newest message in the thread
    assert set(rows[0]["participants"]) == {"a@x.com", "b@x.com"}


async def test_get_message_returns_body_and_attachments(google, build):
    google.add_mailbox(
        "work",
        [
            FakeMessage(
                "m1", DAY, body="full text here", attachments=[{"id": "a1", "name": "x.pdf"}]
            )
        ],
    )
    multi = build(["work"])

    msg = await multi.get_message("work:m1")
    assert msg["body"] == "full text here"
    assert msg["attachments"][0]["name"] == "x.pdf"

    raw = await multi.get_message("work:m1", fmt="raw")
    assert raw["raw"]


async def test_get_message_rejects_unknown_account_and_bad_uid(google, build):
    google.add_mailbox("work", msgs("w", [1]))
    multi = build(["work"])
    with pytest.raises(AccountNotFound):
        await multi.get_message("ghost:m1")
    with pytest.raises(ValueError):
        await multi.get_message("garbage")


async def test_get_thread_returns_messages_oldest_first(google, build):
    google.add_mailbox(
        "work",
        [
            FakeMessage("m1", 1 * DAY, thread_id="t1", body="first"),
            FakeMessage("m2", 5 * DAY, thread_id="t1", body="second"),
        ],
    )
    multi = build(["work"])
    thread = await multi.get_thread("work:t1")
    assert thread["count"] == 2
    assert [m["body"] for m in thread["messages"]] == ["first", "second"]


async def test_attachment_download(google, build):
    google.add_mailbox(
        "work", [FakeMessage("m1", DAY, attachments=[{"id": "a1", "name": "x.pdf"}])]
    )
    multi = build(["work"])
    att = await multi.get_attachment("work:m1", "a1")
    assert att["acct"] == "work" and att["data"]


async def test_labels_are_reported_per_account_with_errors(google, build):
    google.add_mailbox("work", msgs("w", [1]))
    google.add_mailbox("dead", msgs("d", [1]))
    multi = build(["work", "dead"])
    google.dead_grants.add("dead")

    result = await multi.labels()
    assert result["accounts"]["work"][0]["id"] == "INBOX"
    assert "dead" not in result["accounts"]
    assert result["errors"][0]["acct"] == "dead"


async def test_status_probes_every_account_without_raising(google, build):
    google.add_mailbox("work", msgs("w", [1, 2]))
    google.add_mailbox("dead", msgs("d", [1]))
    multi = build(["work", "dead"])
    google.dead_grants.add("dead")

    status = await multi.status()
    rows = {row["alias"]: row for row in status["accounts"]}
    assert status["count"] == 2 and status["healthy"] == 1
    assert rows["work"]["ok"] is True and rows["work"]["messages_total"] == 2
    assert rows["dead"]["ok"] is False and rows["dead"]["code"] == "reauth_required"
    assert "refresh_token" not in rows["work"]


async def test_status_without_probe_makes_no_network_calls(google, build):
    google.add_mailbox("work", msgs("w", [1]))
    multi = build(["work"])
    status = await multi.status(probe=False)
    assert status["count"] == 1
    assert google.gmail_calls == [] and google.token_calls == []


async def test_empty_mailboxes_return_cleanly(google, build):
    google.add_mailbox("work", [])
    multi = build(["work"])
    result = await multi.search(limit=10)
    assert result["results"] == [] and "cursor" not in result


async def test_search_bodies_use_full_format_and_carry_attachments(google, build):
    """format=metadata has no body: include_body must hydrate with format=full."""
    google.add_mailbox(
        "work",
        [FakeMessage("m1", DAY, body="the invoice", attachments=[{"id": "a1", "name": "i.pdf"}])],
    )
    multi = build(["work"])

    plain = await multi.search(limit=5)
    assert "body" not in plain["results"][0]
    assert google.formats == ["metadata"], "rows without bodies must stay cheap"

    google.formats.clear()
    full = await multi.search(limit=5, include_body=True)
    row = full["results"][0]
    assert "the invoice" in row["body"]
    assert [a["name"] for a in row["attachments"]] == ["i.pdf"]
    assert google.formats == ["full"]


async def test_cursor_opened_without_bodies_returns_bodies_when_asked(google, build):
    google.add_mailbox("work", msgs("w", list(range(1, 13)), body="text here"))
    multi = build(["work"])

    first = await multi.search(limit=3)
    assert all("body" not in r for r in first["results"])
    second = await multi.search(limit=5, cursor=first["cursor"], include_body=True)
    assert second["count"] == 5
    assert all("text here" in r["body"] for r in second["results"])
    seen = [r["uid"] for r in first["results"] + second["results"]]
    assert len(seen) == len(set(seen)), "re-fetching leftovers must not duplicate rows"


async def test_unreadable_messages_are_reported_not_silently_dropped(google, build):
    google.add_mailbox("work", msgs("w", [1, 2, 3, 4]))
    multi = build(["work"])
    google.fail_ids["w2"] = 500

    result = await multi.search(limit=10)
    assert {r["uid"] for r in result["results"]} == {"work:w1", "work:w3", "work:w4"}
    assert len(result["errors"]) == 1
    err = result["errors"][0]
    assert err["acct"] == "work" and "1 message(s) skipped" in err["message"]


async def test_message_deleted_between_list_and_get_is_not_an_error(google, build):
    google.add_mailbox("work", msgs("w", [1, 2, 3]))
    multi = build(["work"])
    google.fail_ids["w2"] = 404

    result = await multi.search(limit=10)
    assert result["count"] == 2
    assert "errors" not in result


async def test_account_whose_messages_all_fail_is_reported_and_others_return(google, build):
    google.add_mailbox("work", msgs("w", [1, 2]))
    google.add_mailbox("home", msgs("h", [3, 4]))
    multi = build(["work", "home"])
    google.fail_ids.update({"w1": 403, "w2": 403})

    result = await multi.search(limit=10)
    assert {r["acct"] for r in result["results"]} == {"home"}
    assert [e["acct"] for e in result["errors"]] == ["work"]
    assert "cursor" not in result, "a failed account must not keep the search open"
