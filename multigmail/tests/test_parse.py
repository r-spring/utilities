import pytest

from conftest import FakeMessage, b64
from multigmail.parse import (
    extract_body,
    headers_of,
    html_to_text,
    iso_date,
    make_uid,
    split_uid,
    summarize,
)


def test_uid_roundtrip():
    assert split_uid(make_uid("work", "abc123")) == ("work", "abc123")
    with pytest.raises(ValueError):
        split_uid("no-separator")
    with pytest.raises(ValueError):
        split_uid("work:")


def test_iso_date_handles_junk():
    assert iso_date("1700000000000") == "2023-11-14T22:13:20Z"
    assert iso_date(None) is None
    assert iso_date("garbage") is None


def test_headers_are_lowercased_first_wins():
    payload = {"headers": [{"name": "Subject", "value": "a"}, {"name": "subject", "value": "b"}]}
    assert headers_of(payload)["subject"] == "a"


def test_extract_body_prefers_plain_text_and_lists_attachments():
    payload = {
        "mimeType": "multipart/mixed",
        "parts": [
            {"mimeType": "text/html", "body": {"data": b64("<p>html</p>")}},
            {"mimeType": "text/plain", "body": {"data": b64("plain wins")}},
            {
                "mimeType": "application/pdf",
                "filename": "report.pdf",
                "body": {"attachmentId": "att1", "size": 99},
            },
        ],
    }
    result = extract_body(payload)
    assert result["body"] == "plain wins"
    assert result["attachments"] == [
        {"id": "att1", "name": "report.pdf", "mime": "application/pdf", "size": 99}
    ]


def test_extract_body_falls_back_to_html_and_walks_nested_parts():
    payload = {
        "mimeType": "multipart/mixed",
        "parts": [
            {
                "mimeType": "multipart/alternative",
                "parts": [
                    {
                        "mimeType": "text/html",
                        "body": {"data": b64("<style>x{}</style><p>Hi</p><p>There</p>")},
                    }
                ],
            }
        ],
    }
    assert extract_body(payload)["body"] == "Hi\n\nThere"


def test_html_to_text_survives_malformed_markup():
    assert "keep" in html_to_text("<div><span>keep</div>")


def test_extract_body_truncates():
    payload = {"mimeType": "text/plain", "body": {"data": b64("x" * 100)}}
    out = extract_body(payload, max_chars=10)
    assert out["truncated"] is True and len(out["body"]) == 10


def test_summarize_is_compact_and_drops_empties():
    msg = FakeMessage(id="m1", internal_date=1700000000000, subject="Q3 plan").as_api("full")
    row = summarize(msg, "work")
    assert row["uid"] == "work:m1"
    assert row["subject"] == "Q3 plan"
    assert row["unread"] is False
    assert "body" not in row  # bodies only on request
    assert "cc" not in row  # absent headers are omitted entirely


def test_summarize_with_body_includes_attachment_descriptors():
    msg = FakeMessage(
        id="m1",
        internal_date=1,
        attachments=[{"id": "a1", "name": "x.pdf"}],
    ).as_api("full")
    row = summarize(msg, "work", include_body=True)
    assert row["body"] == "body text"
    assert row["attachments"][0]["id"] == "a1"
