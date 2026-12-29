"""Markdown investment notes, stored as one file per symbol.

File layout::

    # 2026-10-07

    ## 盤勢觀察
    ...

    # 2026-10-09

    ## 進場
    ...

Each first-level date heading owns everything until the next date heading.
The API edits one date section at a time so the editor never needs to load
or rewrite the rest of the file. Writes are atomic and guarded by a
per-symbol lock; saves also carry a section revision so two open tabs can
detect a conflict instead of silently overwriting each other.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import tempfile
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from backend import db

logger = logging.getLogger("vpa_observer.notes")

NOTES_DIR = db.DATA_DIR / "notes"
MAX_SECTION_BYTES = 20 * 1024 * 1024
MAX_FILE_BYTES = 40 * 1024 * 1024
PREVIEW_LIMIT = 600

# Ticker symbols only; keeps ``../`` and other path tricks out of the file name.
_SYMBOL_RE = re.compile(r"^[A-Z0-9^][A-Z0-9._^=-]{0,31}$")
_DATE_RE = re.compile(
    r"(?m)^#[ \t]+(\d{4}-\d{2}-\d{2})(?:[ \t]+([^\r\n]*?))?[ \t]*$"
)
_IMAGE_MD_RE = re.compile(
    r"!\[[^\]]*\]\(\s*(?:data:|https?:)[^)]*\)", re.IGNORECASE
)
_HTML_IMG_RE = re.compile(r"<img\b[^>]*>", re.IGNORECASE)

# 線圖加註欄位：使用者在筆記頁線圖上點亮的 OHLC／成交量／日期標籤不是內文，
# 以專用 HTML 註解區塊存放在該日期區段末尾，讀出時剝除並改走 API 的
# ``annotations`` 欄位，讓編輯器、預覽與字數統計都不會看到這段 JSON。
_ANNOTATIONS_BLOCK_RE = re.compile(
    r"<!--\s*vpa-annotations\s*\n(.*?)\n?\s*-->", re.DOTALL
)
_ANNOTATION_FIELDS = ("open", "high", "low", "close", "volume", "date")
_ANNOTATION_INTERVALS = frozenset({"5m", "15m", "60m", "1d", "1w", "1mo"})
_ANNOTATION_MAX_ENTRIES = 1000
_ANNOTATION_MAX_BYTES = 64 * 1024

_locks: dict[str, threading.Lock] = {}
_locks_guard = threading.Lock()


class NoteConflict(Exception):
    """Raised when a section changed after the editor loaded it."""

    def __init__(self, content: str, revision: str) -> None:
        super().__init__("Note section changed elsewhere")
        self.content = content
        self.revision = revision


def _validate_symbol(symbol: str) -> str:
    """Return an uppercase, file-name-safe symbol."""
    sym = (symbol or "").strip().upper()
    if not _SYMBOL_RE.match(sym) or ".." in sym:
        raise ValueError("Invalid symbol format")
    return sym


def _validate_date(value: str) -> str:
    """Validate and return an ISO ``YYYY-MM-DD`` date string."""
    day = (value or "").strip()
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", day):
        raise ValueError("Date must use YYYY-MM-DD format")
    try:
        datetime.strptime(day, "%Y-%m-%d")
    except ValueError as exc:
        raise ValueError("Invalid date") from exc
    return day


def note_path(symbol: str) -> Path:
    """Return the Markdown file path for a symbol."""
    return NOTES_DIR / f"{_validate_symbol(symbol)}.md"


def _lock_for(symbol: str) -> threading.Lock:
    with _locks_guard:
        lock = _locks.get(symbol)
        if lock is None:
            lock = threading.Lock()
            _locks[symbol] = lock
        return lock


def _read_text(path: Path) -> tuple[str, os.stat_result | None]:
    """Read a note file and return its content plus stat information."""
    try:
        stat = path.stat()
    except FileNotFoundError:
        return "", None
    if stat.st_size > MAX_FILE_BYTES:
        raise ValueError("筆記檔案過大（超過 40 MB），請移除部分圖片")
    return path.read_text(encoding="utf-8"), stat


def _sections(content: str) -> list[dict[str, Any]]:
    """Split a note file into its date-headed sections."""
    matches = list(_DATE_RE.finditer(content))
    sections: list[dict[str, Any]] = []
    for idx, match in enumerate(matches):
        start = match.start()
        end = matches[idx + 1].start() if idx + 1 < len(matches) else len(content)
        heading_end = match.end()
        raw_body = content[heading_end:end]
        sections.append(
            {
                "date": match.group(1),
                "title": (match.group(2) or "").strip(),
                "heading": content[start:heading_end].rstrip(),
                "start": start,
                "end": end,
                "body": raw_body.lstrip("\r\n").strip("\n"),
            }
        )
    return sections


def _join_section_bodies(sections: list[dict[str, Any]], day: str) -> str:
    """Join every body belonging to a date (duplicates are merged)."""
    parts = [
        sec["body"].strip()
        for sec in sections
        if sec["date"] == day and sec["body"].strip()
    ]
    return "\n\n".join(parts)


def _normalize_annotations(raw: Any, *, strict: bool) -> list[dict[str, Any]]:
    """Validate and canonicalize chart annotations.

    Each entry is ``{"time": epoch秒, "interval": "1d", "fields": [...]}``.
    Duplicate (time, interval) entries merge their fields; fields are stored
    in canonical order and entries sorted by (time, interval) so equal sets
    always serialize identically.  Strict mode (used for save payloads)
    rejects malformed input, lenient mode (used when reading files that may
    have been hand-edited) drops whatever does not validate.
    """

    def _invalid() -> list[dict[str, Any]]:
        if strict:
            raise ValueError("線圖加註資料格式不正確")
        return []

    if raw is None:
        return []
    if not isinstance(raw, list):
        return _invalid()
    if len(raw) > _ANNOTATION_MAX_ENTRIES:
        return _invalid()
    merged: dict[tuple[int, str], set[str]] = {}
    for entry in raw:
        if not isinstance(entry, dict):
            if strict:
                raise ValueError("線圖加註資料格式不正確")
            continue
        time_val = entry.get("time")
        interval_val = entry.get("interval")
        fields_val = entry.get("fields")
        if (
            isinstance(time_val, bool)
            or not isinstance(time_val, int)
            or time_val <= 0
            or interval_val not in _ANNOTATION_INTERVALS
            or not isinstance(fields_val, list)
            or not fields_val
        ):
            if strict:
                raise ValueError("線圖加註資料格式不正確")
            continue
        fields = [f for f in fields_val if f in _ANNOTATION_FIELDS]
        if strict and len(fields) != len(fields_val):
            raise ValueError("線圖加註資料格式不正確")
        if not fields:
            continue
        key = (time_val, str(interval_val))
        merged.setdefault(key, set()).update(fields)
    normalized = [
        {
            "time": time_val,
            "interval": interval_val,
            "fields": [f for f in _ANNOTATION_FIELDS if f in field_set],
        }
        for (time_val, interval_val), field_set in sorted(merged.items())
    ]
    encoded = json.dumps(normalized, ensure_ascii=False, separators=(",", ":"))
    if len(encoded.encode("utf-8")) > _ANNOTATION_MAX_BYTES:
        return _invalid()
    return normalized


def _extract_annotations(body: str) -> tuple[str, list[dict[str, Any]], bool]:
    """Remove every annotations block from a body and return what it held."""
    text = body or ""
    matches = list(_ANNOTATIONS_BLOCK_RE.finditer(text))
    if not matches:
        return text, [], False
    merged: list[dict[str, Any]] = []
    for match in matches:
        try:
            parsed = json.loads(match.group(1))
        except (ValueError, TypeError):
            continue
        merged.extend(_normalize_annotations(parsed, strict=False))
    cleaned = _ANNOTATIONS_BLOCK_RE.sub("", text)
    cleaned = re.sub(r"\n{3,}", "\n\n", cleaned).strip("\n")
    return cleaned, _normalize_annotations(merged, strict=False), True


def _annotations_block(annotations: list[dict[str, Any]]) -> str:
    """Serialize annotations into the trailing HTML-comment block."""
    payload = json.dumps(annotations, ensure_ascii=False, separators=(",", ":"))
    return f"<!-- vpa-annotations\n{payload}\n-->"


def _revision(content: str, annotations: list[dict[str, Any]] | None = None) -> str:
    """Return a stable hash for a section; annotations join the hash when present."""
    text = (content or "").strip()
    ann = annotations or []
    if not ann and not text:
        return ""
    payload = text
    if ann:
        canonical = json.dumps(
            ann, ensure_ascii=False, separators=(",", ":"), sort_keys=True
        )
        payload = f"{text}\x00{canonical}"
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


_EMOJI_SINGLETONS = frozenset(
    {
        0x00A9,
        0x00AE,
        0x203C,
        0x2049,
        0x2122,
        0x2139,
        0x21A9,
        0x21AA,
        0x24C2,
        0x25B6,
        0x25C0,
        0x2934,
        0x2935,
        0x2B50,
        0x2B55,
        0x3030,
        0x303D,
        0x3297,
        0x3299,
    }
)
_EMOJI_RANGES = (
    (0x2194, 0x2199),
    (0x2300, 0x23FF),
    (0x25AA, 0x25AB),
    (0x25FB, 0x25FE),
    (0x2600, 0x27BF),
    (0x2B05, 0x2B07),
    (0x2B1B, 0x2B1C),
    (0x1F000, 0x1FAFF),
)


def _is_emoji_base(codepoint: int) -> bool:
    """Return whether a codepoint can open an emoji pictograph."""
    if codepoint in _EMOJI_SINGLETONS:
        return True
    return any(start <= codepoint <= end for start, end in _EMOJI_RANGES)


def _leading_emoji(body: str) -> str:
    """Return the emoji opening a note body, or an empty string.

    The chart icon shows the author's judgement emoji for the day, so only
    an emoji at the very start of the body counts. Markdown lead-ins typed
    before it (heading marks, bullets, emphasis) and surrounding whitespace
    are skipped; anything else first means the note has no leading emoji.
    """
    text = (body or "").lstrip("\ufeff")
    for _ in range(8):
        stripped = text.lstrip()
        stripped = re.sub(
            r"^(?:#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+|\d{1,9}[.)][ \t]+"
            r"|\[[ xX]\][ \t]+)",
            "",
            stripped,
            count=1,
        )
        if stripped == text.lstrip():
            stripped = re.sub(
                r"^(?:\*\*|__|~~|\*(?![\ufe0f\u20e3])|_|`+)", "", stripped, count=1
            )
        if stripped == text.lstrip():
            text = stripped
            break
        text = stripped

    text = text.lstrip()
    if not text:
        return ""

    first = ord(text[0])

    # Regional-indicator pairs render as a single flag emoji.
    if 0x1F1E6 <= first <= 0x1F1FF:
        if len(text) > 1 and 0x1F1E6 <= ord(text[1]) <= 0x1F1FF:
            return text[:2]
        return text[:1]

    # Keycap sequences such as "1️⃣" need the enclosing keycap mark.
    if text[0] in "0123456789#*":
        pos = 1
        if pos < len(text) and ord(text[pos]) == 0xFE0F:
            pos += 1
        if pos < len(text) and ord(text[pos]) == 0x20E3:
            return text[: pos + 1]
        return ""

    if not _is_emoji_base(first):
        return ""

    def consume_modifiers(pos: int) -> int:
        while pos < len(text):
            cp = ord(text[pos])
            if (
                cp in (0xFE0E, 0xFE0F, 0x20E3)
                or 0x1F3FB <= cp <= 0x1F3FF
                or 0xE0020 <= cp <= 0xE007F
            ):
                pos += 1
                continue
            break
        return pos

    end = consume_modifiers(1)
    # Keep ZWJ sequences (people, professions, gestures) as one emoji.
    while (
        end + 1 < len(text)
        and ord(text[end]) == 0x200D
        and _is_emoji_base(ord(text[end + 1]))
    ):
        end = consume_modifiers(end + 2)
    return text[:end]


def _preview(body: str) -> tuple[str, int]:
    """Build a short Markdown preview with embedded images removed."""
    image_count = len(_IMAGE_MD_RE.findall(body)) + len(_HTML_IMG_RE.findall(body))
    text = _IMAGE_MD_RE.sub("🖼️（圖片）", body)
    text = _HTML_IMG_RE.sub("🖼️（圖片）", text)
    text = re.sub(r"\n{3,}", "\n\n", text).strip()
    if len(text) > PREVIEW_LIMIT:
        cut = text[:PREVIEW_LIMIT]
        newline = cut.rfind("\n")
        if newline > PREVIEW_LIMIT // 3:
            cut = cut[:newline]
        text = cut.rstrip() + "\n\n…"
    return text, image_count


def _char_count(body: str) -> int:
    """Approximate the number of visible characters in a note body."""
    text = _IMAGE_MD_RE.sub("", body)
    text = _HTML_IMG_RE.sub("", text)
    text = re.sub(r"(?m)^\s{0,3}#{1,6}\s*", "", text)
    text = re.sub(r"[*_`~>#\[\]()!|]", " ", text)
    return len(re.sub(r"\s+", "", text))


def _build_summary(
    symbol: str, content: str, stat: os.stat_result | None
) -> dict[str, Any]:
    """Build the per-date note list used by chart stars and the editor."""
    grouped: dict[str, dict[str, Any]] = {}
    order: list[str] = []
    for sec in _sections(content):
        body = sec["body"].strip()
        if not body:
            continue
        day = sec["date"]
        if day not in grouped:
            grouped[day] = {
                "date": day,
                "title": sec["title"],
                "bodies": [body],
            }
            order.append(day)
        else:
            grouped[day]["bodies"].append(body)
            if sec["title"] and not grouped[day]["title"]:
                grouped[day]["title"] = sec["title"]

    notes: list[dict[str, Any]] = []
    for day in sorted(order, reverse=True):
        body = "\n\n".join(grouped[day]["bodies"])
        # 加註區塊只是線圖標籤的儲存形式，不進預覽、字數與開頭 Emoji 判斷；
        # 只有加註、沒有內文的日期不列入筆記清單（主圖不因此多一顆圖示）
        body, _annotations, _found = _extract_annotations(body)
        if not body.strip():
            continue
        preview, image_count = _preview(body)
        notes.append(
            {
                "date": day,
                "title": grouped[day]["title"],
                "emoji": _leading_emoji(body),
                "preview": preview,
                "image_count": image_count,
                "chars": _char_count(body),
            }
        )

    updated_at = None
    file_size = 0
    if stat is not None:
        updated_at = (
            datetime.fromtimestamp(stat.st_mtime, tz=timezone.utc)
            .replace(microsecond=0)
            .isoformat()
        )
        file_size = stat.st_size

    return {
        "symbol": symbol,
        "notes": notes,
        "revision": hashlib.sha256(content.encode("utf-8")).hexdigest()
        if content
        else "",
        "updated_at": updated_at,
        "file_size": file_size,
    }


def get_summary(symbol: str) -> dict[str, Any]:
    """Return metadata for every note date of a symbol."""
    sym = _validate_symbol(symbol)
    path = note_path(sym)
    with _lock_for(sym):
        content, stat = _read_text(path)
    return _build_summary(sym, content, stat)


def get_section(symbol: str, day: str) -> dict[str, Any]:
    """Return one date's section body and the symbol's note metadata."""
    sym = _validate_symbol(symbol)
    date = _validate_date(day)
    path = note_path(sym)
    with _lock_for(sym):
        content, stat = _read_text(path)
    sections = _sections(content)
    matching = [sec for sec in sections if sec["date"] == date]
    raw_body = _join_section_bodies(sections, date)
    body, annotations, _found = _extract_annotations(raw_body)
    summary = _build_summary(sym, content, stat)
    return {
        "symbol": sym,
        "date": date,
        "exists": bool(body.strip()),
        "title": next((sec["title"] for sec in matching if sec["title"]), ""),
        "content": body,
        "annotations": annotations,
        "revision": _revision(body, annotations),
        "notes": summary["notes"],
        "updated_at": summary["updated_at"],
        "file_size": summary["file_size"],
    }


def _format_block(heading: str, body: str) -> str:
    """Return a normalized H1 heading plus its body."""
    head = heading.strip()
    text = (body or "").strip()
    if text:
        return f"{head}\n\n{text}\n\n"
    return f"{head}\n\n"


def _finalize_parts(parts: list[str]) -> str:
    """Join file parts, collapse excessive blank lines, keep one final newline."""
    text = "".join(parts)
    text = re.sub(r"\n{3,}", "\n\n", text).strip("\n")
    return f"{text}\n" if text else ""


def _compose_update(
    raw: str, sections: list[dict[str, Any]], day: str, new_body: str
) -> str:
    """Rebuild a note file with one date section replaced or inserted."""
    if not sections:
        preamble = raw.rstrip("\n")
        if preamble.strip():
            return _finalize_parts(
                [preamble + "\n\n", _format_block(f"# {day}", new_body)]
            )
        return _finalize_parts([_format_block(f"# {day}", new_body)])

    preamble = raw[: sections[0]["start"]]
    parts: list[str] = []
    if preamble.strip():
        parts.append(preamble.rstrip("\n") + "\n\n")

    replaced = False
    for sec in sections:
        if sec["date"] == day:
            if not replaced:
                parts.append(_format_block(sec["heading"], new_body))
                replaced = True
            continue
        parts.append(raw[sec["start"] : sec["end"]])

    if not replaced:
        block = _format_block(f"# {day}", new_body)
        insert_at = 1 if preamble.strip() else 0
        parts.insert(insert_at, block)
    return _finalize_parts(parts)


def _compose_delete(
    raw: str, sections: list[dict[str, Any]], day: str
) -> tuple[str, bool]:
    """Rebuild a note file with every section of one date removed."""
    if not sections:
        return raw, False

    preamble = raw[: sections[0]["start"]]
    parts: list[str] = []
    if preamble.strip():
        parts.append(preamble.rstrip("\n") + "\n\n")

    removed = False
    for sec in sections:
        if sec["date"] == day:
            removed = True
            continue
        parts.append(raw[sec["start"] : sec["end"]])

    if not removed:
        return raw, False
    return _finalize_parts(parts), True


def _atomic_write(path: Path, text: str) -> None:
    """Write a note file atomically inside the notes directory."""
    NOTES_DIR.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix=f".{path.stem}.", suffix=".tmp", dir=str(NOTES_DIR)
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(tmp_name, 0o644)
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def save_section(
    symbol: str,
    day: str,
    content: str,
    base_revision: str | None = None,
    force: bool = False,
    annotations: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Create or replace one date section and return the new section state.

    ``annotations=None`` (older clients) keeps whatever annotations the
    section already holds; an explicit list replaces them wholesale.  A
    block embedded in ``content`` itself is always stripped and only used
    when ``annotations`` is None.
    """
    sym = _validate_symbol(symbol)
    date = _validate_date(day)
    if not isinstance(content, str):
        raise ValueError("Note content must be a string")
    body = content.replace("\r\n", "\n").replace("\r", "\n")
    if len(body.encode("utf-8")) > MAX_SECTION_BYTES:
        raise ValueError("單篇筆記過大（超過 20 MB），請減少圖片")
    provided = (
        _normalize_annotations(annotations, strict=True)
        if annotations is not None
        else None
    )
    body, embedded_annotations, embedded_found = _extract_annotations(body)
    # A date-prefixed H1 inside the body would split the section on the next
    # read. Demote it to H2 so the file structure stays intact.
    body = re.sub(r"(?m)^#[ \t]+(\d{4}-\d{2}-\d{2})", r"## \1", body)
    body = body.strip("\n")

    path = note_path(sym)
    with _lock_for(sym):
        raw, stat = _read_text(path)
        sections = _sections(raw)
        current_raw_body = _join_section_bodies(sections, date)
        current_body, current_annotations, _found = _extract_annotations(
            current_raw_body
        )
        current_revision = _revision(current_body, current_annotations)
        if (
            not force
            and base_revision is not None
            and base_revision != current_revision
        ):
            raise NoteConflict(current_body, current_revision)

        if provided is not None:
            chosen = provided
        elif embedded_found:
            chosen = embedded_annotations
        else:
            chosen = current_annotations
        effective_body = body
        if chosen:
            block = _annotations_block(chosen)
            effective_body = f"{body}\n\n{block}" if body.strip() else block

        has_section = any(sec["date"] == date for sec in sections)
        if not has_section and not effective_body.strip():
            # Opening a new note and closing it without typing must not create
            # an empty date heading or a star. Do not write anything; the
            # section state is returned after the lock is released.
            pass
        else:
            new_raw = _compose_update(raw, sections, date, effective_body)
            if len(new_raw.encode("utf-8")) > MAX_FILE_BYTES:
                raise ValueError("筆記檔案過大（超過 40 MB），請減少圖片")
            _atomic_write(path, new_raw)

    return get_section(sym, date)


def delete_section(symbol: str, day: str) -> dict[str, Any]:
    """Delete every section belonging to one date."""
    sym = _validate_symbol(symbol)
    date = _validate_date(day)
    path = note_path(sym)

    with _lock_for(sym):
        raw, stat = _read_text(path)
        sections = _sections(raw)
        new_raw, removed = _compose_delete(raw, sections, date)
        if not removed:
            summary = _build_summary(sym, raw, stat)
            return {
                "symbol": sym,
                "date": date,
                "deleted": False,
                "notes": summary["notes"],
                "revision": summary["revision"],
                "updated_at": summary["updated_at"],
                "file_size": summary["file_size"],
            }
        if not new_raw.strip():
            try:
                path.unlink()
            except FileNotFoundError:
                pass
            new_raw = ""
            stat = None
        else:
            _atomic_write(path, new_raw)
            try:
                stat = path.stat()
            except FileNotFoundError:
                stat = None

    summary = _build_summary(sym, new_raw, stat)
    return {
        "symbol": sym,
        "date": date,
        "deleted": True,
        "notes": summary["notes"],
        "revision": summary["revision"],
        "updated_at": summary["updated_at"],
        "file_size": summary["file_size"],
    }
