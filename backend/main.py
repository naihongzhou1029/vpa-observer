"""FastAPI application entrypoint for VPA-Observer."""

from __future__ import annotations

import logging
import os
import subprocess
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Query, Response
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from backend import db, fetcher, notes, scheduler, vap, vpa

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)

logger = logging.getLogger("vpa_observer.main")

FRONTEND_DIR = Path(__file__).resolve().parent.parent / "frontend"
REPO_ROOT = Path(__file__).resolve().parent.parent
APP_TITLE = "VPA-Observer"


def _strip_version_prefix(version: str) -> str:
    """Drop the leading ``v`` from tags like ``v1.0.0`` (frontend re-adds it)."""
    if version.startswith("v") and version[1:2].isdigit():
        return version[1:]
    return version


def read_app_version() -> str:
    """Return the app version from ``VPA_VERSION`` or the nearest git tag."""
    env_version = os.environ.get("VPA_VERSION", "").strip()
    if env_version:
        return _strip_version_prefix(env_version)
    try:
        describe = subprocess.run(
            ["git", "-C", str(REPO_ROOT), "describe", "--tags", "--always", "--dirty"],
            capture_output=True,
            text=True,
            timeout=5,
            check=True,
        ).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return "0.0.0"
    if not describe:
        return "0.0.0"
    return _strip_version_prefix(describe)


APP_VERSION = read_app_version()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    """Initialize SQLite schema and background market sync scheduler."""
    db.init_db()
    scheduler.start_scheduler()
    try:
        yield
    finally:
        scheduler.stop_scheduler()


app = FastAPI(title=APP_TITLE, version=APP_VERSION, lifespan=lifespan)


class WatchlistAddRequest(BaseModel):
    symbol: str
    name: str = ""
    tags: list[str] = []


class WatchlistTagsRequest(BaseModel):
    tags: list[str] = []


class WatchlistOrderRequest(BaseModel):
    symbols: list[str] = []


class SyncRequest(BaseModel):
    symbol: str | None = None
    full: bool = False


class NoteSaveRequest(BaseModel):
    content: str
    base_revision: str | None = None
    force: bool = False
    # 線圖加註（OHLC／成交量／日期標籤）與內文一起存，但不屬於內文；
    # 未帶此欄位時後端保留該篇既有加註，不會被純文字存檔清掉。
    annotations: list[dict[str, Any]] | None = None


def _note_display_name(symbol: str) -> str:
    """Return the watchlist display name for a note page, if known."""
    try:
        item = db.get_watchlist_item(symbol)
    except Exception:  # pragma: no cover - note pages must survive a DB hiccup
        logger.exception("Failed to read watchlist item for notes: %s", symbol)
        return ""
    if not item:
        return ""
    return str(item.get("name") or "")


def _attach_note_name(payload: dict[str, Any]) -> dict[str, Any]:
    """Add the display name used by the standalone note editor page."""
    payload["name"] = _note_display_name(str(payload.get("symbol") or ""))
    return payload


def _resolve_volume_metric(
    symbol: str, metric: str | None, bars: list[dict[str, Any]]
) -> str:
    """Pick the effective volume metric for a chart response.

    An explicit valid request wins, except ``amount`` with no stored
    turnover anywhere falls back to ``volume`` rather than mixing scales.
    Without a request, ^TWII defaults to amount (official TWSE turnover)
    when available; every other symbol defaults to share volume.
    """
    has_amount = any(float(b.get("amount") or 0.0) > 0 for b in bars)
    if metric == "amount":
        return "amount" if has_amount else "volume"
    if metric == "volume":
        return "volume"
    if symbol == fetcher.TWII_SYMBOL and has_amount:
        return "amount"
    return "volume"


@app.get("/api/watchlist")
def api_get_watchlist() -> dict[str, Any]:
    """Return all saved watchlist items with latest daily snapshot."""
    return {"items": db.get_watchlist()}


@app.post("/api/watchlist")
def api_add_watchlist(req: WatchlistAddRequest) -> dict[str, Any]:
    """Normalize symbol, persist to watchlist, and fetch initial OHLCV data."""
    try:
        symbol, market = fetcher.normalize_symbol(req.symbol)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    item = db.upsert_watchlist_item(symbol, market, name=req.name.strip(), tags=req.tags)
    sync_res = fetcher.fetch_and_store(symbol, full=True)
    updated_item = db.get_watchlist_item(symbol) or item
    return {"item": updated_item, "sync": sync_res}


@app.put("/api/watchlist/order")
def api_update_watchlist_order(req: WatchlistOrderRequest) -> dict[str, Any]:
    """Persist drag-reordered watchlist order and return the fresh list."""
    db.update_watchlist_order(req.symbols)
    return {"items": db.get_watchlist()}


@app.delete("/api/watchlist/{symbol}")
def api_delete_watchlist(symbol: str) -> dict[str, Any]:
    """Delete a symbol from the watchlist."""
    removed = db.delete_watchlist_item(symbol.upper())
    if not removed:
        raise HTTPException(status_code=404, detail=f"Symbol {symbol} not found in watchlist")
    return {"deleted": symbol.upper()}


