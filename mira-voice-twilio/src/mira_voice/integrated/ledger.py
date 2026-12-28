"""Authoritative safety, hold, lease, epoch, reconciliation, and disclosure ledger.

Implements all P0 invariants for the Integrated One-Touch Service Manager in
atomic SQLite WAL (`BEGIN IMMEDIATE`) transactions, strictly isolated from the
public competition ledger.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import json
import re
import sqlite3
import unicodedata
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Optional, Sequence

from mira_voice.db import transaction
from mira_voice.integrated.auth import IntegratedAuthContext


def _canonical_equipment_key(label: Optional[str]) -> Optional[str]:
    """Normalize an equipment model string to a canonical family key for conflict checks."""
    clean = str(label or "").strip()
    if not clean:
        return None
    from mira_voice.integrated.passdown_catalog import extract_model_from_text

    display, supported_key = extract_model_from_text(clean)
    if supported_key:
        return supported_key.strip().lower()
    norm = re.sub(r"[^a-z0-9]+", "", (display or clean).lower())
    if not norm or norm in {"unspecifiedequipment", "unknown", "none"}:
        return None
    return norm


def _canonical_vendor_key(vendor: Optional[str]) -> Optional[str]:
    clean = str(vendor or "").strip().lower()
    if not clean:
        return None
    norm = re.sub(r"[^a-z0-9]+", "", clean)
    return norm or None


HOLD_RANK: dict[str, int] = {
    "NONE": 0,
    "SAFETY_CHECK_UNRESOLVED": 1,
    "HAZARD_TERMINAL": 2,
}

AUTHORITATIVE_OPERATION_KINDS = frozenset(
    {
        "correct_equipment",
        "measurement",
        "fault_code",
        "symptom",
        "isolation_status",
        "attachment",
    }
)


class IntegratedLedgerError(Exception):
    """Structured ledger error carrying HTTP status code and machine-readable code."""

    def __init__(self, status_code: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message


ALLOWED_ATTACHMENT_CONTENT_TYPES = frozenset({"image/jpeg", "image/png"})
MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024  # 5 MiB


def _jpeg_has_exif_app1(raw_bytes: bytes) -> bool:
    """Return True if raw JPEG bytes contain an EXIF APP1 header (0xFF 0xE1 .. Exif\\x00\\x00)."""
    idx = 0
    while True:
        pos = raw_bytes.find(b"\xff\xe1", idx)
        if pos == -1:
            return False
        if raw_bytes[pos + 4 : pos + 10] == b"Exif\x00\x00":
            return True
        idx = pos + 2


def max_hold(*holds: str) -> str:
    best = "NONE"
    best_rank = 0
    for h in holds:
        rank = HOLD_RANK.get(h, 2)  # fail closed on unknown hold value
        if rank > best_rank:
            best_rank = rank
            best = h if h in HOLD_RANK else "HAZARD_TERMINAL"
    return best


_PRIVACY_COMMON_WORDS: frozenset[str] = frozenset(
    {
        "about",
        "after",
        "all",
        "and",
        "are",
        "asset",
        "automationdirect",
        "before",
        "cabinet",
        "ce10",
        "check",
        "checked",
        "code",
        "confirmed",
        "conveyor",
        "corrected",
        "draft",
        "drive",
        "durapulse",
        "equipment",
        "fault",
        "for",
        "from",
        "gs10",
        "has",
        "have",
        "into",
        "job",
        "line",
        "manual",
        "model",
        "motor",
        "nameplate",
        "next",
        "not",
        "note",
        "page",
        "panel",
        "passdown",
        "powerflex",
        "private",
        "rev",
        "saved",
        "shift",
        "showing",
        "shows",
        "status",
        "tech",
        "technician",
        "that",
        "the",
        "this",
        "unit",
        "unsaved",
        "verified",
        "with",
    }
)


def _is_invisible_or_ignorable_char(ch: str) -> bool:
    """Return True for invisible Unicode format/filler/variation/joiner chars (R5-B1, R7-B1)."""
    cp = ord(ch)
    if cp in (
        0x00AD,  # Soft hyphen
        0x034F,  # Combining grapheme joiner
        0x061C,  # Arabic letter mark
        0x115F,  # Hangul choseong filler
        0x1160,  # Hangul jungseong filler
        0x17B4,  # Khmer vowel inherent aq
        0x17B5,  # Khmer vowel inherent aa
        0x180E,  # Mongolian vowel separator
        0x2800,  # Braille pattern blank
        0x3164,  # Hangul filler (cat Lo, Default_Ignorable_Code_Point)
        0xFEFF,  # Zero-width no-break space / BOM
        0xFFA0,  # Halfwidth Hangul filler
    ):
        return True
    if (
        (0x180B <= cp <= 0x180F)
        or (0x200B <= cp <= 0x200F)
        or (0x202A <= cp <= 0x202E)
        or (0x2060 <= cp <= 0x206F)
        or (0xFE00 <= cp <= 0xFE0F)
        or (0xFFF0 <= cp <= 0xFFFF)
        or (0x1BCA0 <= cp <= 0x1BCA3)
        or (0x1D173 <= cp <= 0x1D17A)
        or (0xE0000 <= cp <= 0xE0FFF)
    ):
        return True
    cat = unicodedata.category(ch)
    if cat in ("Cf", "Mn", "Cs", "Co"):
        return True
    if cat == "Cc" and ch not in ("\t", "\n", "\r"):
        return True
    if cp > 127:
        uname = unicodedata.name(ch, "")
        if "FILLER" in uname or "BLANK" in uname or "ZERO WIDTH" in uname:
            return True
    return False


def _normalize_privacy_text(text: str) -> str:
    """Unicode-preserving casefolded normalization stripping invisible separators (R3-B1, R5-B1)."""
    nfkc = unicodedata.normalize("NFKC", str(text or "")).casefold()
    stripped = "".join(ch for ch in nfkc if not _is_invisible_or_ignorable_char(ch))
    cleaned = "".join(ch if ch.isalnum() else " " for ch in stripped)
    return " ".join(cleaned.split())


def _is_nonspaced_script_char(ch: str) -> bool:
    """Return True for scripts without mandatory word spaces (CJK, Kana, Hangul, Thai, etc.)."""
    cp = ord(ch)
    return (
        (0x3040 <= cp <= 0x30FF)  # Hiragana + Katakana
        or (0x3400 <= cp <= 0x4DBF)  # CJK Extension A
        or (0x4E00 <= cp <= 0x9FFF)  # CJK Unified Ideographs
        or (0xF900 <= cp <= 0xFAFF)  # CJK Compatibility Ideographs
        or (0xAC00 <= cp <= 0xD7AF)  # Hangul Syllables
        or (0x0E00 <= cp <= 0x0E7F)  # Thai
        or (0x0E80 <= cp <= 0x0EFF)  # Lao
        or (0x1000 <= cp <= 0x109F)  # Myanmar
        or (0x1780 <= cp <= 0x17FF)  # Khmer
        or (0x20000 <= cp <= 0x2CEAF)  # CJK Extensions B-E
    )


def _extract_nonspaced_runs(norm_text: str) -> list[str]:
    """Return contiguous runs of non-spaced script characters."""
    runs: list[str] = []
    buf: list[str] = []
    for ch in norm_text:
        if _is_nonspaced_script_char(ch):
            buf.append(ch)
        elif buf:
            runs.append("".join(buf))
            buf = []
    if buf:
        runs.append("".join(buf))
    return runs


def contains_private_note_leak(candidate_text: str, private_notes: Sequence[str]) -> bool:
    """Return True if candidate public text contains full, partial, or Unicode private content."""
    cand_norm = _normalize_privacy_text(candidate_text)
    if not cand_norm:
        return False
    cand_words = set(cand_norm.split())
    # R6-B1 & R7-B1: Space-collapsed AND ASCII-only compact candidates close zero-width,
    # Hangul-filler, Braille-blank, or arbitrary non-ASCII insertion bypasses forever.
    cand_compact = cand_norm.replace(" ", "")
    cand_ascii_compact = "".join(ch for ch in cand_compact if ch.isascii() and ch.isalnum())
    cand_nonspaced_joined = "".join(_extract_nonspaced_runs(cand_norm))
    cand_ns_bigrams: set[str] = set()
    if len(cand_nonspaced_joined) >= 2:
        for idx in range(len(cand_nonspaced_joined) - 1):
            cand_ns_bigrams.add(cand_nonspaced_joined[idx : idx + 2])
    for note in private_notes:
        pn_norm = _normalize_privacy_text(note)
        if not pn_norm:
            continue
        if len(pn_norm) >= 2 and pn_norm in cand_norm:
            return True
        pn_compact = pn_norm.replace(" ", "")
        if len(pn_compact) >= 6 and pn_compact in cand_compact:
            return True
        pn_tokens = pn_norm.split()
        pn_words = set(pn_tokens)
        if len(pn_words) >= 3 and pn_words.issubset(cand_words):
            return True
        # R3-B1 & R6-B1: Catch non-Latin / Cyrillic / accented private tokens (len >= 2)
        for tok in pn_tokens:
            if len(tok) >= 2 and any(ord(ch) > 127 for ch in tok):
                if tok in cand_norm or tok in cand_compact:
                    return True
        # R3-B1 & R5-B1: Catch embedded or separator-split fragments inside continuous
        # CJK / Kana / Hangul / Thai private notes (including ZWSP / variation-selector /
        # space-split variants of "極秘契約" from "東京工場の極秘契約情報").
        if cand_ns_bigrams:
            pn_ns_joined = "".join(_extract_nonspaced_runs(pn_norm))
            if len(pn_ns_joined) >= 2:
                for idx in range(len(pn_ns_joined) - 1):
                    if pn_ns_joined[idx : idx + 2] in cand_ns_bigrams:
                        return True
        # R2-B4, R6-B1 & R7-B1: Catch partial private-note fragments via contiguous meaningful
        # bigrams in spaced, compact, AND ASCII-only compact forms.
        meaningful_tokens = [t for t in pn_tokens if len(t) >= 3 and t not in _PRIVACY_COMMON_WORDS]
        for idx in range(len(meaningful_tokens) - 1):
            w1, w2 = meaningful_tokens[idx], meaningful_tokens[idx + 1]
            joined = f"{w1}{w2}"
            if (
                f"{w1} {w2}" in cand_norm
                or joined in cand_compact
                or (joined.isascii() and joined in cand_ascii_compact)
            ):
                return True
        for idx in range(len(pn_tokens) - 1):
            w1, w2 = pn_tokens[idx], pn_tokens[idx + 1]
            if (
                len(w1) >= 3
                and len(w2) >= 3
                and w1 not in _PRIVACY_COMMON_WORDS
                and w2 not in _PRIVACY_COMMON_WORDS
            ):
                joined = f"{w1}{w2}"
                if (
                    f"{w1} {w2}" in cand_norm
                    or joined in cand_compact
                    or (joined.isascii() and joined in cand_ascii_compact)
                ):
                    return True
    return False


def compute_passdown_draft_digest(
    *,
    draft_id: str,
    draft_revision: int,
    equipment_model: str,
    summary_text: str,
    citations: Sequence[dict[str, Any]],
) -> str:
    """Compute deterministic SHA-256 digest binding exact draft content & citations."""
    payload = {
        "draft_id": str(draft_id),
        "draft_revision": int(draft_revision),
        "equipment_model": str(equipment_model),
        "summary_text": str(summary_text),
        "citation_ids": [str(c.get("id") or "") for c in citations],
    }
    return hashlib.sha256(
        json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
    ).hexdigest()


class IntegratedLedger:
    """SQLite WAL ledger for integrated jobs, holds, leases, corrections, and disclosures."""

    def __init__(
        self,
        conn: sqlite3.Connection,
        *,
        clock: Callable[[], datetime] = lambda: datetime.now(timezone.utc),
    ) -> None:
        self._conn = conn
        self._clock = clock

    def _now(self) -> datetime:
        return self._clock().astimezone(timezone.utc)

    def _utc_iso(self, now: Optional[datetime] = None) -> str:
        dt = self._now() if now is None else now.astimezone(timezone.utc)
        return dt.replace(microsecond=0).isoformat().replace("+00:00", "Z")

    def _now_ms(self, now: Optional[datetime] = None) -> int:
        dt = self._now() if now is None else now.astimezone(timezone.utc)
        return int(dt.timestamp() * 1000)

    # ------------------------------------------------------------------
    # Internal helpers (caller holds BEGIN IMMEDIATE transaction)
    # ------------------------------------------------------------------

    def _get_job_row_locked(self, tenant_id: str, job_id: str) -> sqlite3.Row:
        row = self._conn.execute(
            "SELECT * FROM integrated_jobs WHERE tenant_id = ? AND job_id = ?;",
            (tenant_id, job_id),
        ).fetchone()
        if row is None:
            raise IntegratedLedgerError(404, "JOB_NOT_FOUND", f"Job {job_id!r} not found")
        return row

    def _authorize_job_access_locked(
        self,
        *,
        auth: IntegratedAuthContext,
        job: sqlite3.Row,
        action: str,
    ) -> None:
        """Fail-closed job membership, device enrollment, and action permission guard."""
        if not auth.entitled:
            raise IntegratedLedgerError(
                403, "NOT_ENTITLED", "Caller is not entitled for integrated voice actions"
            )
        if not str(auth.authenticated_device_id or "").strip():
            raise IntegratedLedgerError(
                403, "DEVICE_IDENTITY_MISSING", "Authenticated device identity is required"
            )
        if not (set(auth.roles) & {"technician", "supervisor", "admin"}):
            raise IntegratedLedgerError(
                403, "ACTION_FORBIDDEN", f"Caller lacks permission for {action}"
            )
        dev_row = self._conn.execute(
            """
            SELECT revoked_at FROM integrated_devices
            WHERE tenant_id = ? AND user_id = ? AND device_id = ?;
            """,
            (auth.tenant_id, auth.user_id, auth.authenticated_device_id),
        ).fetchone()
        if dev_row is not None and dev_row["revoked_at"] is not None:
            raise IntegratedLedgerError(
                403, "DEVICE_REVOKED", "Authenticated device has been revoked"
            )
        if str(job["owner_user_id"]) == auth.user_id:
            return
        if auth.is_supervisor:
            return
        session_row = self._conn.execute(
            """
            SELECT 1 FROM integrated_sessions
            WHERE tenant_id = ? AND job_id = ? AND user_id = ?
              AND authenticated_device_id = ?
              AND state IN ('reserved', 'connecting', 'bound')
            LIMIT 1;
            """,
            (auth.tenant_id, str(job["job_id"]), auth.user_id, auth.authenticated_device_id),
        ).fetchone()
        if session_row is not None:
            return
        raise IntegratedLedgerError(
            403,
            "JOB_ACCESS_DENIED",
            f"Caller {auth.user_id!r} is not authorized for {action} on job {job['job_id']!r}",
        )

    def _retire_obsolete_equipment_observations_locked(
        self,
        *,
        tenant_id: str,
        job_id: str,
        reason: str,
        ts: str,
    ) -> list[str]:
        """Retire component & passdown observations on equipment change while preserving audit."""
        rows = self._conn.execute(
            """
            SELECT obs_id FROM integrated_observations
            WHERE tenant_id = ? AND job_id = ?
              AND (scope = 'component' OR kind = 'passdown')
              AND status != 'retired';
            """,
            (tenant_id, job_id),
        ).fetchall()
        retired_ids = [str(r["obs_id"]) for r in rows]
        if retired_ids:
            self._conn.execute(
                """
                UPDATE integrated_observations
                SET status = 'retired'
                WHERE tenant_id = ? AND job_id = ?
                  AND (scope = 'component' OR kind = 'passdown')
                  AND status != 'retired';
                """,
                (tenant_id, job_id),
            )
            self._append_event_locked(
                tenant_id=tenant_id,
                job_id=job_id,
                event_type="equipment_observations_retired",
                payload={"retired_obs_ids": retired_ids, "reason": reason},
                ts=ts,
            )
        return retired_ids

    def _get_scope_hold_locked(
        self, tenant_id: str, scope_type: str, scope_id: str
    ) -> tuple[str, int]:
        row = self._conn.execute(
            """
            SELECT hold_level, hold_version
            FROM integrated_scope_holds
            WHERE tenant_id = ? AND scope_type = ? AND scope_id = ?;
            """,
            (tenant_id, scope_type, scope_id),
        ).fetchone()
        if row is None:
            return ("NONE", 0)
        return (str(row["hold_level"]), int(row["hold_version"]))

    def _open_candidates_locked(self, tenant_id: str, job_id: str) -> list[str]:
        rows = self._conn.execute(
            """
            SELECT candidate_id
            FROM integrated_correction_candidates
            WHERE tenant_id = ? AND job_id = ? AND status = 'open'
            ORDER BY created_at ASC, candidate_id ASC;
            """,
            (tenant_id, job_id),
        ).fetchall()
        return [str(r["candidate_id"]) for r in rows]

    def _append_event_locked(
        self,
        *,
        tenant_id: str,
        job_id: str,
        event_type: str,
        payload: dict[str, Any],
        ts: str,
    ) -> tuple[str, int]:
        row = self._conn.execute(
            "SELECT seq FROM integrated_jobs WHERE tenant_id = ? AND job_id = ?;",
            (tenant_id, job_id),
        ).fetchone()
        next_seq = (int(row["seq"]) if row is not None else 0) + 1
        self._conn.execute(
            """
            UPDATE integrated_jobs
            SET seq = ?, updated_at = ?
            WHERE tenant_id = ? AND job_id = ?;
            """,
            (next_seq, ts, tenant_id, job_id),
        )
        event_id = f"ievt_{uuid.uuid4().hex[:16]}"
        self._conn.execute(
            """
            INSERT INTO integrated_events (
                event_id, tenant_id, job_id, seq, event_type, payload_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?);
            """,
            (event_id, tenant_id, job_id, next_seq, event_type, json.dumps(payload), ts),
        )
        return (event_id, next_seq)

    def _invalidate_previews_and_bump_grants_locked(
        self,
        *,
        tenant_id: str,
        job_id: str,
        audiences: Sequence[str] = ("shift", "management"),
        ts: str,
    ) -> None:
        if "shift" in audiences:
            self._conn.execute(
                """
                UPDATE integrated_jobs
                SET shift_grant_generation = shift_grant_generation + 1, updated_at = ?
                WHERE tenant_id = ? AND job_id = ?;
                """,
                (ts, tenant_id, job_id),
            )
            self._conn.execute(
                """
                UPDATE integrated_previews
                SET consumed_at = COALESCE(consumed_at, ?)
                WHERE tenant_id = ? AND job_id = ? AND audience = 'shift' AND consumed_at IS NULL;
                """,
                (ts, tenant_id, job_id),
            )
        if "management" in audiences:
            self._conn.execute(
                """
                UPDATE integrated_jobs
                SET management_grant_generation = management_grant_generation + 1, updated_at = ?
                WHERE tenant_id = ? AND job_id = ?;
                """,
                (ts, tenant_id, job_id),
            )
            self._conn.execute(
                """
                UPDATE integrated_previews
                SET consumed_at = COALESCE(consumed_at, ?)
                WHERE tenant_id = ? AND job_id = ? AND audience = 'management'
                  AND consumed_at IS NULL;
                """,
                (ts, tenant_id, job_id),
            )

    def _build_snapshot_locked(
        self,
        *,
        tenant_id: str,
        job_id: str,
        session_id: Optional[str] = None,
    ) -> dict[str, Any]:
        job = self._get_job_row_locked(tenant_id, job_id)
        site_id = str(job["site_id"])
        asset_id = str(job["asset_id"])
        site_hold, site_hold_version = self._get_scope_hold_locked(tenant_id, "site", site_id)
        asset_hold, asset_hold_version = self._get_scope_hold_locked(tenant_id, "asset", asset_id)
        job_hold = str(job["job_hold"])
        latched_external_hold = str(job["latched_external_hold"])
        effective_hold = max_hold(job_hold, latched_external_hold, site_hold, asset_hold)
        open_candidates = self._open_candidates_locked(tenant_id, job_id)
        unresolved_fence = len(open_candidates) > 0

        obs_rows = self._conn.execute(
            """
            SELECT obs_id, kind, scope, status, submitted_asset_id, submitted_asset_epoch,
                   submitted_fact_epoch, effective_fact_epoch, rev, text, value, unit,
                   actor_user_id, is_private, created_at
            FROM integrated_observations
            WHERE tenant_id = ? AND job_id = ? AND status != 'retired'
            ORDER BY rev ASC, created_at ASC;
            """,
            (tenant_id, job_id),
        ).fetchall()
        observations = [dict(r) for r in obs_rows]
        private_note_texts = [
            str(o.get("text") or "").strip()
            for o in observations
            if bool(o.get("is_private")) and str(o.get("text") or "").strip()
        ]

        disc_rows = self._conn.execute(
            """
            SELECT disclosure_id, audience, grant_generation, job_revision, status, created_at
            FROM integrated_disclosures
            WHERE tenant_id = ? AND job_id = ? AND status = 'active'
            ORDER BY created_at ASC;
            """,
            (tenant_id, job_id),
        ).fetchall()
        grants = [dict(r) for r in disc_rows]

        active_citations: list[dict[str, Any]] = []
        passdown_draft: Optional[dict[str, Any]] = None
        lookup_status = "idle"
        lookup_query: Optional[str] = None
        has_passdown_row = False
        lookup_generation = 0
        try:
            draft_row = self._conn.execute(
                """
                SELECT draft_id, draft_revision, draft_digest, equipment_model,
                       summary_text, citations_json, citation_status, unsupported_notice,
                       lookup_status, lookup_query, lookup_generation, status,
                       prior_approval_invalidated, approval_version, saved_obs_id,
                       saved_at, updated_at
                FROM integrated_passdown_drafts
                WHERE tenant_id = ? AND job_id = ?;
                """,
                (tenant_id, job_id),
            ).fetchone()
            if draft_row is not None:
                has_passdown_row = True
                parsed_cits = json.loads(str(draft_row["citations_json"] or "[]"))
                if isinstance(parsed_cits, list):
                    active_citations = [c for c in parsed_cits if isinstance(c, dict)]
                lookup_status = str(draft_row["lookup_status"] or "idle")
                raw_lookup_query = (
                    str(draft_row["lookup_query"])
                    if draft_row["lookup_query"] is not None
                    else None
                )
                lookup_query = (
                    None
                    if (
                        raw_lookup_query
                        and contains_private_note_leak(raw_lookup_query, private_note_texts)
                    )
                    else raw_lookup_query
                )
                lookup_generation = int(draft_row["lookup_generation"] or 0)
                has_draft_body = bool(str(draft_row["summary_text"] or "").strip())
                if has_draft_body:
                    passdown_draft = {
                        "draft_id": str(draft_row["draft_id"]),
                        "draft_revision": int(draft_row["draft_revision"]),
                        "draft_digest": str(draft_row["draft_digest"]),
                        "equipment_model": str(draft_row["equipment_model"] or ""),
                        "summary_text": str(draft_row["summary_text"]),
                        "citation_status": str(draft_row["citation_status"] or "idle"),
                        "unsupported_notice": draft_row["unsupported_notice"],
                        "lookup_status": lookup_status,
                        "lookup_query": lookup_query,
                        "lookup_generation": lookup_generation,
                        "status": str(draft_row["status"]),
                        "saved": str(draft_row["status"]) == "saved",
                        "prior_approval_invalidated": bool(draft_row["prior_approval_invalidated"]),
                        "approval_version": int(draft_row["approval_version"]),
                        "saved_obs_id": draft_row["saved_obs_id"],
                        "saved_at": draft_row["saved_at"],
                        "updated_at": str(draft_row["updated_at"]),
                    }
        except sqlite3.OperationalError:
            pass
        confirmed_key = _canonical_equipment_key(job["confirmed_model"])
        current_asset_epoch = int(job["asset_epoch"])
        current_fact_epoch = int(job["fact_epoch"])
        if not has_passdown_row:
            raw_cits = self._get_job_citations_locked(tenant_id, job_id)
            active_citations = [
                c
                for c in raw_cits
                if int(c.get("assetEpoch", current_asset_epoch)) == current_asset_epoch
                and int(c.get("effectiveFactEpoch", current_fact_epoch)) == current_fact_epoch
                and (
                    not confirmed_key
                    or _canonical_equipment_key(str(c.get("model") or "")) == confirmed_key
                )
            ]
        elif str(draft_row["citation_status"] or "") != "unsupported_model":
            seen_ids = {str(c.get("id") or "") for c in active_citations if c.get("id")}
            for persisted in self._get_job_citations_locked(tenant_id, job_id):
                pid = str(persisted.get("id") or "")
                if pid and pid in seen_ids:
                    continue
                if int(persisted.get("assetEpoch", current_asset_epoch)) != current_asset_epoch:
                    continue
                if (
                    int(persisted.get("effectiveFactEpoch", current_fact_epoch))
                    != current_fact_epoch
                ):
                    continue
                if (
                    confirmed_key
                    and _canonical_equipment_key(str(persisted.get("model") or "")) != confirmed_key
                ):
                    continue
                active_citations.append(persisted)
                if pid:
                    seen_ids.add(pid)

        playback_stopped = False
        try:
            stop_row = self._conn.execute(
                """
                SELECT stopped FROM integrated_playback_stops
                WHERE tenant_id = ? AND job_id = ?;
                """,
                (tenant_id, job_id),
            ).fetchone()
            if stop_row is not None:
                playback_stopped = int(stop_row["stopped"]) == 1
        except sqlite3.OperationalError:
            pass

        return {
            "v": 1,
            "type": "snapshot",
            "tenant": tenant_id,
            "site": site_id,
            "session": session_id or "",
            "job": job_id,
            "seq": int(job["seq"]),
            "job_revision": int(job["job_revision"]),
            "safety_version": int(job["safety_version"]),
            "site_hold_version": site_hold_version,
            "asset_hold_version": asset_hold_version,
            "external_latch_version": int(job["external_latch_version"]),
            "correction_fence_version": int(job["correction_fence_version"]),
            "open_correction_candidate_ids": open_candidates,
            "lease_epoch": int(job["lease_epoch"]),
            "lease_state": str(job["lease_state"]),
            "unresolved_correction_fence": unresolved_fence,
            "job_hold": job_hold,
            "latched_external_hold": latched_external_hold,
            "effective_hold": effective_hold,
            "asset_id": asset_id,
            "asset_epoch": int(job["asset_epoch"]),
            "fact_epoch": int(job["fact_epoch"]),
            "observations": observations,
            "citations": active_citations,
            "passdown_draft": passdown_draft,
            "lookup_status": lookup_status,
            "lookup_query": lookup_query,
            "lookup_generation": lookup_generation,
            "playback_stopped": playback_stopped,
            "grants": grants,
            "shift_grant_generation": int(job["shift_grant_generation"]),
            "management_grant_generation": int(job["management_grant_generation"]),
            "confirmed_vendor": job["confirmed_vendor"],
            "confirmed_model": job["confirmed_model"],
            "confirmed_code": job["confirmed_code"],
        }

    # ------------------------------------------------------------------
    # Job creation & queries
    # ------------------------------------------------------------------

    def create_job(
        self,
        *,
        tenant_id: str,
        owner_user_id: str,
        site_id: str = "site-default",
        asset_id: str = "asset-unassigned",
        job_id: Optional[str] = None,
        now: Optional[datetime] = None,
    ) -> dict[str, Any]:
        ts = self._utc_iso(now)
        jid = job_id or f"ijob_{uuid.uuid4().hex[:12]}"
        with transaction(self._conn, immediate=True):
            self._conn.execute(
                """
                INSERT INTO integrated_jobs (
                    job_id, tenant_id, owner_user_id, site_id, asset_id,
                    created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?);
                """,
                (jid, tenant_id, owner_user_id, site_id, asset_id, ts, ts),
            )
            self._conn.execute(
                """
                INSERT INTO integrated_job_historical_scopes (
                    tenant_id, job_id, site_id, asset_id, asset_epoch, recorded_at
                ) VALUES (?, ?, ?, ?, 1, ?);
                """,
                (tenant_id, jid, site_id, asset_id, ts),
            )
            return self._build_snapshot_locked(tenant_id=tenant_id, job_id=jid)

    def get_snapshot(
        self,
        *,
        tenant_id: str,
        job_id: str,
        session_id: Optional[str] = None,
        auth: Optional[IntegratedAuthContext] = None,
    ) -> dict[str, Any]:
        with transaction(self._conn, immediate=False):
            if auth is not None:
                job = self._get_job_row_locked(auth.tenant_id, job_id)
                self._authorize_job_access_locked(auth=auth, job=job, action="get_job_snapshot")
            return self._build_snapshot_locked(
                tenant_id=tenant_id, job_id=job_id, session_id=session_id
            )

    def _get_private_note_texts_locked(self, tenant_id: str, job_id: str) -> list[str]:
        rows = self._conn.execute(
            """
            SELECT text FROM integrated_observations
            WHERE tenant_id = ? AND job_id = ? AND is_private = 1 AND status != 'retired';
            """,
            (tenant_id, job_id),
        ).fetchall()
        return [str(r["text"] or "").strip() for r in rows if str(r["text"] or "").strip()]

    def get_private_note_texts(self, *, tenant_id: str, job_id: str) -> list[str]:
        """Return active technician-private note strings for leak-prevention checks."""
        with transaction(self._conn, immediate=False):
            self._get_job_row_locked(tenant_id, job_id)
            return self._get_private_note_texts_locked(tenant_id, job_id)

    def _get_job_citations_locked(self, tenant_id: str, job_id: str) -> list[dict[str, Any]]:
        rows = self._conn.execute(
            """
            SELECT citation_json
            FROM integrated_job_citations
            WHERE tenant_id = ? AND job_id = ?
            ORDER BY created_at ASC, citation_id ASC;
            """,
            (tenant_id, job_id),
        ).fetchall()
        out: list[dict[str, Any]] = []
        for row in rows:
            try:
                parsed = json.loads(str(row["citation_json"]))
                if isinstance(parsed, dict):
                    out.append(parsed)
            except (TypeError, ValueError):
                continue
        return out

    def get_job_citations(self, *, tenant_id: str, job_id: str) -> list[dict[str, Any]]:
        """Return all persisted verified OEM citations for a job."""
        with transaction(self._conn, immediate=False):
            self._get_job_row_locked(tenant_id, job_id)
            return self._get_job_citations_locked(tenant_id, job_id)

    def upsert_job_citations(
        self,
        *,
        tenant_id: str,
        job_id: str,
        citations: Sequence[dict[str, Any]],
        now: Optional[datetime] = None,
    ) -> list[dict[str, Any]]:
        """Persist verified OEM citation dicts onto a job (idempotent upsert by citation id)."""
        ts = self._utc_iso(now)
        with transaction(self._conn, immediate=True):
            job = self._get_job_row_locked(tenant_id, job_id)
            default_asset_epoch = int(job["asset_epoch"])
            default_fact_epoch = int(job["fact_epoch"])
            wrote = False
            for cit in citations:
                if not isinstance(cit, dict):
                    continue
                cit_id = str(cit.get("id") or "").strip()
                if not cit_id:
                    continue
                asset_ep = int(cit.get("assetEpoch", default_asset_epoch))
                fact_ep = int(cit.get("effectiveFactEpoch", default_fact_epoch))
                payload: dict[str, Any] = {
                    "id": cit_id,
                    "model": str(cit.get("model") or ""),
                    "edition": str(cit.get("edition") or ""),
                    "documentHash": str(cit.get("documentHash") or ""),
                    "pageLabel": str(cit.get("pageLabel") or ""),
                    "title": str(cit.get("title") or ""),
                    "available": bool(cit.get("available", True)),
                    "excerpt": str(cit.get("excerpt") or ""),
                    "safetyNotes": str(cit.get("safetyNotes") or ""),
                    "faultCode": str(cit.get("faultCode") or ""),
                    "officialPublicUrl": str(cit.get("officialPublicUrl") or ""),
                    "assetEpoch": asset_ep,
                    "effectiveFactEpoch": fact_ep,
                }
                for extra_key in (
                    "pageNumber",
                    "printedPageLabel",
                    "fileUrl",
                    "sourceUrl",
                    "pdfSha256",
                    "publicationId",
                    "chapterLabel",
                    "offlinePage",
                ):
                    if extra_key in cit and cit[extra_key] is not None:
                        payload[extra_key] = cit[extra_key]
                self._conn.execute(
                    """
                    INSERT INTO integrated_job_citations (
                        tenant_id, job_id, citation_id, citation_json,
                        asset_epoch, effective_fact_epoch, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(tenant_id, job_id, citation_id) DO UPDATE SET
                        citation_json = excluded.citation_json,
                        asset_epoch = excluded.asset_epoch,
                        effective_fact_epoch = excluded.effective_fact_epoch,
                        updated_at = excluded.updated_at;
                    """,
                    (
                        tenant_id,
                        job_id,
                        cit_id,
                        json.dumps(payload),
                        asset_ep,
                        fact_ep,
                        ts,
                        ts,
                    ),
                )
                wrote = True
            if wrote:
                self._conn.execute(
                    """
                    UPDATE integrated_jobs
                    SET seq = seq + 1, updated_at = ?
                    WHERE tenant_id = ? AND job_id = ?;
                    """,
                    (ts, tenant_id, job_id),
                )
            return self._get_job_citations_locked(tenant_id, job_id)

    def update_extracted_equipment(
        self,
        *,
        tenant_id: str,
        job_id: str,
        vendor: Optional[str] = None,
        model: Optional[str] = None,
        fault_code: Optional[str] = None,
        now: Optional[datetime] = None,
    ) -> dict[str, Any]:
        """Persist non-conflicting nameplate equipment, or open a correction fence on conflict.

        INT-02: If the job already has confirmed equipment or an active passdown draft for a
        different equipment family, NEVER silently overwrite `confirmed_model` or keep obsolete
        citations/approvals alive. Instead, open a `photo_equipment_conflict` correction fence,
        advance `asset_epoch` + `job_revision`, clear stale citations, and invalidate the prior
        passdown draft so any stale approval is rejected with HTTP 409 and zero writes.
        """
        ts = self._utc_iso(now)
        with transaction(self._conn, immediate=True):
            job = self._get_job_row_locked(tenant_id, job_id)
            incoming_vendor = vendor.strip() if vendor and vendor.strip() else None
            incoming_model = model.strip() if model and model.strip() else None
            incoming_code = fault_code.strip() if fault_code and fault_code.strip() else None

            draft_row = None
            try:
                draft_row = self._conn.execute(
                    """
                    SELECT draft_id, draft_revision, draft_digest, equipment_model,
                           summary_text, lookup_generation, approval_version, status
                    FROM integrated_passdown_drafts
                    WHERE tenant_id = ? AND job_id = ?;
                    """,
                    (tenant_id, job_id),
                ).fetchone()
            except sqlite3.OperationalError:
                draft_row = None

            existing_confirmed_model = str(job["confirmed_model"] or "").strip() or None
            existing_draft_model = (
                str(draft_row["equipment_model"] or "").strip() or None
                if draft_row is not None
                else None
            )
            existing_confirmed_vendor = str(job["confirmed_vendor"] or "").strip() or None

            incoming_model_key = _canonical_equipment_key(incoming_model)
            existing_model_keys = [
                k
                for k in (
                    _canonical_equipment_key(existing_confirmed_model),
                    _canonical_equipment_key(existing_draft_model),
                )
                if k is not None
            ]
            model_conflict = bool(
                incoming_model_key is not None
                and any(k != incoming_model_key for k in existing_model_keys)
            )
            incoming_vendor_key = _canonical_vendor_key(incoming_vendor)
            existing_vendor_key = _canonical_vendor_key(existing_confirmed_vendor)
            vendor_conflict = bool(
                not existing_model_keys
                and incoming_vendor_key is not None
                and existing_vendor_key is not None
                and incoming_vendor_key != existing_vendor_key
            )

            if model_conflict or vendor_conflict:
                cand = self._add_correction_candidate_locked(
                    tenant_id=tenant_id,
                    job_id=job_id,
                    kind="unverified_spoken_correction",
                    details={
                        "source": "photo_equipment_conflict",
                        "existing_confirmed_model": existing_confirmed_model,
                        "existing_draft_model": existing_draft_model,
                        "existing_confirmed_vendor": existing_confirmed_vendor,
                        "extracted_vendor": incoming_vendor,
                        "extracted_model": incoming_model,
                        "extracted_fault_code": incoming_code,
                    },
                    ts=ts,
                )
                self._conn.execute(
                    """
                    UPDATE integrated_jobs
                    SET asset_epoch = asset_epoch + 1,
                        job_revision = job_revision + 1,
                        seq = seq + 1,
                        updated_at = ?
                    WHERE tenant_id = ? AND job_id = ?;
                    """,
                    (ts, tenant_id, job_id),
                )
                self._conn.execute(
                    "DELETE FROM integrated_job_citations WHERE tenant_id = ? AND job_id = ?;",
                    (tenant_id, job_id),
                )
                if draft_row is not None:
                    next_draft_rev = int(draft_row["draft_revision"]) + 1
                    next_approval_ver = int(draft_row["approval_version"]) + 1
                    next_lookup_gen = int(draft_row["lookup_generation"]) + 1
                    invalidated_digest = compute_passdown_draft_digest(
                        draft_id=str(draft_row["draft_id"]),
                        draft_revision=next_draft_rev,
                        equipment_model="",
                        summary_text="",
                        citations=(),
                    )
                    notice = (
                        f"Photo nameplate ({incoming_model or incoming_vendor}) conflicts with "
                        f"active equipment ({existing_draft_model or existing_confirmed_model}). "
                        "Explicitly confirm equipment correction before citing or saving."
                    )
                    self._conn.execute(
                        """
                        UPDATE integrated_passdown_drafts
                        SET draft_revision = ?,
                            draft_digest = ?,
                            equipment_model = '',
                            summary_text = '',
                            citations_json = '[]',
                            citation_status = 'canceled',
                            unsupported_notice = ?,
                            lookup_status = 'idle',
                            lookup_generation = ?,
                            status = 'unsaved',
                            prior_approval_invalidated = 1,
                            approval_version = ?,
                            saved_obs_id = NULL,
                            saved_at = NULL,
                            updated_at = ?
                        WHERE tenant_id = ? AND job_id = ?;
                        """,
                        (
                            next_draft_rev,
                            invalidated_digest,
                            notice,
                            next_lookup_gen,
                            next_approval_ver,
                            ts,
                            tenant_id,
                            job_id,
                        ),
                    )
                snap = self._build_snapshot_locked(tenant_id=tenant_id, job_id=job_id)
                snap["equipment_conflict"] = True
                snap["reconciliation_required"] = True
                snap["correction_candidate"] = cand
                return snap

            next_vendor = incoming_vendor or job["confirmed_vendor"]
            next_model = incoming_model or job["confirmed_model"]
            next_code = incoming_code or job["confirmed_code"]
            self._conn.execute(
                """
                UPDATE integrated_jobs
                SET confirmed_vendor = ?,
                    confirmed_model = ?,
                    confirmed_code = ?,
                    seq = seq + 1,
                    updated_at = ?
                WHERE tenant_id = ? AND job_id = ?;
                """,
                (next_vendor, next_model, next_code, ts, tenant_id, job_id),
            )
            snap = self._build_snapshot_locked(tenant_id=tenant_id, job_id=job_id)
            snap["equipment_conflict"] = False
            snap["reconciliation_required"] = False
            return snap

    def list_jobs(
        self,
        *,
        tenant_id: str,
        user_id: Optional[str] = None,
        limit: int = 50,
    ) -> list[dict[str, Any]]:
        with transaction(self._conn, immediate=False):
            if user_id is not None:
                rows = self._conn.execute(
                    """
                    SELECT job_id FROM integrated_jobs
                    WHERE tenant_id = ? AND owner_user_id = ?
                    ORDER BY updated_at DESC, job_id ASC
                    LIMIT ?;
                    """,
                    (tenant_id, user_id, int(limit)),
                ).fetchall()
            else:
                rows = self._conn.execute(
                    """
                    SELECT job_id FROM integrated_jobs
                    WHERE tenant_id = ?
                    ORDER BY updated_at DESC, job_id ASC
                    LIMIT ?;
                    """,
                    (tenant_id, int(limit)),
                ).fetchall()
            return [
                self._build_snapshot_locked(tenant_id=tenant_id, job_id=str(r["job_id"]))
                for r in rows
            ]

    # ------------------------------------------------------------------
    # Unconditional monotonic safety escalation & scope latching
    # ------------------------------------------------------------------

    def _latch_scope_and_jobs_locked(
        self,
        *,
        tenant_id: str,
        scope_type: str,
        scope_id: str,
        origin_job_id: str,
        ts: str,
    ) -> tuple[int, list[str], list[dict[str, Any]]]:
        """Atomically latch a site/asset scope and every unresolved job bound to it."""
        cur_level, cur_ver = self._get_scope_hold_locked(tenant_id, scope_type, scope_id)
        next_ver = cur_ver + 1
        next_level = max_hold(cur_level, "HAZARD_TERMINAL")
        self._conn.execute(
            """
            INSERT INTO integrated_scope_holds (
                tenant_id, scope_type, scope_id, hold_level, hold_version, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(tenant_id, scope_type, scope_id) DO UPDATE SET
                hold_level = excluded.hold_level,
                hold_version = excluded.hold_version,
                updated_at = excluded.updated_at;
            """,
            (tenant_id, scope_type, scope_id, next_level, next_ver, ts),
        )

        if scope_type == "site":
            rows = self._conn.execute(
                """
                SELECT job_id FROM integrated_jobs
                WHERE tenant_id = ? AND site_id = ? AND resolved = 0;
                """,
                (tenant_id, scope_id),
            ).fetchall()
        else:
            rows = self._conn.execute(
                """
                SELECT job_id FROM integrated_jobs
                WHERE tenant_id = ? AND asset_id = ? AND resolved = 0;
                """,
                (tenant_id, scope_id),
            ).fetchall()

        latched_jobs: list[str] = []
        opaque_events: list[dict[str, Any]] = []
        for r in rows:
            target_job_id = str(r["job_id"])
            if target_job_id == origin_job_id:
                continue
            self._conn.execute(
                """
                UPDATE integrated_jobs
                SET latched_external_hold = 'HAZARD_TERMINAL',
                    external_latch_version = external_latch_version + 1,
                    updated_at = ?
                WHERE tenant_id = ? AND job_id = ?;
                """,
                (ts, tenant_id, target_job_id),
            )
            self._invalidate_previews_and_bump_grants_locked(
                tenant_id=tenant_id, job_id=target_job_id, ts=ts
            )
            # Opaque external_scope_hold: NEVER includes originating job_id, actor, or notes!
            opaque_payload = {
                "type": "external_scope_hold",
                "scope_type": scope_type,
                "scope_id": scope_id,
                "hold_level": "HAZARD_TERMINAL",
                "scope_hold_version": next_ver,
            }
            event_id, seq = self._append_event_locked(
                tenant_id=tenant_id,
                job_id=target_job_id,
                event_type="external_scope_hold",
                payload=opaque_payload,
                ts=ts,
            )
            latched_jobs.append(target_job_id)
            opaque_events.append(
                {
                    "target_job_id": target_job_id,
                    "event_id": event_id,
                    "seq": seq,
                    "payload": opaque_payload,
                }
            )

        return (next_ver, latched_jobs, opaque_events)

    def _escalate_hold_locked(
        self,
        *,
        tenant_id: str,
        user_id: str,
        job_id: str,
        escalation_seq: int,
        hold_tier: str,
        reported_site_id: Optional[str],
        reported_asset_id: Optional[str],
        scope_provenance: str,
        reason: str,
        ts: str,
    ) -> dict[str, Any]:
        if hold_tier not in ("SAFETY_CHECK_UNRESOLVED", "HAZARD_TERMINAL"):
            hold_tier = "HAZARD_TERMINAL"

        existing_ack = self._conn.execute(
            """
            SELECT safety_version, latched_scopes_json
            FROM integrated_escalation_acks
            WHERE tenant_id = ? AND user_id = ? AND job_id = ? AND escalation_seq = ?;
            """,
            (tenant_id, user_id, job_id, int(escalation_seq)),
        ).fetchone()
        if existing_ack is not None:
            snap = self._build_snapshot_locked(tenant_id=tenant_id, job_id=job_id)
            return {
                "escalation_seq": int(escalation_seq),
                "idempotent_replay": True,
                "safety_version": int(existing_ack["safety_version"]),
                "latched_scopes": json.loads(str(existing_ack["latched_scopes_json"])),
                "snapshot": snap,
                "opaque_external_events": [],
            }

        job = self._get_job_row_locked(tenant_id, job_id)
        next_job_hold = max_hold(str(job["job_hold"]), hold_tier)
        next_safety_ver = int(job["safety_version"]) + 1
        self._conn.execute(
            """
            UPDATE integrated_jobs
            SET job_hold = ?,
                safety_version = ?,
                updated_at = ?
            WHERE tenant_id = ? AND job_id = ?;
            """,
            (next_job_hold, next_safety_ver, ts, tenant_id, job_id),
        )
        self._invalidate_previews_and_bump_grants_locked(tenant_id=tenant_id, job_id=job_id, ts=ts)

        scopes_to_latch: list[tuple[str, str]] = []
        if scope_provenance == "reconstruct_all_historical_scopes":
            hist_rows = self._conn.execute(
                """
                SELECT DISTINCT site_id, asset_id
                FROM integrated_job_historical_scopes
                WHERE tenant_id = ? AND job_id = ?;
                """,
                (tenant_id, job_id),
            ).fetchall()
            seen: set[tuple[str, str]] = set()
            for hr in hist_rows:
                a_id = str(hr["asset_id"])
                s_id = str(hr["site_id"])
                if a_id and a_id != "asset-unassigned" and ("asset", a_id) not in seen:
                    seen.add(("asset", a_id))
                    scopes_to_latch.append(("asset", a_id))
                if s_id and ("site", s_id) not in seen:
                    seen.add(("site", s_id))
                    scopes_to_latch.append(("site", s_id))
            if not scopes_to_latch:
                scopes_to_latch.append(("site", str(job["site_id"])))
        elif scope_provenance == "site_wide":
            eff_site = reported_site_id or str(job["site_id"])
            scopes_to_latch.append(("site", eff_site))
        else:
            eff_asset = reported_asset_id or str(job["asset_id"])
            eff_site = reported_site_id or str(job["site_id"])
            if eff_asset and eff_asset != "asset-unassigned":
                scopes_to_latch.append(("asset", eff_asset))
            else:
                scopes_to_latch.append(("site", eff_site))

        latched_scopes_out: list[dict[str, Any]] = []
        all_opaque_events: list[dict[str, Any]] = []
        for s_type, s_id in scopes_to_latch:
            ver, affected_jobs, opaque_evts = self._latch_scope_and_jobs_locked(
                tenant_id=tenant_id,
                scope_type=s_type,
                scope_id=s_id,
                origin_job_id=job_id,
                ts=ts,
            )
            latched_scopes_out.append(
                {
                    "scope_type": s_type,
                    "scope_id": s_id,
                    "hold_version": ver,
                    "affected_job_count": len(affected_jobs),
                }
            )
            all_opaque_events.extend(opaque_evts)

        self._append_event_locked(
            tenant_id=tenant_id,
            job_id=job_id,
            event_type="safety_hold_escalated",
            payload={
                "escalation_seq": int(escalation_seq),
                "job_hold": next_job_hold,
                "safety_version": next_safety_ver,
                "reason": reason,
            },
            ts=ts,
        )
        self._conn.execute(
            """
            INSERT INTO integrated_escalation_acks (
                tenant_id, user_id, job_id, escalation_seq,
                safety_version, latched_scopes_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?);
            """,
            (
                tenant_id,
                user_id,
                job_id,
                int(escalation_seq),
                next_safety_ver,
                json.dumps(latched_scopes_out),
                ts,
            ),
        )
        snap = self._build_snapshot_locked(tenant_id=tenant_id, job_id=job_id)
        return {
            "escalation_seq": int(escalation_seq),
            "idempotent_replay": False,
            "safety_version": next_safety_ver,
            "latched_scopes": latched_scopes_out,
            "snapshot": snap,
            "opaque_external_events": all_opaque_events,
        }

    def escalate_hold(
        self,
        *,
        auth: IntegratedAuthContext,
        job_id: str,
        escalation_seq: int,
        hold_tier: str = "HAZARD_TERMINAL",
        reported_site_id: Optional[str] = None,
        reported_asset_id: Optional[str] = None,
        reported_asset_epoch: Optional[int] = None,
        scope_provenance: str = "explicit",
        reason: str = "hazard_reported",
        now: Optional[datetime] = None,
    ) -> dict[str, Any]:
        """Unconditional monotonic safety escalation (never gated on leases or epochs)."""
        del reported_asset_epoch  # Provenance recorded by caller; escalation is unconditional.
        ts = self._utc_iso(now)
        with transaction(self._conn, immediate=True):
            return self._escalate_hold_locked(
                tenant_id=auth.tenant_id,
                user_id=auth.user_id,
                job_id=job_id,
                escalation_seq=escalation_seq,
                hold_tier=hold_tier,
                reported_site_id=reported_site_id,
                reported_asset_id=reported_asset_id,
                scope_provenance=scope_provenance,
                reason=reason,
                ts=ts,
            )

    def clear_external_latch(
        self,
        *,
        auth: IntegratedAuthContext,
        job_id: str,
        expected_external_latch_version: int,
        reason: str = "supervisor_verified_reassignment",
        now: Optional[datetime] = None,
    ) -> dict[str, Any]:
        """Supervisor-only versioned clearance of `latched_external_hold` (keeps job_hold)."""
        if not auth.is_supervisor:
            raise IntegratedLedgerError(
                403, "SUPERVISOR_REQUIRED", "Only supervisors may clear external hold latches"
            )
        ts = self._utc_iso(now)
        with transaction(self._conn, immediate=True):
            job = self._get_job_row_locked(auth.tenant_id, job_id)
            cur_ver = int(job["external_latch_version"])
            if int(expected_external_latch_version) != cur_ver:
                raise IntegratedLedgerError(
                    409,
                    "STALE_EXTERNAL_LATCH_VERSION",
                    f"Expected external_latch_version={cur_ver}, "
                    f"got {expected_external_latch_version}",
                )
            site_hold, _ = self._get_scope_hold_locked(auth.tenant_id, "site", str(job["site_id"]))
            asset_hold, _ = self._get_scope_hold_locked(
                auth.tenant_id, "asset", str(job["asset_id"])
            )
            if site_hold != "NONE" or asset_hold != "NONE":
                raise IntegratedLedgerError(
                    409,
                    "SCOPE_STILL_HELD",
                    "Cannot clear external latch while current site or asset scope is held",
                )
            next_ver = cur_ver + 1
            self._conn.execute(
                """
                UPDATE integrated_jobs
                SET latched_external_hold = 'NONE',
                    external_latch_version = ?,
                    updated_at = ?
                WHERE tenant_id = ? AND job_id = ?;
                """,
                (next_ver, ts, auth.tenant_id, job_id),
            )
            self._append_event_locked(
                tenant_id=auth.tenant_id,
                job_id=job_id,
                event_type="external_latch_cleared",
                payload={
                    "external_latch_version": next_ver,
                    "actor_user_id": auth.user_id,
                    "reason": reason,
                },
                ts=ts,
            )
            return self._build_snapshot_locked(tenant_id=auth.tenant_id, job_id=job_id)

    # ------------------------------------------------------------------
    # Two-phase offline_correction_lease (lease_reserved -> lease_active)
    # ------------------------------------------------------------------

    def reserve_correction_lease(
        self,
        *,
        auth: IntegratedAuthContext,
        job_id: str,
        active_peer_session_ids: Sequence[str] = (),
        max_peer_lease_expiry_ms: Optional[int] = None,
        now: Optional[datetime] = None,
    ) -> dict[str, Any]:
        """Reserve an offline_correction_lease; immediately invalidates grants & previews."""
        ts = self._utc_iso(now)
        now_ms = self._now_ms(now)
        peers = sorted({str(p) for p in active_peer_session_ids if str(p)})
        with transaction(self._conn, immediate=True):
            job = self._get_job_row_locked(auth.tenant_id, job_id)
            self._authorize_job_access_locked(auth=auth, job=job, action="reserve_correction_lease")
            if str(job["lease_state"]) != "none":
                raise IntegratedLedgerError(
                    409,
                    "LEASE_ALREADY_HELD",
                    "An offline correction lease is already reserved or active for this job",
                )
            next_lease_epoch = int(job["lease_epoch"]) + 1
            next_res_epoch = int(job["lease_reservation_epoch"]) + 1
            next_state = "lease_reserved" if peers else "lease_active"
            expiry_ms = (
                int(max_peer_lease_expiry_ms)
                if max_peer_lease_expiry_ms is not None
                else (now_ms + 5500 if peers else None)
            )
            self._conn.execute(
                """
                UPDATE integrated_jobs
                SET lease_epoch = ?,
                    lease_state = ?,
                    lease_holder_device_id = ?,
                    lease_holder_user_id = ?,
                    lease_reservation_epoch = ?,
                    lease_max_peer_expiry_ms = ?,
                    lease_pending_peers_json = ?,
                    updated_at = ?
                WHERE tenant_id = ? AND job_id = ?;
                """,
                (
                    next_lease_epoch,
                    next_state,
                    auth.authenticated_device_id,
                    auth.user_id,
                    next_res_epoch,
                    expiry_ms,
                    json.dumps(peers),
                    ts,
                    auth.tenant_id,
                    job_id,
                ),
            )
            self._invalidate_previews_and_bump_grants_locked(
                tenant_id=auth.tenant_id, job_id=job_id, ts=ts
            )
            self._append_event_locked(
                tenant_id=auth.tenant_id,
                job_id=job_id,
                event_type="lease_state_changed",
                payload={
                    "lease_state": next_state,
                    "lease_epoch": next_lease_epoch,
                    "reservation_epoch": next_res_epoch,
                    "holder_device_id": auth.authenticated_device_id,
                },
                ts=ts,
            )
            snap = self._build_snapshot_locked(tenant_id=auth.tenant_id, job_id=job_id)
            return {
                "job_id": job_id,
                "lease_state": next_state,
                "lease_epoch": next_lease_epoch,
                "reservation_epoch": next_res_epoch,
                "holder_device_id": auth.authenticated_device_id,
                "pending_peer_session_ids": peers,
                "max_peer_lease_expiry_ms": expiry_ms,
                "snapshot": snap,
            }

    def record_suppression_ack(
        self,
        *,
        tenant_id: str,
        job_id: str,
        reservation_epoch: int,
        peer_session_id: str,
        readiness_generation: int,
        device_id: str,
        lease_epoch: int,
        now: Optional[datetime] = None,
    ) -> dict[str, Any]:
        """Validate bound `suppression_ack` and promote `lease_reserved -> lease_active`."""
        del readiness_generation, device_id  # Validated for presence/binding by WS caller.
        ts = self._utc_iso(now)
        now_ms = self._now_ms(now)
        with transaction(self._conn, immediate=True):
            job = self._get_job_row_locked(tenant_id, job_id)
            if str(job["lease_state"]) != "lease_reserved":
                return {"accepted": False, "reason": "NO_RESERVED_LEASE"}
            if int(reservation_epoch) != int(job["lease_reservation_epoch"]) or int(
                lease_epoch
            ) != int(job["lease_epoch"]):
                return {"accepted": False, "reason": "STALE_RESERVATION_OR_LEASE_EPOCH"}

            pending: list[str] = list(json.loads(str(job["lease_pending_peers_json"] or "[]")))
            if peer_session_id not in pending:
                return {"accepted": False, "reason": "UNKNOWN_PEER_SESSION"}

            pending.remove(peer_session_id)
            expiry_ms = job["lease_max_peer_expiry_ms"]
            promote = len(pending) == 0 or (expiry_ms is not None and now_ms >= int(expiry_ms))
            next_state = "lease_active" if promote else "lease_reserved"
            self._conn.execute(
                """
                UPDATE integrated_jobs
                SET lease_state = ?,
                    lease_pending_peers_json = ?,
                    updated_at = ?
                WHERE tenant_id = ? AND job_id = ?;
                """,
                (next_state, json.dumps(pending), ts, tenant_id, job_id),
            )
            if promote:
                self._append_event_locked(
                    tenant_id=tenant_id,
                    job_id=job_id,
                    event_type="lease_state_changed",
                    payload={
                        "lease_state": "lease_active",
                        "lease_epoch": int(job["lease_epoch"]),
                        "reservation_epoch": int(job["lease_reservation_epoch"]),
                        "holder_device_id": job["lease_holder_device_id"],
                    },
                    ts=ts,
                )
            return {
                "accepted": True,
                "lease_state": next_state,
                "remaining_peers": pending,
                "lease_epoch": int(job["lease_epoch"]),
            }

    def check_lease_expiry_promotion(
        self, *, tenant_id: str, job_id: str, now: Optional[datetime] = None
    ) -> dict[str, Any]:
        """Promote `lease_reserved -> lease_active` if `max_peer_lease_expiry_ms` elapsed."""
        ts = self._utc_iso(now)
        now_ms = self._now_ms(now)
        with transaction(self._conn, immediate=True):
            job = self._get_job_row_locked(tenant_id, job_id)
            if str(job["lease_state"]) == "lease_reserved":
                expiry_ms = job["lease_max_peer_expiry_ms"]
                if expiry_ms is not None and now_ms >= int(expiry_ms):
                    self._conn.execute(
                        """
                        UPDATE integrated_jobs
                        SET lease_state = 'lease_active',
                            lease_pending_peers_json = '[]',
                            updated_at = ?
                        WHERE tenant_id = ? AND job_id = ?;
                        """,
                        (ts, tenant_id, job_id),
                    )
                    self._append_event_locked(
                        tenant_id=tenant_id,
                        job_id=job_id,
                        event_type="lease_state_changed",
                        payload={
                            "lease_state": "lease_active",
                            "lease_epoch": int(job["lease_epoch"]),
                            "reservation_epoch": int(job["lease_reservation_epoch"]),
                            "holder_device_id": job["lease_holder_device_id"],
                        },
                        ts=ts,
                    )
            return self._build_snapshot_locked(tenant_id=tenant_id, job_id=job_id)

    def release_or_revoke_lease(
        self,
        *,
        auth: IntegratedAuthContext,
        job_id: str,
        reason: str = "released",
        force_revoke: bool = False,
        now: Optional[datetime] = None,
    ) -> dict[str, Any]:
        """Release or revoke an active/reserved lease; advances lease_epoch & grantGeneration."""
        ts = self._utc_iso(now)
        with transaction(self._conn, immediate=True):
            job = self._get_job_row_locked(auth.tenant_id, job_id)
            self._authorize_job_access_locked(auth=auth, job=job, action="release_or_revoke_lease")
            if str(job["lease_state"]) == "none":
                return self._build_snapshot_locked(tenant_id=auth.tenant_id, job_id=job_id)

            holder = job["lease_holder_device_id"]
            if holder != auth.authenticated_device_id and not (force_revoke and auth.is_supervisor):
                raise IntegratedLedgerError(
                    403,
                    "DEVICE_IDENTITY_MISMATCH",
                    "Only the lease holder device or a supervisor may release/revoke this lease",
                )

            next_lease_epoch = int(job["lease_epoch"]) + 1
            self._conn.execute(
                """
                UPDATE integrated_jobs
                SET lease_epoch = ?,
                    lease_state = 'none',
                    lease_holder_device_id = NULL,
                    lease_holder_user_id = NULL,
                    lease_max_peer_expiry_ms = NULL,
                    lease_pending_peers_json = '[]',
                    updated_at = ?
                WHERE tenant_id = ? AND job_id = ?;
                """,
                (next_lease_epoch, ts, auth.tenant_id, job_id),
            )
            self._invalidate_previews_and_bump_grants_locked(
                tenant_id=auth.tenant_id, job_id=job_id, ts=ts
            )
            self._append_event_locked(
                tenant_id=auth.tenant_id,
                job_id=job_id,
                event_type="lease_state_changed",
                payload={
                    "lease_state": "none",
                    "lease_epoch": next_lease_epoch,
                    "reason": reason,
                },
                ts=ts,
            )
            return self._build_snapshot_locked(tenant_id=auth.tenant_id, job_id=job_id)

    # ------------------------------------------------------------------
    # Atomic operations (3-tuple epoch + active lease validation)
    # ------------------------------------------------------------------

    def apply_operation(
        self,
        *,
        auth: IntegratedAuthContext,
        job_id: str,
        operation_id: str,
        kind: str,
        expected_revision: int,
        submitted_asset_id: str,
        submitted_asset_epoch: int,
        submitted_fact_epoch: int,
        lease_epoch: Optional[int] = None,
        payload: Optional[dict[str, Any]] = None,
        resolved_candidate_ids: Optional[Sequence[str]] = None,
        expected_correction_fence_version: Optional[int] = None,
        passdown_draft_resolver: Optional[Callable[[str, str, int, int], dict[str, Any]]] = None,
        now: Optional[datetime] = None,
    ) -> dict[str, Any]:
        """Execute an idempotent job operation with atomic 3-tuple epoch + lease checks."""
        ts = self._utc_iso(now)
        body = payload or {}
        req_digest = hashlib.sha256(
            json.dumps(
                {
                    "kind": kind,
                    "expected_revision": expected_revision,
                    "submitted_asset_id": submitted_asset_id,
                    "submitted_asset_epoch": submitted_asset_epoch,
                    "submitted_fact_epoch": submitted_fact_epoch,
                    "lease_epoch": lease_epoch,
                    "payload": body,
                    "resolved_candidate_ids": list(resolved_candidate_ids or ()),
                    "expected_correction_fence_version": expected_correction_fence_version,
                },
                sort_keys=True,
            ).encode("utf-8")
        ).hexdigest()

        with transaction(self._conn, immediate=True):
            # 1. Verify job exists and caller is authorized (authorization before dedup).
            job = self._get_job_row_locked(auth.tenant_id, job_id)
            self._authorize_job_access_locked(auth=auth, job=job, action=f"apply_operation:{kind}")

            # 2. Check idempotency dedup before revision conflicts.
            dedup = self._conn.execute(
                """
                SELECT request_digest, response_json
                FROM integrated_operations_dedup
                WHERE tenant_id = ? AND job_id = ? AND operation_id = ?;
                """,
                (auth.tenant_id, job_id, operation_id),
            ).fetchone()
            if dedup is not None:
                if str(dedup["request_digest"]) != req_digest:
                    raise IntegratedLedgerError(
                        409,
                        "IDEMPOTENCY_CONFLICT",
                        "operation_id was previously used with a different payload",
                    )
                cached = dict(json.loads(str(dedup["response_json"])))
                cached["deduplicated"] = True
                return cached

            # 3. Ordinary private notes do not require a lease or advance fact_epoch.
            if kind == "private_note":
                obs_id = f"iobs_{uuid.uuid4().hex[:12]}"
                text = str(body.get("text") or "").strip()
                if not text:
                    raise IntegratedLedgerError(400, "EMPTY_NOTE", "Note text is required")
                self._conn.execute(
                    """
                    INSERT INTO integrated_observations (
                        obs_id, tenant_id, job_id, kind, scope, status,
                        submitted_asset_id, submitted_asset_epoch,
                        submitted_fact_epoch, effective_fact_epoch,
                        rev, text, value, unit, actor_user_id, actor_device_id,
                        is_private, created_at
                    ) VALUES (?, ?, ?, 'private_note', 'incident', 'active',
                              ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, 1, ?);
                    """,
                    (
                        obs_id,
                        auth.tenant_id,
                        job_id,
                        str(job["asset_id"]),
                        int(job["asset_epoch"]),
                        int(job["fact_epoch"]),
                        int(job["fact_epoch"]),
                        int(job["job_revision"]),
                        text,
                        auth.user_id,
                        auth.authenticated_device_id,
                        ts,
                    ),
                )
                self._conn.execute(
                    """
                    UPDATE integrated_jobs
                    SET seq = seq + 1, updated_at = ?
                    WHERE tenant_id = ? AND job_id = ?;
                    """,
                    (ts, auth.tenant_id, job_id),
                )
                resp = {
                    "operation_id": operation_id,
                    "kind": kind,
                    "obs_id": obs_id,
                    "job_revision": int(job["job_revision"]),
                    "asset_epoch": int(job["asset_epoch"]),
                    "fact_epoch": int(job["fact_epoch"]),
                    "effective_fact_epoch": int(job["fact_epoch"]),
                }
                self._conn.execute(
                    """
                    INSERT INTO integrated_operations_dedup (
                        tenant_id, job_id, operation_id, request_digest,
                        status_code, response_json, created_at
                    ) VALUES (?, ?, ?, ?, 200, ?, ?);
                    """,
                    (auth.tenant_id, job_id, operation_id, req_digest, json.dumps(resp), ts),
                )
                return resp

            if kind not in AUTHORITATIVE_OPERATION_KINDS:
                raise IntegratedLedgerError(400, "INVALID_OPERATION_KIND", f"Unknown kind {kind!r}")

            # 4. Authoritative corrections MUST hold an active lease on this authenticated device.
            cur_lease_state = str(job["lease_state"])
            cur_lease_epoch = int(job["lease_epoch"])
            cur_holder = job["lease_holder_device_id"]
            if cur_lease_state != "lease_active":
                raise IntegratedLedgerError(
                    409,
                    "LEASE_REVOKED",
                    f"Active offline_correction_lease required (current state: {cur_lease_state})",
                )
            if cur_holder != auth.authenticated_device_id:
                raise IntegratedLedgerError(
                    403,
                    "DEVICE_IDENTITY_MISMATCH",
                    "Authenticated device does not own the active correction lease",
                )
            if lease_epoch is None or int(lease_epoch) != cur_lease_epoch:
                raise IntegratedLedgerError(
                    409,
                    "LEASE_REVOKED",
                    f"Stale lease_epoch {lease_epoch}; current is {cur_lease_epoch}",
                )

            # 5. Strict 3-tuple epoch check BEFORE mutating or advancing fact_epoch.
            cur_asset_id = str(job["asset_id"])
            cur_asset_epoch = int(job["asset_epoch"])
            cur_fact_epoch = int(job["fact_epoch"])
            if (
                submitted_asset_id != cur_asset_id
                or int(submitted_asset_epoch) != cur_asset_epoch
                or int(submitted_fact_epoch) != cur_fact_epoch
            ):
                raise IntegratedLedgerError(
                    409,
                    "STALE_EPOCH",
                    "Submitted (asset_id, asset_epoch, fact_epoch) does not match current state",
                )

            cur_rev = int(job["job_revision"])
            if int(expected_revision) != cur_rev:
                raise IntegratedLedgerError(
                    409,
                    "STALE_REVISION",
                    f"Expected revision {cur_rev}, got {expected_revision}",
                )

            # 6. Optional correction-fence candidate resolution CAS.
            cur_fence_ver = int(job["correction_fence_version"])
            should_clear_fence = resolved_candidate_ids is not None or (
                kind == "correct_equipment" and expected_correction_fence_version is not None
            )
            if should_clear_fence:
                if (
                    expected_correction_fence_version is None
                    or int(expected_correction_fence_version) != cur_fence_ver
                ):
                    raise IntegratedLedgerError(
                        409,
                        "STALE_CORRECTION_FENCE_VERSION",
                        "expected_correction_fence_version does not match current version",
                    )
                if resolved_candidate_ids is not None:
                    for cid in resolved_candidate_ids:
                        self._conn.execute(
                            """
                            UPDATE integrated_correction_candidates
                            SET status = 'resolved', resolved_at = ?, resolved_by_device_id = ?
                            WHERE tenant_id = ? AND job_id = ? AND candidate_id = ?
                              AND status = 'open';
                            """,
                            (ts, auth.authenticated_device_id, auth.tenant_id, job_id, str(cid)),
                        )
                else:
                    self._conn.execute(
                        """
                        UPDATE integrated_correction_candidates
                        SET status = 'resolved', resolved_at = ?, resolved_by_device_id = ?
                        WHERE tenant_id = ? AND job_id = ? AND status = 'open';
                        """,
                        (ts, auth.authenticated_device_id, auth.tenant_id, job_id),
                    )
                cur_fence_ver += 1
                self._conn.execute(
                    """
                    UPDATE integrated_jobs
                    SET correction_fence_version = ?, updated_at = ?
                    WHERE tenant_id = ? AND job_id = ?;
                    """,
                    (cur_fence_ver, ts, auth.tenant_id, job_id),
                )

            next_rev = cur_rev + 1
            next_asset_epoch = cur_asset_epoch
            next_fact_epoch = cur_fact_epoch
            obs_id: Optional[str] = None

            if kind == "correct_equipment":
                # Mandatory historical scope-hold check BEFORE reassignment commits.
                old_asset_hold, _ = self._get_scope_hold_locked(
                    auth.tenant_id, "asset", cur_asset_id
                )
                old_site_hold, _ = self._get_scope_hold_locked(
                    auth.tenant_id, "site", str(job["site_id"])
                )
                if old_asset_hold != "NONE" or old_site_hold != "NONE":
                    self._conn.execute(
                        """
                        UPDATE integrated_jobs
                        SET latched_external_hold = 'HAZARD_TERMINAL',
                            external_latch_version = external_latch_version + 1,
                            updated_at = ?
                        WHERE tenant_id = ? AND job_id = ?;
                        """,
                        (ts, auth.tenant_id, job_id),
                    )

                new_asset_id = str(body.get("new_asset_id") or cur_asset_id)
                new_site_id = str(body.get("new_site_id") or job["site_id"])
                vendor_val = body.get("manufacturer") or body.get("vendor")
                model_val = body.get("model")
                fault_code_val = body.get("fault_code")
                next_asset_epoch = cur_asset_epoch + 1
                if any(v is not None for v in (vendor_val, model_val, fault_code_val)):
                    next_fact_epoch = cur_fact_epoch + 1
                self._retire_obsolete_equipment_observations_locked(
                    tenant_id=auth.tenant_id,
                    job_id=job_id,
                    reason="correct_equipment",
                    ts=ts,
                )
                self._conn.execute(
                    """
                    UPDATE integrated_jobs
                    SET site_id = ?,
                        asset_id = ?,
                        asset_epoch = ?,
                        fact_epoch = ?,
                        job_revision = ?,
                        confirmed_vendor = COALESCE(?, confirmed_vendor),
                        confirmed_model = COALESCE(?, confirmed_model),
                        confirmed_code = COALESCE(?, confirmed_code),
                        physical_unit = COALESCE(?, physical_unit),
                        updated_at = ?
                    WHERE tenant_id = ? AND job_id = ?;
                    """,
                    (
                        new_site_id,
                        new_asset_id,
                        next_asset_epoch,
                        next_fact_epoch,
                        next_rev,
                        vendor_val,
                        model_val,
                        fault_code_val,
                        body.get("physical_unit"),
                        ts,
                        auth.tenant_id,
                        job_id,
                    ),
                )
                self._conn.execute(
                    """
                    INSERT INTO integrated_job_historical_scopes (
                        tenant_id, job_id, site_id, asset_id, asset_epoch, recorded_at
                    ) VALUES (?, ?, ?, ?, ?, ?);
                    """,
                    (auth.tenant_id, job_id, new_site_id, new_asset_id, next_asset_epoch, ts),
                )
                try:
                    existing_draft = self._conn.execute(
                        """
                        SELECT draft_id, draft_revision, equipment_model, summary_text,
                               lookup_generation, approval_version
                        FROM integrated_passdown_drafts
                        WHERE tenant_id = ? AND job_id = ?;
                        """,
                        (auth.tenant_id, job_id),
                    ).fetchone()
                    if existing_draft is not None:
                        raw_corrected_model = str(
                            model_val or existing_draft["equipment_model"] or new_asset_id
                        )
                        next_draft_rev = int(existing_draft["draft_revision"]) + 1
                        next_lookup_gen = int(existing_draft["lookup_generation"]) + 1
                        next_approval_ver = int(existing_draft["approval_version"]) + 1
                        resolved_model = raw_corrected_model
                        resolved_cits: list[dict[str, Any]] = []
                        resolved_cit_status = "idle"
                        resolved_lookup_status = "idle"
                        resolved_notice: Optional[str] = None
                        updated_summary = (
                            f"Shift Passdown Draft (UNSAVED) — Job {job_id} | "
                            f"Asset: {new_asset_id}\n"
                            f"Equipment Model: {raw_corrected_model}\n"
                            "Cited OEM Manual: Previous citation cleared after model correction; "
                            "verify updated model citation.\n"
                            "Status: Draft only — requires explicit technician confirmation "
                            "on screen to save."
                        )
                        if passdown_draft_resolver is not None and str(model_val or "").strip():
                            resolved = passdown_draft_resolver(
                                str(model_val).strip(),
                                new_asset_id,
                                next_asset_epoch,
                                next_fact_epoch,
                            )
                            resolved_model = str(resolved.get("equipment_model") or resolved_model)
                            resolved_cits = [dict(c) for c in (resolved.get("citations") or [])]
                            resolved_cit_status = str(
                                resolved.get("citation_status") or "unsupported_model"
                            )
                            resolved_lookup_status = (
                                "unsupported"
                                if resolved_cit_status == "unsupported_model"
                                else "ready"
                            )
                            resolved_notice = resolved.get("unsupported_notice")
                            updated_summary = str(resolved.get("summary_text") or updated_summary)
                        new_digest = compute_passdown_draft_digest(
                            draft_id=str(existing_draft["draft_id"]),
                            draft_revision=next_draft_rev,
                            equipment_model=resolved_model,
                            summary_text=updated_summary,
                            citations=resolved_cits,
                        )
                        self._conn.execute(
                            """
                            UPDATE integrated_passdown_drafts
                            SET draft_revision = ?,
                                draft_digest = ?,
                                equipment_model = ?,
                                summary_text = ?,
                                citations_json = ?,
                                citation_status = ?,
                                unsupported_notice = ?,
                                lookup_status = ?,
                                lookup_generation = ?,
                                status = 'unsaved',
                                prior_approval_invalidated = 1,
                                approval_version = ?,
                                saved_obs_id = NULL,
                                saved_at = NULL,
                                updated_at = ?
                            WHERE tenant_id = ? AND job_id = ?;
                            """,
                            (
                                next_draft_rev,
                                new_digest,
                                resolved_model,
                                updated_summary,
                                json.dumps(resolved_cits),
                                resolved_cit_status,
                                resolved_notice,
                                resolved_lookup_status,
                                next_lookup_gen,
                                next_approval_ver,
                                ts,
                                auth.tenant_id,
                                job_id,
                            ),
                        )
                except sqlite3.OperationalError:
                    pass
            else:
                next_fact_epoch = cur_fact_epoch + 1
                obs_id = f"iobs_{uuid.uuid4().hex[:12]}"
                scope = str(body.get("scope") or "component")
                if scope not in ("incident", "component", "uncertain"):
                    scope = "component"
                self._conn.execute(
                    """
                    INSERT INTO integrated_observations (
                        obs_id, tenant_id, job_id, kind, scope, status,
                        submitted_asset_id, submitted_asset_epoch,
                        submitted_fact_epoch, effective_fact_epoch,
                        rev, text, value, unit, actor_user_id, actor_device_id,
                        is_private, created_at
                    ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?);
                    """,
                    (
                        obs_id,
                        auth.tenant_id,
                        job_id,
                        kind,
                        scope,
                        submitted_asset_id,
                        submitted_asset_epoch,
                        submitted_fact_epoch,
                        next_fact_epoch,
                        next_rev,
                        str(body.get("text") or ""),
                        str(body["value"]) if body.get("value") is not None else None,
                        str(body["unit"]) if body.get("unit") is not None else None,
                        auth.user_id,
                        auth.authenticated_device_id,
                        ts,
                    ),
                )
                self._conn.execute(
                    """
                    UPDATE integrated_jobs
                    SET fact_epoch = ?, job_revision = ?, updated_at = ?
                    WHERE tenant_id = ? AND job_id = ?;
                    """,
                    (next_fact_epoch, next_rev, ts, auth.tenant_id, job_id),
                )

            self._invalidate_previews_and_bump_grants_locked(
                tenant_id=auth.tenant_id, job_id=job_id, ts=ts
            )
            _, seq = self._append_event_locked(
                tenant_id=auth.tenant_id,
                job_id=job_id,
                event_type=f"operation_{kind}",
                payload={
                    "operation_id": operation_id,
                    "kind": kind,
                    "job_revision": next_rev,
                    "asset_epoch": next_asset_epoch,
                    "fact_epoch": next_fact_epoch,
                    "submitted_fact_epoch": submitted_fact_epoch,
                    "effective_fact_epoch": next_fact_epoch,
                },
                ts=ts,
            )
            snap = self._build_snapshot_locked(tenant_id=auth.tenant_id, job_id=job_id)
            resp = {
                "operation_id": operation_id,
                "kind": kind,
                "obs_id": obs_id,
                "seq": seq,
                "job_revision": next_rev,
                "asset_epoch": next_asset_epoch,
                "fact_epoch": next_fact_epoch,
                "submitted_fact_epoch": submitted_fact_epoch,
                "effective_fact_epoch": next_fact_epoch,
                "correction_fence_version": cur_fence_ver,
                "open_correction_candidate_ids": snap["open_correction_candidate_ids"],
                "unresolved_correction_fence": snap["unresolved_correction_fence"],
                "snapshot": snap,
            }
            self._conn.execute(
                """
                INSERT INTO integrated_operations_dedup (
                    tenant_id, job_id, operation_id, request_digest,
                    status_code, response_json, created_at
                ) VALUES (?, ?, ?, ?, 200, ?, ?);
                """,
                (auth.tenant_id, job_id, operation_id, req_digest, json.dumps(resp), ts),
            )
            return resp

    # ------------------------------------------------------------------
    # Spoken-correction candidate tracking & audited fence clearing
    # ------------------------------------------------------------------

    def _add_correction_candidate_locked(
        self,
        *,
        tenant_id: str,
        job_id: str,
        kind: str,
        details: dict[str, Any],
        ts: str,
    ) -> dict[str, Any]:
        """Append a correction candidate & bump correction_fence_version without touching lease."""
        job = self._get_job_row_locked(tenant_id, job_id)
        candidate_id = f"cand_{uuid.uuid4().hex[:12]}"
        next_fence_ver = int(job["correction_fence_version"]) + 1
        self._conn.execute(
            """
            INSERT INTO integrated_correction_candidates (
                candidate_id, tenant_id, job_id, kind, details_json, status, created_at
            ) VALUES (?, ?, ?, ?, ?, 'open', ?);
            """,
            (candidate_id, tenant_id, job_id, kind, json.dumps(details), ts),
        )
        self._conn.execute(
            """
            UPDATE integrated_jobs
            SET correction_fence_version = ?, updated_at = ?
            WHERE tenant_id = ? AND job_id = ?;
            """,
            (next_fence_ver, ts, tenant_id, job_id),
        )
        self._invalidate_previews_and_bump_grants_locked(tenant_id=tenant_id, job_id=job_id, ts=ts)
        event_type = (
            "spoken_correction_detected"
            if kind == "unverified_spoken_correction"
            else "offline_correction_reported"
        )
        self._append_event_locked(
            tenant_id=tenant_id,
            job_id=job_id,
            event_type=event_type,
            payload={
                "candidate_id": candidate_id,
                "kind": kind,
                "correction_fence_version": next_fence_ver,
            },
            ts=ts,
        )
        return {
            "candidate_id": candidate_id,
            "kind": kind,
            "correction_fence_version": next_fence_ver,
        }

    def add_attachment(
        self,
        *,
        auth: IntegratedAuthContext,
        job_id: str,
        filename: str,
        content_type: str,
        data_base64: str,
        caption: str = "",
        is_private: bool = True,
        now: Optional[datetime] = None,
    ) -> dict[str, Any]:
        """Validate, EXIF-check, and persist a job photo attachment + observation."""
        norm_ct = (content_type or "").strip().lower()
        if norm_ct not in ALLOWED_ATTACHMENT_CONTENT_TYPES:
            raise IntegratedLedgerError(
                400,
                "INVALID_CONTENT_TYPE",
                f"Unsupported attachment content_type {content_type!r}; "
                "allowed: image/jpeg, image/png",
            )
        clean_b64 = (data_base64 or "").strip()
        if clean_b64.startswith("data:") and "," in clean_b64:
            clean_b64 = clean_b64.split(",", 1)[1].strip()
        try:
            raw_bytes = base64.b64decode(clean_b64, validate=True)
        except (binascii.Error, ValueError) as exc:
            raise IntegratedLedgerError(
                400, "INVALID_BASE64", "Attachment data_base64 is not valid base64"
            ) from exc
        if len(raw_bytes) == 0:
            raise IntegratedLedgerError(400, "EMPTY_ATTACHMENT", "Attachment payload is empty")
        if len(raw_bytes) > MAX_ATTACHMENT_BYTES:
            raise IntegratedLedgerError(
                413,
                "ATTACHMENT_TOO_LARGE",
                f"Attachment exceeds maximum allowed size of {MAX_ATTACHMENT_BYTES} bytes",
            )
        if norm_ct == "image/jpeg" and _jpeg_has_exif_app1(raw_bytes):
            raise IntegratedLedgerError(
                400,
                "EXIF_METADATA_PRESENT",
                "Raw JPEG contains EXIF APP1 metadata; strip EXIF before uploading",
            )

        sha256_hex = hashlib.sha256(raw_bytes).hexdigest()
        safe_name = (filename or "photo.jpg").strip()[:200] or "photo.jpg"
        safe_caption = (caption or "").strip()[:500]
        priv_int = 1 if is_private else 0
        ts = self._utc_iso(now)
        attachment_id = f"iattch_{uuid.uuid4().hex[:12]}"
        obs_id = f"iobs_{uuid.uuid4().hex[:12]}"
        obs_text = (
            f"Photo attachment: {safe_caption} ({safe_name}, sha256:{sha256_hex[:12]})"
            if safe_caption
            else f"Photo attachment: {safe_name} (sha256:{sha256_hex[:12]})"
        )

        with transaction(self._conn, immediate=True):
            job = self._get_job_row_locked(auth.tenant_id, job_id)
            self._authorize_job_access_locked(auth=auth, job=job, action="add_attachment")
            next_seq = int(job["seq"]) + 1
            self._conn.execute(
                """
                INSERT INTO integrated_observations (
                    obs_id, tenant_id, job_id, kind, scope, status,
                    submitted_asset_id, submitted_asset_epoch,
                    submitted_fact_epoch, effective_fact_epoch,
                    rev, text, value, unit, actor_user_id, actor_device_id,
                    is_private, created_at
                ) VALUES (?, ?, ?, 'photo_attachment', 'incident', 'active',
                          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
                """,
                (
                    obs_id,
                    auth.tenant_id,
                    job_id,
                    str(job["asset_id"]),
                    int(job["asset_epoch"]),
                    int(job["fact_epoch"]),
                    int(job["fact_epoch"]),
                    int(job["job_revision"]),
                    obs_text,
                    sha256_hex,
                    norm_ct,
                    auth.user_id,
                    auth.authenticated_device_id,
                    priv_int,
                    ts,
                ),
            )
            self._conn.execute(
                """
                INSERT INTO integrated_attachments (
                    attachment_id, tenant_id, job_id, obs_id, filename, content_type,
                    size_bytes, sha256, caption, is_private,
                    actor_user_id, actor_device_id, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
                """,
                (
                    attachment_id,
                    auth.tenant_id,
                    job_id,
                    obs_id,
                    safe_name,
                    norm_ct,
                    len(raw_bytes),
                    sha256_hex,
                    safe_caption,
                    priv_int,
                    auth.user_id,
                    auth.authenticated_device_id,
                    ts,
                ),
            )
            self._conn.execute(
                """
                UPDATE integrated_jobs
                SET seq = ?, updated_at = ?
                WHERE tenant_id = ? AND job_id = ?;
                """,
                (next_seq, ts, auth.tenant_id, job_id),
            )

        return {
            "attachment_id": attachment_id,
            "job_id": job_id,
            "obs_id": obs_id,
            "filename": safe_name,
            "content_type": norm_ct,
            "size_bytes": len(raw_bytes),
            "sha256": sha256_hex,
            "caption": safe_caption,
            "is_private": bool(is_private),
            "seq": next_seq,
            "created_at": ts,
        }

    def record_spoken_correction(
        self,
        *,
        tenant_id: str,
        job_id: str,
        details: Optional[dict[str, Any]] = None,
        auth: Optional[IntegratedAuthContext] = None,
        now: Optional[datetime] = None,
    ) -> dict[str, Any]:
        """Record an unverified spoken correction candidate regardless of lease ownership."""
        ts = self._utc_iso(now)
        with transaction(self._conn, immediate=True):
            if auth is not None:
                job = self._get_job_row_locked(auth.tenant_id, job_id)
                self._authorize_job_access_locked(
                    auth=auth, job=job, action="record_spoken_correction"
                )
            res = self._add_correction_candidate_locked(
                tenant_id=tenant_id,
                job_id=job_id,
                kind="unverified_spoken_correction",
                details=details or {},
                ts=ts,
            )
            res["snapshot"] = self._build_snapshot_locked(tenant_id=tenant_id, job_id=job_id)
            return res

    def clear_correction_fence(
        self,
        *,
        auth: IntegratedAuthContext,
        job_id: str,
        resolved_candidate_ids: Sequence[str],
        expected_correction_fence_version: int,
        reason: str = "verified_resolution",
        now: Optional[datetime] = None,
    ) -> dict[str, Any]:
        """Audited CAS resolution of specific open correction candidates."""
        ts = self._utc_iso(now)
        with transaction(self._conn, immediate=True):
            job = self._get_job_row_locked(auth.tenant_id, job_id)
            self._authorize_job_access_locked(auth=auth, job=job, action="clear_correction_fence")
            cur_ver = int(job["correction_fence_version"])
            if int(expected_correction_fence_version) != cur_ver:
                raise IntegratedLedgerError(
                    409,
                    "STALE_CORRECTION_FENCE_VERSION",
                    f"Expected correction_fence_version={cur_ver}, "
                    f"got {expected_correction_fence_version}",
                )
            for cid in resolved_candidate_ids:
                self._conn.execute(
                    """
                    UPDATE integrated_correction_candidates
                    SET status = 'resolved', resolved_at = ?, resolved_by_device_id = ?
                    WHERE tenant_id = ? AND job_id = ? AND candidate_id = ? AND status = 'open';
                    """,
                    (ts, auth.authenticated_device_id, auth.tenant_id, job_id, str(cid)),
                )
            next_ver = cur_ver + 1
            self._conn.execute(
                """
                UPDATE integrated_jobs
                SET correction_fence_version = ?, updated_at = ?
                WHERE tenant_id = ? AND job_id = ?;
                """,
                (next_ver, ts, auth.tenant_id, job_id),
            )
            self._append_event_locked(
                tenant_id=auth.tenant_id,
                job_id=job_id,
                event_type="correction_fence_cleared",
                payload={
                    "resolved_candidate_ids": list(resolved_candidate_ids),
                    "correction_fence_version": next_ver,
                    "reason": reason,
                },
                ts=ts,
            )
            return self._build_snapshot_locked(tenant_id=auth.tenant_id, job_id=job_id)

    # ------------------------------------------------------------------
    # Hazard reconciliation (combinable multi-disposition + recovery_generation CAS)
    # ------------------------------------------------------------------

    def reconcile_recovery_fence(
        self,
        *,
        auth: IntegratedAuthContext,
        prior_boot_epoch: int,
        recovery_generation: int,
        confirmed_clean: bool,
        reported_hazards: Sequence[dict[str, Any]] = (),
        reported_corrections: Sequence[dict[str, Any]] = (),
        pending_escalations_present: bool = False,
        now: Optional[datetime] = None,
    ) -> dict[str, Any]:
        """Atomic multi-disposition hazard_reconciliation_event with single-use CAS."""
        del prior_boot_epoch
        ts = self._utc_iso(now)
        if confirmed_clean and (
            len(reported_hazards) > 0
            or len(reported_corrections) > 0
            or pending_escalations_present
        ):
            raise IntegratedLedgerError(
                400,
                "INVALID_RECONCILIATION",
                "confirmed_clean is prohibited when hazards, corrections, or escalations exist",
            )

        with transaction(self._conn, immediate=True):
            dev = self._conn.execute(
                """
                SELECT session_boot_epoch, recovery_fence_required, active_recovery_generation
                FROM integrated_devices
                WHERE tenant_id = ? AND user_id = ? AND device_id = ?;
                """,
                (auth.tenant_id, auth.user_id, auth.authenticated_device_id),
            ).fetchone()
            if dev is None:
                raise IntegratedLedgerError(403, "DEVICE_IDENTITY_MISMATCH", "Device not enrolled")

            active_gen = int(dev["active_recovery_generation"])
            if int(recovery_generation) != active_gen or not bool(dev["recovery_fence_required"]):
                raise IntegratedLedgerError(
                    409,
                    "STALE_RECOVERY_GENERATION",
                    f"Recovery generation {recovery_generation} does not match active {active_gen}",
                )

            committed_hazards: list[dict[str, Any]] = []
            for idx, haz in enumerate(reported_hazards):
                job_ids = haz.get("job_ids") or []
                if isinstance(job_ids, str):
                    job_ids = [job_ids]
                for jid in job_ids:
                    esc_seq = int(haz.get("escalation_seq") or (active_gen * 1000 + idx + 1))
                    res = self._escalate_hold_locked(
                        tenant_id=auth.tenant_id,
                        user_id=auth.user_id,
                        job_id=str(jid),
                        escalation_seq=esc_seq,
                        hold_tier=str(haz.get("hold_tier") or "HAZARD_TERMINAL"),
                        reported_site_id=haz.get("reported_site_id"),
                        reported_asset_id=haz.get("reported_asset_id"),
                        scope_provenance=str(
                            haz.get("scope_provenance") or "reconstruct_all_historical_scopes"
                        ),
                        reason=str(haz.get("details") or "reconciled_offline_hazard"),
                        ts=ts,
                    )
                    committed_hazards.append(
                        {"job_id": str(jid), "safety_version": res["safety_version"]}
                    )

            committed_corrections: list[dict[str, Any]] = []
            for corr in reported_corrections:
                job_ids = corr.get("job_ids") or []
                if isinstance(job_ids, str):
                    job_ids = [job_ids]
                for jid in job_ids:
                    cand = self._add_correction_candidate_locked(
                        tenant_id=auth.tenant_id,
                        job_id=str(jid),
                        kind="recovered_lost_correction",
                        details={"details": corr.get("details") or "recovered_lost_correction"},
                        ts=ts,
                    )
                    committed_corrections.append(
                        {
                            "job_id": str(jid),
                            "candidate_id": cand["candidate_id"],
                            "correction_fence_version": cand["correction_fence_version"],
                        }
                    )

            # Atomically consume recovery_generation and advance session_boot_epoch.
            next_boot = int(dev["session_boot_epoch"]) + 1
            next_gen = active_gen + 1
            self._conn.execute(
                """
                UPDATE integrated_devices
                SET recovery_fence_required = 0,
                    active_recovery_generation = ?,
                    session_boot_epoch = ?,
                    updated_at = ?
                WHERE tenant_id = ? AND user_id = ? AND device_id = ?;
                """,
                (
                    next_gen,
                    next_boot,
                    ts,
                    auth.tenant_id,
                    auth.user_id,
                    auth.authenticated_device_id,
                ),
            )
            return {
                "reconciled": True,
                "consumed_recovery_generation": active_gen,
                "session_boot_epoch": next_boot,
                "committed_hazards": committed_hazards,
                "committed_corrections": committed_corrections,
            }

    # ------------------------------------------------------------------
    # Device-bound previews, orthogonal disclosures & recovery-exempt revoke
    # ------------------------------------------------------------------

    def _assert_device_not_recovery_fenced_locked(self, auth: IntegratedAuthContext) -> None:
        dev = self._conn.execute(
            """
            SELECT recovery_fence_required
            FROM integrated_devices
            WHERE tenant_id = ? AND user_id = ? AND device_id = ?;
            """,
            (auth.tenant_id, auth.user_id, auth.authenticated_device_id),
        ).fetchone()
        if dev is not None and bool(dev["recovery_fence_required"]):
            raise IntegratedLedgerError(
                409,
                "RECOVERY_FENCE_REQUIRED",
                "Explicit hazard reconciliation is required before previewing or disclosing",
            )

    def create_preview(
        self,
        *,
        auth: IntegratedAuthContext,
        job_id: str,
        audience: str,
        ttl_seconds: int = 300,
        now: Optional[datetime] = None,
    ) -> dict[str, Any]:
        """Mint a device-bound single-use preview for `shift` or `management`."""
        if audience not in ("shift", "management"):
            raise IntegratedLedgerError(
                400, "INVALID_AUDIENCE", "Audience must be shift or management"
            )
        dt_now = self._now() if now is None else now.astimezone(timezone.utc)
        ts = self._utc_iso(dt_now)
        expires_at = self._utc_iso(dt_now + timedelta(seconds=ttl_seconds))

        with transaction(self._conn, immediate=True):
            job = self._get_job_row_locked(auth.tenant_id, job_id)
            self._authorize_job_access_locked(auth=auth, job=job, action="create_preview")
            self._assert_device_not_recovery_fenced_locked(auth)
            snap = self._build_snapshot_locked(tenant_id=auth.tenant_id, job_id=job_id)
            if snap["lease_state"] != "none":
                raise IntegratedLedgerError(
                    409,
                    "LEASE_ACTIVE_OR_RESERVED",
                    "Cannot preview report while a correction lease is reserved or active",
                )
            if snap["unresolved_correction_fence"]:
                raise IntegratedLedgerError(
                    409,
                    "CORRECTION_FENCE_ACTIVE",
                    "Cannot preview report while unresolved correction candidates exist",
                )

            # Redact private notes, retired observations, and any observation leaking private text.
            private_texts = [
                str(o["text"])
                for o in snap["observations"]
                if o.get("is_private") and str(o.get("text") or "").strip()
            ]
            public_obs = [
                {
                    "obs_id": o["obs_id"],
                    "kind": o["kind"],
                    "rev": o["rev"],
                    "text": o["text"],
                    "value": o["value"],
                    "unit": o["unit"],
                }
                for o in snap["observations"]
                if not o.get("is_private")
                and not contains_private_note_leak(str(o.get("text") or ""), private_texts)
            ]
            rendered_obj = {
                "audience": audience,
                "job_id": job_id,
                "job_revision": snap["job_revision"],
                "asset_id": snap["asset_id"],
                "effective_hold": snap["effective_hold"],
                "observations": public_obs,
            }
            rendered_bytes = json.dumps(rendered_obj, sort_keys=True)
            preview_digest = hashlib.sha256(rendered_bytes.encode("utf-8")).hexdigest()
            grant_gen = (
                int(snap["shift_grant_generation"])
                if audience == "shift"
                else int(snap["management_grant_generation"])
            )
            preview_id = f"iprv_{uuid.uuid4().hex[:16]}"
            self._conn.execute(
                """
                INSERT INTO integrated_previews (
                    preview_id, tenant_id, job_id, audience,
                    actor_user_id, authenticated_device_id,
                    job_revision, lease_epoch, correction_fence_version,
                    safety_version, site_hold_version, asset_hold_version,
                    effective_hold, grant_generation,
                    rendered_bytes, preview_digest, expires_at, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
                """,
                (
                    preview_id,
                    auth.tenant_id,
                    job_id,
                    audience,
                    auth.user_id,
                    auth.authenticated_device_id,
                    int(snap["job_revision"]),
                    int(snap["lease_epoch"]),
                    int(snap["correction_fence_version"]),
                    int(snap["safety_version"]),
                    int(snap["site_hold_version"]),
                    int(snap["asset_hold_version"]),
                    str(snap["effective_hold"]),
                    grant_gen,
                    rendered_bytes,
                    preview_digest,
                    expires_at,
                    ts,
                ),
            )
            return {
                "preview_id": preview_id,
                "audience": audience,
                "job_id": job_id,
                "job_revision": int(snap["job_revision"]),
                "grant_generation": grant_gen,
                "preview_digest": preview_digest,
                "rendered_bytes": rendered_bytes,
                "expires_at": expires_at,
            }

    def publish_disclosure(
        self,
        *,
        auth: IntegratedAuthContext,
        job_id: str,
        audience: str,
        preview_id: str,
        preview_digest: str,
        grant_generation: int,
        now: Optional[datetime] = None,
    ) -> dict[str, Any]:
        """Atomic CAS publication for `share_shift` or `approve_management_report`."""
        dt_now = self._now() if now is None else now.astimezone(timezone.utc)
        ts = self._utc_iso(dt_now)

        with transaction(self._conn, immediate=True):
            job = self._get_job_row_locked(auth.tenant_id, job_id)
            self._authorize_job_access_locked(
                auth=auth, job=job, action=f"publish_disclosure:{audience}"
            )
            self._assert_device_not_recovery_fenced_locked(auth)
            prev = self._conn.execute(
                """
                SELECT * FROM integrated_previews
                WHERE tenant_id = ? AND job_id = ? AND preview_id = ?;
                """,
                (auth.tenant_id, job_id, preview_id),
            ).fetchone()
            if prev is None or str(prev["audience"]) != audience:
                raise IntegratedLedgerError(404, "PREVIEW_NOT_FOUND", "Preview not found")
            if str(prev["authenticated_device_id"]) != auth.authenticated_device_id:
                raise IntegratedLedgerError(
                    403,
                    "DEVICE_IDENTITY_MISMATCH",
                    "Preview is bound to a different enrolled device",
                )
            if str(prev["actor_user_id"]) != auth.user_id:
                raise IntegratedLedgerError(
                    403, "ACTOR_MISMATCH", "Preview is bound to a different user"
                )
            if prev["consumed_at"] is not None or str(prev["expires_at"]) <= ts:
                raise IntegratedLedgerError(
                    409, "PREVIEW_EXPIRED_OR_CONSUMED", "Preview has expired or been invalidated"
                )
            if str(prev["preview_digest"]) != preview_digest:
                raise IntegratedLedgerError(
                    409, "PREVIEW_DIGEST_MISMATCH", "Preview digest mismatch"
                )

            snap = self._build_snapshot_locked(tenant_id=auth.tenant_id, job_id=job_id)
            if snap["lease_state"] != "none" or int(prev["lease_epoch"]) != int(
                snap["lease_epoch"]
            ):
                raise IntegratedLedgerError(
                    409,
                    "STALE_LEASE_EPOCH",
                    "Correction lease state or epoch changed after preview",
                )
            if snap["unresolved_correction_fence"] or int(prev["correction_fence_version"]) != int(
                snap["correction_fence_version"]
            ):
                raise IntegratedLedgerError(
                    409,
                    "STALE_CORRECTION_FENCE",
                    "Correction fence changed after preview",
                )
            if int(prev["job_revision"]) != int(snap["job_revision"]):
                raise IntegratedLedgerError(409, "STALE_REVISION", "Job revision changed")
            if (
                int(prev["safety_version"]) != int(snap["safety_version"])
                or int(prev["site_hold_version"]) != int(snap["site_hold_version"])
                or int(prev["asset_hold_version"]) != int(snap["asset_hold_version"])
                or str(prev["effective_hold"]) != str(snap["effective_hold"])
            ):
                raise IntegratedLedgerError(
                    409,
                    "STALE_HOLD_WATERMARK",
                    "Safety or scope hold watermark changed after preview",
                )

            cur_grant_gen = (
                int(snap["shift_grant_generation"])
                if audience == "shift"
                else int(snap["management_grant_generation"])
            )
            if (
                int(grant_generation) != cur_grant_gen
                or int(prev["grant_generation"]) != cur_grant_gen
            ):
                raise IntegratedLedgerError(
                    409,
                    "STALE_GRANT_GENERATION",
                    f"Grant generation mismatch: current is {cur_grant_gen}",
                )

            disclosure_id = f"idisc_{uuid.uuid4().hex[:16]}"
            self._conn.execute(
                "UPDATE integrated_previews SET consumed_at = ? WHERE preview_id = ?;",
                (ts, preview_id),
            )
            self._conn.execute(
                """
                INSERT INTO integrated_disclosures (
                    disclosure_id, tenant_id, job_id, audience,
                    preview_id, preview_digest, grant_generation,
                    actor_user_id, authenticated_device_id, job_revision,
                    rendered_bytes, status, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?);
                """,
                (
                    disclosure_id,
                    auth.tenant_id,
                    job_id,
                    audience,
                    preview_id,
                    preview_digest,
                    cur_grant_gen,
                    auth.user_id,
                    auth.authenticated_device_id,
                    int(snap["job_revision"]),
                    str(prev["rendered_bytes"]),
                    ts,
                ),
            )
            self._append_event_locked(
                tenant_id=auth.tenant_id,
                job_id=job_id,
                event_type=f"disclosure_{audience}_published",
                payload={
                    "disclosure_id": disclosure_id,
                    "audience": audience,
                    "grant_generation": cur_grant_gen,
                },
                ts=ts,
            )
            return {
                "disclosure_id": disclosure_id,
                "audience": audience,
                "job_id": job_id,
                "job_revision": int(snap["job_revision"]),
                "grant_generation": cur_grant_gen,
                "preview_digest": preview_digest,
                "status": "active",
            }

    def revoke_disclosure(
        self,
        *,
        auth: IntegratedAuthContext,
        job_id: str,
        audience: str,
        now: Optional[datetime] = None,
    ) -> dict[str, Any]:
        """Revoke audience disclosure — EXEMPT from recovery fence!

        Atomically advances ONLY the targeted audience's `grantGeneration`,
        invalidates unconsumed previews for that audience, and revokes active grants.
        """
        if audience not in ("shift", "management"):
            raise IntegratedLedgerError(
                400, "INVALID_AUDIENCE", "Audience must be shift or management"
            )
        ts = self._utc_iso(now)
        with transaction(self._conn, immediate=True):
            job = self._get_job_row_locked(auth.tenant_id, job_id)
            self._authorize_job_access_locked(
                auth=auth, job=job, action=f"revoke_disclosure:{audience}"
            )
            cur = self._conn.execute(
                """
                UPDATE integrated_disclosures
                SET status = 'revoked', revoked_at = ?
                WHERE tenant_id = ? AND job_id = ? AND audience = ? AND status = 'active';
                """,
                (ts, auth.tenant_id, job_id, audience),
            )
            revoked_count = int(cur.rowcount)
            self._invalidate_previews_and_bump_grants_locked(
                tenant_id=auth.tenant_id,
                job_id=job_id,
                audiences=(audience,),
                ts=ts,
            )
            snap = self._build_snapshot_locked(tenant_id=auth.tenant_id, job_id=job_id)
            new_gen = (
                int(snap["shift_grant_generation"])
                if audience == "shift"
                else int(snap["management_grant_generation"])
            )
            self._append_event_locked(
                tenant_id=auth.tenant_id,
                job_id=job_id,
                event_type="disclosure_revoked",
                payload={
                    "audience": audience,
                    "grant_generation": new_gen,
                    "revoked_count": revoked_count,
                },
                ts=ts,
            )
            return {
                "job_id": job_id,
                "audience": audience,
                "grant_generation": new_gen,
                "revoked_count": revoked_count,
            }

    # ------------------------------------------------------------------
    # Unsaved Passdown Drafts, Active Citations & Latched Stop Playback
    # ------------------------------------------------------------------

    def begin_manual_lookup(
        self,
        *,
        tenant_id: str,
        job_id: str,
        query: str,
        now: Optional[datetime] = None,
    ) -> dict[str, Any]:
        """Start an async manual lookup (bumps generation; NEVER writes an observation)."""
        ts = self._utc_iso(now)
        clean_query = str(query or "").strip()
        with transaction(self._conn, immediate=True):
            self._get_job_row_locked(tenant_id, job_id)
            private_notes = self._get_private_note_texts_locked(tenant_id, job_id)
            if clean_query and contains_private_note_leak(clean_query, private_notes):
                raise IntegratedLedgerError(
                    400,
                    "PRIVATE_NOTE_DISCLOSURE_BLOCKED",
                    "Technician-private note text cannot be persisted as a manual lookup query",
                )
            existing = self._conn.execute(
                """
                SELECT draft_id, draft_revision, draft_digest, equipment_model, summary_text,
                       citations_json, citation_status, unsupported_notice, lookup_generation,
                       status, prior_approval_invalidated, approval_version, saved_obs_id, saved_at
                FROM integrated_passdown_drafts
                WHERE tenant_id = ? AND job_id = ?;
                """,
                (tenant_id, job_id),
            ).fetchone()
            if existing is None:
                draft_id = f"idraft_{uuid.uuid4().hex[:12]}"
                next_gen = 1
                digest = compute_passdown_draft_digest(
                    draft_id=draft_id,
                    draft_revision=0,
                    equipment_model="",
                    summary_text="",
                    citations=[],
                )
                self._conn.execute(
                    """
                    INSERT INTO integrated_passdown_drafts (
                        tenant_id, job_id, draft_id, draft_revision, draft_digest,
                        equipment_model, summary_text, citations_json, citation_status,
                        unsupported_notice, lookup_status, lookup_query, lookup_generation,
                        status, prior_approval_invalidated, approval_version,
                        saved_obs_id, saved_at, updated_at
                    ) VALUES (?, ?, ?, 0, ?, '', '', '[]', 'searching', NULL, 'searching',
                              ?, ?, 'unsaved', 0, 1, NULL, NULL, ?);
                    """,
                    (tenant_id, job_id, draft_id, digest, clean_query, next_gen, ts),
                )
            else:
                next_gen = int(existing["lookup_generation"]) + 1
                self._conn.execute(
                    """
                    UPDATE integrated_passdown_drafts
                    SET lookup_status = 'searching',
                        lookup_query = ?,
                        lookup_generation = ?,
                        updated_at = ?
                    WHERE tenant_id = ? AND job_id = ?;
                    """,
                    (clean_query, next_gen, ts, tenant_id, job_id),
                )
            self._append_event_locked(
                tenant_id=tenant_id,
                job_id=job_id,
                event_type="manual_lookup_started",
                payload={"lookup_generation": next_gen, "query": clean_query},
                ts=ts,
            )
            snap = self._build_snapshot_locked(tenant_id=tenant_id, job_id=job_id)
            return {"lookup_generation": next_gen, "snapshot": snap}

    def cancel_manual_lookup(
        self,
        *,
        tenant_id: str,
        job_id: str,
        reason: str = "canceled",
        now: Optional[datetime] = None,
    ) -> dict[str, Any]:
        """Cancel any in-flight manual lookup by bumping lookup_generation (zero saves)."""
        ts = self._utc_iso(now)
        with transaction(self._conn, immediate=True):
            self._get_job_row_locked(tenant_id, job_id)
            existing = self._conn.execute(
                """
                SELECT lookup_generation FROM integrated_passdown_drafts
                WHERE tenant_id = ? AND job_id = ?;
                """,
                (tenant_id, job_id),
            ).fetchone()
            if existing is None:
                draft_id = f"idraft_{uuid.uuid4().hex[:12]}"
                next_gen = 1
                self._conn.execute(
                    """
                    INSERT INTO integrated_passdown_drafts (
                        tenant_id, job_id, draft_id, draft_revision, draft_digest,
                        equipment_model, summary_text, citations_json, citation_status,
                        unsupported_notice, lookup_status, lookup_query, lookup_generation,
                        status, prior_approval_invalidated, approval_version, updated_at
                    ) VALUES (?, ?, ?, 0, '', '', '', '[]', 'idle', NULL,
                              'canceled', NULL, ?, 'unsaved', 0, 1, ?);
                    """,
                    (tenant_id, job_id, draft_id, next_gen, ts),
                )
            else:
                next_gen = int(existing["lookup_generation"]) + 1
                self._conn.execute(
                    """
                    UPDATE integrated_passdown_drafts
                    SET lookup_status = 'canceled',
                        lookup_generation = ?,
                        updated_at = ?
                    WHERE tenant_id = ? AND job_id = ?;
                    """,
                    (next_gen, ts, tenant_id, job_id),
                )
            self._append_event_locked(
                tenant_id=tenant_id,
                job_id=job_id,
                event_type="manual_lookup_canceled",
                payload={"lookup_generation": next_gen, "reason": reason},
                ts=ts,
            )
            snap = self._build_snapshot_locked(tenant_id=tenant_id, job_id=job_id)
            return {"lookup_generation": next_gen, "snapshot": snap}

    def _upsert_passdown_draft_locked(
        self,
        *,
        tenant_id: str,
        job_id: str,
        equipment_model: str,
        summary_text: str,
        citations: Sequence[dict[str, Any]],
        citation_status: str,
        unsupported_notice: Optional[str] = None,
        lookup_query: Optional[str] = None,
        expected_lookup_generation: Optional[int] = None,
        invalidate_prior_approval: bool = False,
        ts: str,
    ) -> dict[str, Any]:
        cits_list = [dict(c) for c in citations]
        eff_lookup_status = "unsupported" if citation_status == "unsupported_model" else "ready"
        existing = self._conn.execute(
            """
            SELECT draft_id, draft_revision, equipment_model, lookup_generation,
                   lookup_status, approval_version, status
            FROM integrated_passdown_drafts
            WHERE tenant_id = ? AND job_id = ?;
            """,
            (tenant_id, job_id),
        ).fetchone()

        if expected_lookup_generation is not None:
            if (
                existing is None
                or int(existing["lookup_generation"]) != int(expected_lookup_generation)
                or str(existing["lookup_status"] or "") == "canceled"
            ):
                snap = self._build_snapshot_locked(tenant_id=tenant_id, job_id=job_id)
                return {"stale": True, "snapshot": snap}

        model_changed = False
        if existing is None:
            draft_id = f"idraft_{uuid.uuid4().hex[:12]}"
            next_rev = 1
            next_gen = int(expected_lookup_generation or 1)
            next_approval_ver = 1
            prior_inv = 1 if invalidate_prior_approval else 0
        else:
            draft_id = str(existing["draft_id"])
            next_rev = int(existing["draft_revision"]) + 1
            next_gen = (
                int(expected_lookup_generation)
                if expected_lookup_generation is not None
                else int(existing["lookup_generation"]) + 1
            )
            model_changed = (
                bool(str(existing["equipment_model"] or "").strip())
                and str(existing["equipment_model"]).strip().lower()
                != str(equipment_model).strip().lower()
            )
            inv = bool(invalidate_prior_approval or model_changed or next_rev > 1)
            prior_inv = 1 if inv else 0
            next_approval_ver = int(existing["approval_version"]) + (1 if inv else 0)

        if model_changed or invalidate_prior_approval:
            self._retire_obsolete_equipment_observations_locked(
                tenant_id=tenant_id,
                job_id=job_id,
                reason="model_corrected",
                ts=ts,
            )
        if (
            model_changed
            or invalidate_prior_approval
            or str(citation_status) == "unsupported_model"
        ):
            self._conn.execute(
                "DELETE FROM integrated_job_citations WHERE tenant_id = ? AND job_id = ?;",
                (tenant_id, job_id),
            )

        digest = compute_passdown_draft_digest(
            draft_id=draft_id,
            draft_revision=next_rev,
            equipment_model=equipment_model,
            summary_text=summary_text,
            citations=cits_list,
        )

        self._conn.execute(
            """
            INSERT INTO integrated_passdown_drafts (
                tenant_id, job_id, draft_id, draft_revision, draft_digest,
                equipment_model, summary_text, citations_json, citation_status,
                unsupported_notice, lookup_status, lookup_query, lookup_generation,
                status, prior_approval_invalidated, approval_version,
                saved_obs_id, saved_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unsaved', ?, ?, NULL, NULL, ?)
            ON CONFLICT(tenant_id, job_id) DO UPDATE SET
                draft_revision = excluded.draft_revision,
                draft_digest = excluded.draft_digest,
                equipment_model = excluded.equipment_model,
                summary_text = excluded.summary_text,
                citations_json = excluded.citations_json,
                citation_status = excluded.citation_status,
                unsupported_notice = excluded.unsupported_notice,
                lookup_status = excluded.lookup_status,
                lookup_query = COALESCE(
                    excluded.lookup_query, integrated_passdown_drafts.lookup_query
                ),
                lookup_generation = excluded.lookup_generation,
                status = 'unsaved',
                prior_approval_invalidated = excluded.prior_approval_invalidated,
                approval_version = excluded.approval_version,
                saved_obs_id = NULL,
                saved_at = NULL,
                updated_at = excluded.updated_at;
            """,
            (
                tenant_id,
                job_id,
                draft_id,
                next_rev,
                digest,
                str(equipment_model),
                str(summary_text),
                json.dumps(cits_list),
                str(citation_status),
                unsupported_notice,
                eff_lookup_status,
                lookup_query,
                next_gen,
                prior_inv,
                next_approval_ver,
                ts,
            ),
        )
        self._invalidate_previews_and_bump_grants_locked(tenant_id=tenant_id, job_id=job_id, ts=ts)
        self._append_event_locked(
            tenant_id=tenant_id,
            job_id=job_id,
            event_type="passdown_draft_staged",
            payload={
                "draft_id": draft_id,
                "draft_revision": next_rev,
                "draft_digest": digest,
                "equipment_model": str(equipment_model),
                "citation_status": str(citation_status),
                "citation_count": len(cits_list),
                "prior_approval_invalidated": bool(prior_inv),
            },
            ts=ts,
        )
        snap = self._build_snapshot_locked(tenant_id=tenant_id, job_id=job_id)
        return {
            "stale": False,
            "draft_id": draft_id,
            "draft_revision": next_rev,
            "draft_digest": digest,
            "lookup_generation": next_gen,
            "snapshot": snap,
        }

    def upsert_passdown_draft(
        self,
        *,
        tenant_id: str,
        job_id: str,
        equipment_model: str,
        summary_text: str,
        citations: Sequence[dict[str, Any]],
        citation_status: str,
        unsupported_notice: Optional[str] = None,
        lookup_query: Optional[str] = None,
        expected_lookup_generation: Optional[int] = None,
        invalidate_prior_approval: bool = False,
        now: Optional[datetime] = None,
    ) -> dict[str, Any]:
        """Stage or update an UNSAVED passdown draft + active citations (never auto-saves).

        Replaces active citations completely (clearing stale citations on model correction)
        and bumps `draft_revision` + `draft_digest` so any prior approval becomes stale.
        """
        ts = self._utc_iso(now)
        with transaction(self._conn, immediate=True):
            self._get_job_row_locked(tenant_id, job_id)
            private_notes = self._get_private_note_texts_locked(tenant_id, job_id)
            if (
                contains_private_note_leak(str(equipment_model or ""), private_notes)
                or contains_private_note_leak(str(summary_text or ""), private_notes)
                or (lookup_query and contains_private_note_leak(str(lookup_query), private_notes))
            ):
                raise IntegratedLedgerError(
                    400,
                    "PRIVATE_NOTE_DISCLOSURE_BLOCKED",
                    "Technician-private note text cannot be persisted in a passdown draft",
                )
            return self._upsert_passdown_draft_locked(
                tenant_id=tenant_id,
                job_id=job_id,
                equipment_model=equipment_model,
                summary_text=summary_text,
                citations=citations,
                citation_status=citation_status,
                unsupported_notice=unsupported_notice,
                lookup_query=lookup_query,
                expected_lookup_generation=expected_lookup_generation,
                invalidate_prior_approval=invalidate_prior_approval,
                ts=ts,
            )

    def correct_passdown_model(
        self,
        *,
        auth: IntegratedAuthContext,
        job_id: str,
        model: str,
        context_note: str = "",
        operation_id: Optional[str] = None,
        resolver: Callable[[str, str, int, int], dict[str, Any]],
        now: Optional[datetime] = None,
    ) -> dict[str, Any]:
        """Authorized, atomic, idempotent model correction for passdown drafts."""
        ts = self._utc_iso(now)
        req_digest = hashlib.sha256(
            json.dumps(
                {
                    "kind": "correct_passdown_model",
                    "model": str(model),
                    "context_note": str(context_note),
                },
                sort_keys=True,
            ).encode("utf-8")
        ).hexdigest()
        with transaction(self._conn, immediate=True):
            job = self._get_job_row_locked(auth.tenant_id, job_id)
            self._authorize_job_access_locked(auth=auth, job=job, action="correct_passdown_model")
            snap_pre = self._build_snapshot_locked(tenant_id=auth.tenant_id, job_id=job_id)
            if snap_pre["effective_hold"] != "NONE":
                raise IntegratedLedgerError(
                    409,
                    "SAFETY_HOLD_ACTIVE",
                    "Cannot change equipment model while a safety hold is active",
                )
            if snap_pre["lease_state"] != "none":
                raise IntegratedLedgerError(
                    409,
                    "LEASE_ACTIVE_OR_RESERVED",
                    "Cannot change equipment model while a correction lease is active",
                )
            private_notes = self._get_private_note_texts_locked(auth.tenant_id, job_id)
            if contains_private_note_leak(str(model), private_notes) or contains_private_note_leak(
                str(context_note), private_notes
            ):
                raise IntegratedLedgerError(
                    400,
                    "PRIVATE_NOTE_DISCLOSURE_BLOCKED",
                    "Technician-private note text cannot be copied into public job fields",
                )
            if operation_id:
                dedup = self._conn.execute(
                    """
                    SELECT request_digest, response_json
                    FROM integrated_operations_dedup
                    WHERE tenant_id = ? AND job_id = ? AND operation_id = ?;
                    """,
                    (auth.tenant_id, job_id, operation_id),
                ).fetchone()
                if dedup is not None:
                    if str(dedup["request_digest"]) != req_digest:
                        raise IntegratedLedgerError(
                            409,
                            "IDEMPOTENCY_CONFLICT",
                            "operation_id was previously used with a different payload",
                        )
                    cached = dict(json.loads(str(dedup["response_json"])))
                    cached["deduplicated"] = True
                    return cached

            existing_draft_row = self._conn.execute(
                """
                SELECT equipment_model
                FROM integrated_passdown_drafts
                WHERE tenant_id = ? AND job_id = ?;
                """,
                (auth.tenant_id, job_id),
            ).fetchone()
            prior_model_raw = job["confirmed_model"] or (
                str(existing_draft_row["equipment_model"] or "").strip()
                if existing_draft_row is not None
                else None
            )
            prior_confirmed_key = _canonical_equipment_key(prior_model_raw)
            incoming_req_key = _canonical_equipment_key(str(model))
            bump_epoch = bool(
                incoming_req_key and prior_confirmed_key and incoming_req_key != prior_confirmed_key
            )
            next_asset_epoch = int(job["asset_epoch"]) + (1 if bump_epoch else 0)
            resolved = resolver(
                str(model),
                str(job["asset_id"]),
                next_asset_epoch,
                int(job["fact_epoch"]),
            )
            resolved_model = str(resolved["equipment_model"])
            is_verified_model = str(resolved.get("citation_status") or "") == "verified"
            if is_verified_model:
                resolved_vendor: Optional[str] = resolved.get("confirmed_vendor")
                if resolved_vendor is None:
                    cits_res = resolved.get("citations") or ()
                    if cits_res and isinstance(cits_res[0], dict):
                        offline_pg = cits_res[0].get("offlinePage")
                        if isinstance(offline_pg, dict):
                            resolved_vendor = (
                                str(offline_pg.get("manufacturer") or "").strip() or None
                            )
                # H4 & R3-H4: NEVER invent a fault code on model-only correction or overwrite
                # with a parameter ID, AND clear a previously confirmed fault when explicitly
                # negated (e.g. "GS10 not CE10").
                negated_codes = {
                    str(c).strip().upper()
                    for c in (resolved.get("negated_codes") or ())
                    if str(c).strip()
                }
                existing_code_u = str(job["confirmed_code"] or "").strip().upper()
                explicit_code = resolved.get("confirmed_code")
                if explicit_code is not None:
                    resolved_code: Optional[str] = str(explicit_code).strip() or None
                elif (
                    bump_epoch
                    or bool(resolved.get("clear_confirmed_code"))
                    or (existing_code_u and existing_code_u in negated_codes)
                ):
                    resolved_code = None
                else:
                    resolved_code = job["confirmed_code"]
                persisted_confirmed_model: Optional[str] = resolved_model
            else:
                # B3: NEVER persist arbitrary unverified prose into confirmed_model/vendor/code.
                resolved_vendor = None
                persisted_confirmed_model = None
                resolved_code = None
            self._conn.execute(
                """
                UPDATE integrated_correction_candidates
                SET status = 'resolved'
                WHERE tenant_id = ? AND job_id = ?
                  AND status = 'open'
                  AND details_json LIKE '%"photo_equipment_conflict"%';
                """,
                (auth.tenant_id, job_id),
            )
            self._conn.execute(
                "DELETE FROM integrated_job_citations WHERE tenant_id = ? AND job_id = ?;",
                (auth.tenant_id, job_id),
            )
            self._conn.execute(
                """
                UPDATE integrated_jobs
                SET confirmed_vendor = ?,
                    confirmed_model = ?,
                    confirmed_code = ?,
                    asset_epoch = ?,
                    job_revision = job_revision + 1,
                    seq = seq + 1,
                    updated_at = ?
                WHERE tenant_id = ? AND job_id = ?;
                """,
                (
                    resolved_vendor,
                    persisted_confirmed_model,
                    resolved_code,
                    next_asset_epoch,
                    ts,
                    auth.tenant_id,
                    job_id,
                ),
            )
            res = self._upsert_passdown_draft_locked(
                tenant_id=auth.tenant_id,
                job_id=job_id,
                equipment_model=resolved_model,
                summary_text=str(resolved["summary_text"]),
                citations=resolved.get("citations") or (),
                citation_status=str(resolved["citation_status"]),
                unsupported_notice=resolved.get("unsupported_notice"),
                invalidate_prior_approval=True,
                ts=ts,
            )
            if operation_id:
                self._conn.execute(
                    """
                    INSERT INTO integrated_operations_dedup (
                        tenant_id, job_id, operation_id, request_digest,
                        status_code, response_json, created_at
                    ) VALUES (?, ?, ?, ?, 200, ?, ?);
                    """,
                    (auth.tenant_id, job_id, operation_id, req_digest, json.dumps(res), ts),
                )
            return res

    def confirm_passdown_draft(
        self,
        *,
        auth: IntegratedAuthContext,
        job_id: str,
        draft_id: str,
        draft_revision: int,
        draft_digest: str,
        operation_id: Optional[str] = None,
        now: Optional[datetime] = None,
    ) -> dict[str, Any]:
        """Save the exact on-screen passdown draft EXACLY ONCE after explicit confirmation.

        Enforces job authorization before any read/write. Rejects stale revisions/digests
        (409 STALE_DRAFT_APPROVAL) with zero writes. Idempotent on repeat confirmation.
        """
        del operation_id  # Exact (draft_id, draft_revision, draft_digest) enforces single-save.
        ts = self._utc_iso(now)
        with transaction(self._conn, immediate=True):
            job = self._get_job_row_locked(auth.tenant_id, job_id)
            self._authorize_job_access_locked(auth=auth, job=job, action="confirm_passdown_draft")
            snap_pre = self._build_snapshot_locked(tenant_id=auth.tenant_id, job_id=job_id)
            if snap_pre["effective_hold"] != "NONE":
                raise IntegratedLedgerError(
                    409,
                    "SAFETY_HOLD_ACTIVE",
                    "Cannot save passdown draft while a safety hold is active",
                )
            if snap_pre["unresolved_correction_fence"]:
                raise IntegratedLedgerError(
                    409,
                    "CORRECTION_FENCE_ACTIVE",
                    "Cannot save passdown draft while an unresolved correction fence is active",
                )

            draft_row = self._conn.execute(
                """
                SELECT draft_id, draft_revision, draft_digest, equipment_model,
                       summary_text, status, prior_approval_invalidated, saved_obs_id
                FROM integrated_passdown_drafts
                WHERE tenant_id = ? AND job_id = ?;
                """,
                (auth.tenant_id, job_id),
            ).fetchone()
            if draft_row is None:
                raise IntegratedLedgerError(
                    404,
                    "DRAFT_NOT_FOUND",
                    "No unsaved passdown draft is staged for this job",
                )
            if not str(draft_row["summary_text"] or "").strip():
                if bool(draft_row["prior_approval_invalidated"]):
                    raise IntegratedLedgerError(
                        409,
                        "STALE_DRAFT_APPROVAL",
                        "Draft was invalidated by an equipment conflict or correction; "
                        "reconfirm equipment and stage a fresh draft before saving.",
                    )
                raise IntegratedLedgerError(
                    404,
                    "DRAFT_NOT_FOUND",
                    "No unsaved passdown draft is staged for this job",
                )

            cur_id = str(draft_row["draft_id"])
            cur_rev = int(draft_row["draft_revision"])
            cur_digest = str(draft_row["draft_digest"])
            exact_match = (
                str(draft_id) == cur_id
                and int(draft_revision) == cur_rev
                and str(draft_digest) == cur_digest
            )
            if not exact_match:
                raise IntegratedLedgerError(
                    409,
                    "STALE_DRAFT_APPROVAL",
                    "Draft changed or prior approval invalidated; confirm latest draft on screen.",
                )

            if str(draft_row["status"]) == "saved" and draft_row["saved_obs_id"]:
                return {
                    "saved": True,
                    "already_saved": True,
                    "obs_id": str(draft_row["saved_obs_id"]),
                    "draft_id": cur_id,
                    "draft_revision": cur_rev,
                    "draft_digest": cur_digest,
                    "snapshot": snap_pre,
                }

            obs_id = f"ipass_{uuid.uuid4().hex[:12]}"
            next_job_rev = int(job["job_revision"]) + 1
            saved_text = str(draft_row["summary_text"]).replace(
                "Shift Passdown Draft (UNSAVED)", "Confirmed Shift Passdown"
            )
            private_notes = self._get_private_note_texts_locked(auth.tenant_id, job_id)
            if contains_private_note_leak(saved_text, private_notes):
                raise IntegratedLedgerError(
                    409,
                    "PRIVATE_NOTE_DISCLOSURE_BLOCKED",
                    "Passdown draft contains technician-private note text and cannot be saved",
                )
            self._conn.execute(
                """
                INSERT INTO integrated_observations (
                    obs_id, tenant_id, job_id, kind, scope, status,
                    submitted_asset_id, submitted_asset_epoch,
                    submitted_fact_epoch, effective_fact_epoch,
                    rev, text, value, unit, actor_user_id, actor_device_id,
                    is_private, created_at
                ) VALUES (?, ?, ?, 'passdown', 'component', 'active',
                          ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 0, ?);
                """,
                (
                    obs_id,
                    auth.tenant_id,
                    job_id,
                    str(job["asset_id"]),
                    int(job["asset_epoch"]),
                    int(job["fact_epoch"]),
                    int(job["fact_epoch"]),
                    next_job_rev,
                    saved_text,
                    str(draft_row["equipment_model"] or ""),
                    auth.user_id,
                    auth.authenticated_device_id,
                    ts,
                ),
            )
            self._conn.execute(
                """
                UPDATE integrated_passdown_drafts
                SET status = 'saved',
                    saved_obs_id = ?,
                    saved_at = ?,
                    prior_approval_invalidated = 0,
                    updated_at = ?
                WHERE tenant_id = ? AND job_id = ?;
                """,
                (obs_id, ts, ts, auth.tenant_id, job_id),
            )
            self._conn.execute(
                """
                UPDATE integrated_jobs
                SET job_revision = ?, updated_at = ?
                WHERE tenant_id = ? AND job_id = ?;
                """,
                (next_job_rev, ts, auth.tenant_id, job_id),
            )
            self._invalidate_previews_and_bump_grants_locked(
                tenant_id=auth.tenant_id, job_id=job_id, ts=ts
            )
            self._append_event_locked(
                tenant_id=auth.tenant_id,
                job_id=job_id,
                event_type="passdown_draft_saved",
                payload={
                    "obs_id": obs_id,
                    "draft_id": cur_id,
                    "draft_revision": cur_rev,
                    "draft_digest": cur_digest,
                    "job_revision": next_job_rev,
                },
                ts=ts,
            )
            snap_after = self._build_snapshot_locked(tenant_id=auth.tenant_id, job_id=job_id)
            return {
                "saved": True,
                "already_saved": False,
                "obs_id": obs_id,
                "draft_id": cur_id,
                "draft_revision": cur_rev,
                "draft_digest": cur_digest,
                "snapshot": snap_after,
            }

    def set_playback_stopped(
        self,
        *,
        auth: IntegratedAuthContext,
        job_id: str,
        stopped: bool = True,
        reason: str = "user_stop",
        now: Optional[datetime] = None,
    ) -> dict[str, Any]:
        """Persist latched user playback stop so audio never resumes on reconnect."""
        ts = self._utc_iso(now)
        flag = 1 if stopped else 0
        with transaction(self._conn, immediate=True):
            job = self._get_job_row_locked(auth.tenant_id, job_id)
            self._authorize_job_access_locked(auth=auth, job=job, action="stop_playback")
            self._conn.execute(
                """
                INSERT INTO integrated_playback_stops (
                    tenant_id, job_id, stopped, reason,
                    stopped_by_user_id, stopped_by_device_id, stopped_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(tenant_id, job_id) DO UPDATE SET
                    stopped = excluded.stopped,
                    reason = excluded.reason,
                    stopped_by_user_id = excluded.stopped_by_user_id,
                    stopped_by_device_id = excluded.stopped_by_device_id,
                    stopped_at = excluded.stopped_at;
                """,
                (
                    auth.tenant_id,
                    job_id,
                    flag,
                    str(reason or "user_stop"),
                    auth.user_id,
                    auth.authenticated_device_id,
                    ts,
                ),
            )
            self._append_event_locked(
                tenant_id=auth.tenant_id,
                job_id=job_id,
                event_type="playback_stopped" if stopped else "playback_resumed",
                payload={"stopped": bool(stopped), "reason": str(reason or "user_stop")},
                ts=ts,
            )
            return self._build_snapshot_locked(tenant_id=auth.tenant_id, job_id=job_id)
