from datetime import datetime, timezone

import pytest

from multidrive.query import (
    build_q,
    escape,
    looks_like_q,
    normalize_mime,
    normalize_time,
    uses_fulltext,
)


def test_plain_text_becomes_a_fulltext_search_and_excludes_trash():
    assert build_q("quarterly budget") == (
        "fullText contains 'quarterly budget' and trashed = false"
    )


def test_empty_query_still_excludes_trash():
    assert build_q(None) == "trashed = false"
    assert build_q("   ") == "trashed = false"


@pytest.mark.parametrize(
    "q",
    [
        "name contains 'budget'",
        "mimeType = 'application/pdf'",
        "modifiedTime > '2026-01-01T00:00:00'",
        "'abc123' in parents",
        "parents in 'abc'",
        "fullText contains 'x'",
        "starred = true",
        "sharedWithMe",
        "'me' in owners",
        "properties has { key='a' and value='b' }",
    ],
)
def test_drive_q_syntax_passes_through_wrapped(q):
    assert looks_like_q(q)
    assert build_q(q) == f"({q}) and trashed = false"


@pytest.mark.parametrize("text", ["budget 2026", "dentist bill", "office lease"])
def test_ordinary_words_are_not_mistaken_for_q_syntax(text):
    assert not looks_like_q(text)


def test_quotes_and_backslashes_are_escaped_backslash_first():
    assert escape("O'Brien") == "O\\'Brien"
    assert escape("C:\\temp") == "C:\\\\temp"
    assert escape("a\\'b") == "a\\\\\\'b"
    assert build_q("Morgan's C:\\notes") == (
        "fullText contains 'Morgan\\'s C:\\\\notes' and trashed = false"
    )


def test_mime_aliases_and_passthrough():
    assert normalize_mime("pdf") == "application/pdf"
    assert normalize_mime("Sheet") == "application/vnd.google-apps.spreadsheet"
    assert normalize_mime("image/png") == "image/png"
    assert build_q("x", mime="doc") == (
        "fullText contains 'x' and mimeType = 'application/vnd.google-apps.document' "
        "and trashed = false"
    )


def test_modified_after_accepts_dates_timestamps_and_relative_values():
    assert normalize_time("2026-01-31") == "2026-01-31T00:00:00"
    assert normalize_time("2026-01-31T10:00:00Z") == "2026-01-31T10:00:00"
    assert normalize_time("2026-01-31T10:00:00-08:00") == "2026-01-31T18:00:00"
    now = datetime(2026, 9, 27, 12, 0, tzinfo=timezone.utc)
    assert normalize_time("7d", now=now) == "2026-09-20T12:00:00"
    assert normalize_time("24h", now=now) == "2026-09-26T12:00:00"
    assert normalize_time("2w", now=now) == "2026-09-13T12:00:00"
    assert build_q(None, modified_after="2026-01-31") == (
        "modifiedTime > '2026-01-31T00:00:00' and trashed = false"
    )


def test_bad_modified_after_is_a_clear_value_error():
    with pytest.raises(ValueError, match="modified_after"):
        normalize_time("last tuesday")


def test_fulltext_detection_drives_local_sorting():
    assert uses_fulltext(build_q("words"))
    assert not uses_fulltext(build_q("name contains 'x'"))