@app.put("/api/watchlist/{symbol}/tags")
def api_update_watchlist_tags(symbol: str, req: WatchlistTagsRequest) -> dict[str, Any]:
    """Update color tags for a symbol in the watchlist."""
    updated = db.update_watchlist_tags(symbol.upper(), req.tags)
    if not updated:
        raise HTTPException(status_code=404, detail=f"Symbol {symbol} not found in watchlist")
    return {"item": updated}


@app.get("/api/notes/{symbol}")
def api_get_notes(symbol: str, response: Response) -> dict[str, Any]:
    """Return note dates, previews and file statistics for a symbol."""
    response.headers["Cache-Control"] = "no-store"
    try:
        payload = notes.get_summary(symbol)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return _attach_note_name(payload)


@app.get("/api/notes/{symbol}/{date}")
def api_get_note_section(
    symbol: str, date: str, response: Response
) -> dict[str, Any]:
    """Return one date's Markdown section for the WYSIWYG editor."""
    response.headers["Cache-Control"] = "no-store"
    try:
        payload = notes.get_section(symbol, date)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return _attach_note_name(payload)


@app.put("/api/notes/{symbol}/{date}")
def api_save_note_section(
    symbol: str, date: str, req: NoteSaveRequest, response: Response
) -> dict[str, Any]:
    """Create or update one date's note section."""
    response.headers["Cache-Control"] = "no-store"
    try:
        payload = notes.save_section(
            symbol,
            date,
            req.content,
            base_revision=req.base_revision,
            force=req.force,
            annotations=req.annotations,
        )
    except notes.NoteConflict as exc:
        try:
            current = notes.get_section(symbol, date)
            current_notes = current.get("notes", [])
            current_updated_at = current.get("updated_at")
        except ValueError:
            current_notes = []
            current_updated_at = None
        raise HTTPException(
            status_code=409,
            detail={
                "message": "此筆記已在其他分頁被修改，請選擇載入最新版本或覆蓋。",
                "content": exc.content,
                "revision": exc.revision,
                "notes": current_notes,
                "updated_at": current_updated_at,
            },
        ) from exc
    except ValueError as exc:
        status = 413 if "過大" in str(exc) else 400
        raise HTTPException(status_code=status, detail=str(exc)) from exc
    return _attach_note_name(payload)


@app.delete("/api/notes/{symbol}/{date}")
def api_delete_note_section(
    symbol: str, date: str, response: Response
) -> dict[str, Any]:
    """Delete one date's note section from a symbol's Markdown file."""
    response.headers["Cache-Control"] = "no-store"
    try:
        payload = notes.delete_section(symbol, date)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return _attach_note_name(payload)


@app.get("/api/search")
def api_search(
    q: str = Query(..., min_length=1, description="Ticker code or company name fragment"),
    limit: int = Query(12, ge=1, le=30),
) -> dict[str, Any]:
    """Return quick-pick symbol suggestions matched by code or company name."""
    return {"query": q, "results": fetcher.search_symbols(q, limit=limit)}


@app.get("/api/bars")
def api_get_bars(
    symbol: str = Query(..., description="Ticker symbol, e.g. 2330, 2330.TW, NVDA"),
    interval: str = Query("1d", description="Timeframe: 5m, 15m, 60m, 1d, 1w, 1mo"),
    limit: int = Query(1200, ge=20, le=3000),
    before: int | None = Query(
        None,
        description="End-exclusive epoch-second bound; when set, page older bars before it",
    ),
    metric: str | None = Query(
        None,
        description="Volume metric for grades/ratios: 'volume' or 'amount' (default: amount for ^TWII when available, else volume)",
    ),
) -> dict[str, Any]:
    """Return OHLCV bars, volume grades, and VPA markers for chart rendering."""
    if interval not in fetcher.SUPPORTED_INTERVALS:
        raise HTTPException(
            status_code=400,
            detail=f"Unsupported interval '{interval}'. Allowed: {fetcher.SUPPORTED_INTERVALS}",
        )
    if metric is not None and metric not in ("volume", "amount"):
        raise HTTPException(
            status_code=400, detail=f"Unsupported metric '{metric}'. Use 'volume' or 'amount'."
        )

    try:
        canonical, market = fetcher.normalize_symbol(symbol)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    if before is not None:
        # Fetch a warmup tail so the rolling vol/move averages for the
        # returned chunk are computed from preceding bars, then trim it.
        warmup = 100
        fetched = fetcher.get_bars_for_chart(
            canonical, interval, limit=limit + warmup, before_ts=before
        )
        effective_metric = _resolve_volume_metric(canonical, metric, fetched)
        analysis = vpa.analyze_vpa(fetched, metric=effective_metric)
        analysis["bars"] = analysis["bars"][-limit:]
        if analysis["bars"]:
            cutoff = analysis["bars"][0]["time"]
            analysis["markers"] = [
                m for m in analysis["markers"] if m["time"] >= cutoff
            ]
        else:
            analysis["markers"] = []
    else:
        bars = fetcher.get_bars_for_chart(canonical, interval, limit=limit)
        effective_metric = _resolve_volume_metric(canonical, metric, bars)
        analysis = vpa.analyze_vpa(bars, metric=effective_metric)
    watchlist_item = db.get_watchlist_item(canonical)

    try:
        note_meta = notes.get_summary(canonical)["notes"]
    except (OSError, ValueError):
        logger.exception("Failed to read investment notes for %s", canonical)
        note_meta = []

    display_name = watchlist_item["name"] if watchlist_item else ""
    needs_bilingual = (
        market == "TW"
        and not (fetcher.has_cjk(display_name) and fetcher.has_latin(display_name))
    )
    if not display_name or display_name == canonical or needs_bilingual:
        resolved = fetcher.resolve_display_name(canonical)
        if resolved and resolved != display_name:
            display_name = resolved
            if watchlist_item:
                db.update_watchlist_name(canonical, display_name)

    return {
        "symbol": canonical,
        "market": market,
        "name": display_name or canonical,
        "last_synced_at": watchlist_item["last_synced_at"] if watchlist_item else None,
        "interval": interval,
        "volume_metric": effective_metric,
        "amount_available": any(
            float(b.get("amount") or 0.0) > 0 for b in analysis["bars"]
        ),
        "bars": analysis["bars"],
        "vpa_markers": analysis["markers"],
        "summary": analysis["summary"],
        "notes": note_meta,
    }


