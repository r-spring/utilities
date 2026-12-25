"""File classification and text extraction for drive_read / drive_download.

Everything here is pure (bytes in, text out) so it is tested without a network.
"""

from __future__ import annotations

import csv
import io
import re
from datetime import date, datetime, time

GOOGLE_DOC = "application/vnd.google-apps.document"
GOOGLE_SHEET = "application/vnd.google-apps.spreadsheet"
GOOGLE_SLIDES = "application/vnd.google-apps.presentation"
GOOGLE_DRAWING = "application/vnd.google-apps.drawing"
GOOGLE_FOLDER = "application/vnd.google-apps.folder"
GOOGLE_SHORTCUT = "application/vnd.google-apps.shortcut"
GOOGLE_PREFIX = "application/vnd.google-apps."
PDF = "application/pdf"
XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"

# drive_read: how each Google-native type is exported to text.
READ_EXPORTS = {
    GOOGLE_DOC: "text/plain",
    GOOGLE_SLIDES: "text/plain",
    GOOGLE_SHEET: XLSX,
}
# drive_download: Google-native type -> (export mime, file extension).
DOWNLOAD_EXPORTS = {
    GOOGLE_DOC: (PDF, ".pdf"),
    GOOGLE_SLIDES: (PDF, ".pdf"),
    GOOGLE_DRAWING: (PDF, ".pdf"),
    GOOGLE_SHEET: (XLSX, ".xlsx"),
}

TEXT_MIMES = {
    "application/json",
    "application/xml",
    "application/javascript",
    "application/x-javascript",
    "application/ecmascript",
    "application/x-yaml",
    "application/yaml",
    "application/toml",
    "application/x-sh",
    "application/x-python",
    "application/sql",
    "application/csv",
    "application/x-csv",
    "application/rtf",
    "image/svg+xml",
    "message/rfc822",
}
TEXT_EXTENSIONS = {
    "txt", "md", "markdown", "csv", "tsv", "json", "jsonl", "yaml", "yml", "toml", "ini",
    "cfg", "conf", "log", "xml", "html", "htm", "css", "js", "ts", "tsx", "jsx", "py",
    "rb", "go", "rs", "java", "kt", "c", "h", "cpp", "hpp", "cs", "sh", "bat", "ps1",
    "sql", "srt", "vtt", "tex", "rst", "svg", "eml", "gpx", "kml", "geojson", "r",
}


def is_text(mime: str, name: str) -> bool:
    if mime.startswith("text/") or mime in TEXT_MIMES:
        return True
    if mime.endswith("+json") or mime.endswith("+xml"):
        return True
    ext = name.rsplit(".", 1)[-1].lower() if "." in name else ""
    return mime in ("application/octet-stream", "") and ext in TEXT_EXTENSIONS


def decode_text(data: bytes) -> str:
    if b"\x00" in data[:8192] and not data.startswith((b"\xff\xfe", b"\xfe\xff")):
        raise ValueError("content contains NUL bytes; it is binary")
    for encoding in ("utf-8-sig", "utf-16"):
        if encoding == "utf-16" and not data.startswith((b"\xff\xfe", b"\xfe\xff")):
            continue
        try:
            return data.decode(encoding)
        except UnicodeDecodeError:
            continue
    try:
        return data.decode("cp1252")
    except UnicodeDecodeError:
        return data.decode("latin-1", errors="replace")


def _cell(value) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        return "TRUE" if value else "FALSE"
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    if isinstance(value, (datetime, date, time)):
        return value.isoformat()
    return str(value)


def xlsx_to_text(data: bytes, max_chars: int) -> tuple[str, dict]:
    """Render every sheet of an xlsx workbook as CSV-like text, one block per tab."""
    from openpyxl import load_workbook

    workbook = load_workbook(io.BytesIO(data), read_only=True, data_only=True)
    blocks: list[str] = []
    used = 0
    sheets: list[str] = []
    try:
        for sheet in workbook.worksheets:
            sheets.append(sheet.title)
            out = io.StringIO()
            writer = csv.writer(out, lineterminator="\n")
            pending_blank = 0
            for row in sheet.iter_rows(values_only=True):
                cells = [_cell(v) for v in row]
                while cells and cells[-1] == "":
                    cells.pop()
                if not cells:
                    pending_blank += 1
                    continue
                for _ in range(pending_blank):
                    writer.writerow([])
                pending_blank = 0
                writer.writerow(cells)
                if used + out.tell() > max_chars:
                    break
            block = f"## Sheet: {sheet.title}\n{out.getvalue()}"
            blocks.append(block)
            used += len(block)
            if used > max_chars:
                break
    finally:
        workbook.close()
    return "\n".join(blocks), {"sheets": sheets}


def pdf_to_text(data: bytes, max_chars: int) -> tuple[str, dict]:
    import pymupdf

    parts: list[str] = []
    used = 0
    with pymupdf.open(stream=data, filetype="pdf") as doc:
        pages = doc.page_count
        for index, page in enumerate(doc, 1):
            text = page.get_text().strip()
            chunk = f"--- page {index} ---\n{text}\n"
            parts.append(chunk)
            used += len(chunk)
            if used > max_chars:
                break
    body = "\n".join(parts)
    meta: dict = {"pages": pages}
    if not re.sub(r"--- page \d+ ---", "", body).strip():
        meta["note"] = "no text layer found (scanned PDF?); use drive_download for the file"
    return body, meta


_BAD_NAME_CHARS = re.compile(r'[<>:"/\\|?*\x00-\x1f]')
_RESERVED = {"CON", "PRN", "AUX", "NUL", *(f"COM{i}" for i in range(1, 10)),
             *(f"LPT{i}" for i in range(1, 10))}


def safe_filename(name: str, extension: str = "") -> str:
    """A Windows-safe file name, with `extension` appended if it is not already there."""
    clean = _BAD_NAME_CHARS.sub("_", name or "").strip().rstrip(". ") or "untitled"
    if clean.split(".")[0].upper() in _RESERVED:
        clean = "_" + clean
    if extension and not clean.lower().endswith(extension.lower()):
        clean += extension
    stem, dot, ext = clean.rpartition(".")
    if len(clean) > 180:
        clean = (stem[: 180 - len(ext) - 1] + "." + ext) if dot else clean[:180]
    return clean