@app.get("/api/vap/bar")
def api_get_bar_vap(
    symbol: str = Query(..., description="Ticker symbol, e.g. 2330, 2330.TW, NVDA"),
    interval: str = Query("1d", description="Timeframe: 5m, 15m, 60m, 1d, 1w, 1mo"),
    time: int = Query(..., description="Clicked bar timestamp in epoch seconds"),
    bins: int = Query(40, ge=8, le=120, description="Number of price bins"),
    metric: str | None = Query(
        None, description="Volume metric: 'volume' or 'amount' (default follows /api/bars)"
    ),
) -> dict[str, Any]:
    """Return the per-bar volume-at-price profile for a clicked K bar."""
    if interval not in fetcher.SUPPORTED_INTERVALS:
        raise HTTPException(
            status_code=400,
            detail=f"Unsupported interval '{interval}'. Allowed: {fetcher.SUPPORTED_INTERVALS}",
        )
    if metric is not None and metric not in ("volume", "amount"):
        raise HTTPException(
            status_code=400, detail=f"Unsupported metric '{metric}'. Use 'volume' or 'amount'."
        )
    try:
        canonical, market = fetcher.normalize_symbol(symbol)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    effective_metric = metric or (
        "amount" if canonical == fetcher.TWII_SYMBOL else "volume"
    )
    payload = vap.compute_bar_vap(
        canonical, market, interval, time, num_bins=bins, metric=effective_metric
    )
    if not payload:
        raise HTTPException(
            status_code=404, detail="此 K 棒沒有可用的分價量資料"
        )
    payload["symbol"] = canonical
    payload["market"] = market
    return payload


@app.post("/api/sync")
def api_sync(req: SyncRequest) -> dict[str, Any]:
    """Manually synchronize one symbol or the entire watchlist."""
    if req.symbol:
        canonical, market = fetcher.normalize_symbol(req.symbol)
        if not db.get_watchlist_item(canonical):
            db.upsert_watchlist_item(canonical, market)
        results = scheduler.sync_symbols(symbols=[canonical], full=req.full)
    else:
        results = scheduler.sync_symbols(full=req.full)
    return {"results": results}


@app.get("/api/version")
def api_version() -> dict[str, Any]:
    """Return the running app version for the browser tab and header brand."""
    return {"name": APP_TITLE, "version": APP_VERSION}


@app.get("/api/status")
def api_status() -> dict[str, Any]:
    """Return backend health, DB statistics, and scheduler status."""
    return {
        "status": "ok",
        "db": db.get_db_stats(),
        "scheduler": scheduler.get_scheduler_status(),
    }


if FRONTEND_DIR.exists():
    app.mount("/static", StaticFiles(directory=str(FRONTEND_DIR)), name="static")

    @app.get("/favicon.ico", include_in_schema=False)
    def serve_favicon() -> FileResponse:
        return FileResponse(str(FRONTEND_DIR / "icon.png"), media_type="image/png")

    @app.get("/")
    def serve_index() -> FileResponse:
        return FileResponse(str(FRONTEND_DIR / "index.html"))

    @app.get("/note", include_in_schema=False)
    def serve_note_editor() -> FileResponse:
        return FileResponse(str(FRONTEND_DIR / "note.html"))

    @app.get("/help", include_in_schema=False)
    def serve_help() -> FileResponse:
        return FileResponse(str(FRONTEND_DIR / "help.html"))
