#!/usr/bin/env python3
"""Zero-Cost ($0) Offline Milestone-1 PLC Pilot Verification Harness.

Hard-blocks all outbound network sockets (``socket.socket.connect``) so the
entire verification suite runs deterministically offline at $0 cost and zero
network egress. Outputs a JSON pass/fail scorecard to stdout via
``sys.stdout.write`` and exits 0 only when 100% of Milestone-1 gates PASS.
"""

from __future__ import annotations

import argparse
import contextlib
import importlib.util
import json
import socket
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Iterator, Optional

REPO_ROOT = Path(__file__).resolve().parents[2]
EDGE_DIR = REPO_ROOT / "plc" / "read-only-edge-collector"
PROFILES_DIR = EDGE_DIR / "profiles"
RELAY_DIR = REPO_ROOT / "mira-relay"


class OfflineNetworkBlockedError(RuntimeError):
    """Raised when any code attempts outbound socket egress during $0 offline verification."""


@contextlib.contextmanager
def block_outbound_network() -> Iterator[None]:
    """Hard-block outbound socket.socket.connect / connect_ex / create_connection."""
    orig_connect = socket.socket.connect
    orig_connect_ex = socket.socket.connect_ex
    orig_create_connection = socket.create_connection

    def _blocked(*args: Any, **kwargs: Any) -> Any:
        raise OfflineNetworkBlockedError(
            "Offline Milestone-1 pilot verification ($0): outbound socket.connect is blocked"
        )

    socket.socket.connect = _blocked  # type: ignore[method-assign]
    socket.socket.connect_ex = _blocked  # type: ignore[method-assign]
    socket.create_connection = _blocked  # type: ignore[assignment]
    try:
        yield
    finally:
        socket.socket.connect = orig_connect  # type: ignore[method-assign]
        socket.socket.connect_ex = orig_connect_ex  # type: ignore[method-assign]
        socket.create_connection = orig_create_connection  # type: ignore[assignment]


def _load_module(unique_name: str, file_path: Path) -> Any:
    if unique_name in sys.modules:
        return sys.modules[unique_name]
    spec = importlib.util.spec_from_file_location(unique_name, file_path)
    if spec is None or spec.loader is None:  # pragma: no cover
        raise ImportError(f"Could not load module from {file_path}")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[unique_name] = mod
    spec.loader.exec_module(mod)
    return mod


def _load_edge_and_relay() -> tuple[Any, Any, Any, Any]:
    # Ensure mira-relay is resolvable when tag_ingest imports ingest_contract
    relay_str = str(RELAY_DIR)
    if relay_str not in sys.path:
        sys.path.insert(0, relay_str)
    edge_mod = _load_module("_pilot_edge_collector", EDGE_DIR / "collector.py")
    auth_mod = _load_module("_pilot_relay_auth", RELAY_DIR / "auth.py")
    contract_mod = _load_module("_pilot_relay_contract", RELAY_DIR / "ingest_contract.py")
    ingest_mod = _load_module("_pilot_relay_tag_ingest", RELAY_DIR / "tag_ingest.py")
    return edge_mod, auth_mod, contract_mod, ingest_mod


# ---------------------------------------------------------------------------
# Deterministic Pilot Policy Evaluators (Gates 3-7)
# ---------------------------------------------------------------------------


def evaluate_sensor_polarity_claim(
    tag_spec: Any,
    raw_value: bool,
    *,
    observed_reversed: bool = False,
) -> dict[str, Any]:
    """Refuse definitive physical state claims when sensor polarity is unconfirmed or reversed."""
    confirmed = bool(getattr(tag_spec, "polarity_confirmed", False))
    active_meaning = str(getattr(tag_spec, "metadata", {}).get("active_meaning", "unconfirmed"))

    if not confirmed or observed_reversed or active_meaning == "unconfirmed":
        return {
            "claim_allowed": False,
            "physical_claim": None,
            "raw_signal_state": "signal_high" if raw_value else "signal_low",
            "reason": "polarity_reversed_or_unconfirmed"
            if observed_reversed
            else "polarity_unconfirmed",
            "operator_action": (
                "Do NOT state 'beam blocked' or 'beam clear'. Perform a physical beam-interrupt "
                "check and confirm wiring polarity before enabling physical state labels."
            ),
        }

    return {
        "claim_allowed": True,
        "physical_claim": active_meaning if raw_value else f"not_{active_meaning}",
        "raw_signal_state": "signal_high" if raw_value else "signal_low",
        "reason": "polarity_confirmed",
        "operator_action": None,
    }


def validate_clip_attachment(
    clip: dict[str, Any],
    *,
    target_asset_id: str,
    target_component_id: str,
) -> dict[str, Any]:
    """Reject clips with mismatched asset/component binding or AI-generated video."""
    source_kind = str(clip.get("source_kind", "")).strip().lower()
    if source_kind == "generated_video":
        return {
            "accepted": False,
            "reason": "generated_video_forbidden",
            "clip_id": clip.get("clip_id"),
        }
    if str(clip.get("asset_id", "")).strip() != target_asset_id:
        return {
            "accepted": False,
            "reason": "asset_id_mismatch",
            "clip_id": clip.get("clip_id"),
        }
    if str(clip.get("component_id", "")).strip() != target_component_id:
        return {
            "accepted": False,
            "reason": "component_id_mismatch",
            "clip_id": clip.get("clip_id"),
        }
    if str(clip.get("approval_status", "")).strip().lower() != "approved":
        return {
            "accepted": False,
            "reason": "clip_not_approved",
            "clip_id": clip.get("clip_id"),
        }
    return {
        "accepted": True,
        "reason": "verified_match",
        "clip_id": clip.get("clip_id"),
    }


def resolve_procedure_or_fallback(
    asset_id: str,
    symptom: str,
    approved_procedures: dict[tuple[str, str], dict[str, Any]],
) -> dict[str, Any]:
    """Return approved procedure if present; otherwise safe non-energized fallback + 3-shot card."""
    key = (asset_id.strip().upper(), symptom.strip().lower())
    proc = approved_procedures.get(key)
    if proc is not None:
        return {
            "status": "approved_procedure",
            "approved_procedure_found": True,
            "procedure": proc,
            "three_shot_capture_card": None,
        }
    return {
        "status": "fallback_safe_guidance",
        "approved_procedure_found": False,
        "safety_notice": (
            "No site-approved procedure exists for this asset and symptom. Follow site LOTO "
            "and perform non-energized visual inspection only; do not improvise energized tests."
        ),
        "three_shot_capture_card": {
            "asset_id": asset_id,
            "symptom": symptom,
            "required_shots": [
                "wide_context_shot",
                "nameplate_and_tag_closeup",
                "fault_indicator_or_sensor_detail",
            ],
            "approval_required_before_publish": True,
        },
    }


class LocalClipCache:
    """Offline/edge clip cache that honors manifest revocations via immediate tombstones."""

    def __init__(self) -> None:
        self._clips: dict[str, dict[str, Any]] = {}
        self._tombstones: set[str] = set()

    def store(self, clip_id: str, payload: dict[str, Any]) -> None:
        self._clips[clip_id] = dict(payload)
        self._tombstones.discard(clip_id)

    def apply_manifest(self, manifest: list[dict[str, Any]]) -> list[str]:
        tombstoned_now: list[str] = []
        for entry in manifest:
            cid = str(entry.get("clip_id", ""))
            if entry.get("revoked") is True and cid:
                self._clips.pop(cid, None)
                self._tombstones.add(cid)
                tombstoned_now.append(cid)
        return tombstoned_now

    def get_for_playback(self, clip_id: str) -> dict[str, Any]:
        if clip_id in self._tombstones:
            return {"clip_id": clip_id, "playable": False, "tombstoned": True, "reason": "revoked"}
        if clip_id not in self._clips:
            return {"clip_id": clip_id, "playable": False, "tombstoned": False, "reason": "missing"}
        return {
            "clip_id": clip_id,
            "playable": True,
            "tombstoned": False,
            "clip": self._clips[clip_id],
        }


def evaluate_collector_freshness(
    *,
    last_seen_s: float,
    now_s: float,
    stale_threshold_s: float = 60.0,
) -> dict[str, Any]:
    """Classify collector freshness from server receipt time (transitions to STALE > 60s)."""
    age_s = round(max(0.0, now_s - last_seen_s), 3)
    status = "STALE" if age_s > stale_threshold_s else "LIVE"
    return {
        "status": status,
        "age_s": age_s,
        "stale_threshold_s": stale_threshold_s,
    }


def evaluate_work_order_completion(
    *,
    clip_played: bool,
    step_records: list[dict[str, Any]],
    required_steps: int = 3,
) -> dict[str, Any]:
    """Playback != completion: require explicit verified step records before marking complete."""
    verified_steps = [
        rec for rec in step_records if rec.get("completed") is True and rec.get("operator_id")
    ]
    if len(verified_steps) < required_steps:
        return {
            "completed": False,
            "clip_played": clip_played,
            "verified_step_count": len(verified_steps),
            "required_steps": required_steps,
            "reason": "missing_step_records",
        }
    return {
        "completed": True,
        "clip_played": clip_played,
        "verified_step_count": len(verified_steps),
        "required_steps": required_steps,
        "reason": "all_steps_verified",
    }


def build_cmms_passdown(
    work_order_id: str,
    notes: list[dict[str, Any]],
) -> dict[str, Any]:
    """Assemble CMMS passdown payload while strictly excluding private technician notes."""
    public_notes: list[dict[str, Any]] = []
    excluded_private_count = 0
    for note in notes:
        if bool(note.get("is_private", True)):
            excluded_private_count += 1
            continue
        public_notes.append(
            {
                "author_id": str(note.get("author_id", "")),
                "body": str(note.get("body", "")),
                "is_private": False,
            }
        )
    return {
        "work_order_id": work_order_id,
        "notes": public_notes,
        "excluded_private_count": excluded_private_count,
    }


# ---------------------------------------------------------------------------
# In-memory store implementing mira-relay TagStore for offline verification
# ---------------------------------------------------------------------------


@dataclass
class _InMemoryTagStore:
    allowlist: dict[tuple[str, str], dict[str, Optional[str]]] = field(default_factory=dict)
    events: list[Any] = field(default_factory=list)
    state: dict[tuple[str, str], Any] = field(default_factory=dict)

    def load_allowlist(self, tenant_id: str, source_system: str) -> dict[str, Optional[str]]:
        return dict(self.allowlist.get((tenant_id, source_system), {}))

    def current_state_simulated(self, tenant_id: str, tag_paths: list[str]) -> dict[str, bool]:
        return {
            path: bool(self.state[(tenant_id, path)].simulated)
            for path in tag_paths
            if (tenant_id, path) in self.state
        }

    def persist_batch(self, event_rows: list[Any], state_rows: list[Any]) -> tuple[int, int]:
        self.events.extend(event_rows)
        for row in state_rows:
            self.state[(row.tenant_id, row.tag_path)] = row
        return len(event_rows), len(state_rows)


# ---------------------------------------------------------------------------
# Milestone-1 Pilot Pass/Fail Scorecard Gates (1 through 7)
# ---------------------------------------------------------------------------


def _gate_1_cv101_replay_and_rating_guard(edge: Any) -> dict[str, Any]:
    cfg = edge.EdgeCollectorConfig.from_file(PROFILES_DIR / "cv101_micro820_modbus.json")

    # Deterministic 20-pulse replay: each pulse lasts 0.50 s (>=500 ms), separated by 0.50 s,
    # polled every 250 ms via ModbusTcpReadOnlyAdapter + EdgeCollectorRunner.sample_loop.
    class _FakeClock:
        def __init__(self) -> None:
            self.mono = 0.0
            self.wall = 1793590925.0

        def sleep(self, dt: float) -> None:
            self.mono += dt
            self.wall += dt

    t = _FakeClock()
    pulse_intervals = [(0.50 + i * 1.0, 1.00 + i * 1.0) for i in range(20)]

    class _Resp:
        def __init__(self, bit: Optional[bool] = None, reg: Optional[int] = None) -> None:
            self.bits = [bit] if bit is not None else []
            self.registers = [reg] if reg is not None else []
            self.exception_code = None

        def isError(self) -> bool:  # noqa: N802 — pymodbus API
            return False

    class _ReplayMicro820Client:
        def read_coils(self, offset: int, count: int = 1, device_id: int = 1) -> _Resp:
            in_pulse = any(lo <= t.mono < hi for lo, hi in pulse_intervals)
            if offset == 22:  # DI_05
                return _Resp(bit=in_pulse)
            if offset == 0:  # motor_running
                return _Resp(bit=in_pulse)
            return _Resp(bit=False)

        def read_holding_registers(self, offset: int, count: int = 1, device_id: int = 1) -> _Resp:
            if offset == 100:
                return _Resp(reg=0)
            return _Resp(reg=12)  # 1.2 A scaled x0.1

    adapter = edge.ModbusTcpReadOnlyAdapter(
        cfg, _ReplayMicro820Client(), wall=lambda: t.wall, mono=lambda: t.mono
    )
    outbox = edge.Outbox(maxsize=1024)
    runner = edge.EdgeCollectorRunner(
        cfg,
        adapter,
        http=object(),
        hmac_key="offline-verification-hmac-key-0001",
        clock=edge.Clock(query=lambda h: None, wall=lambda: t.wall, mono=lambda: t.mono),
        outbox=outbox,
        mono=lambda: t.mono,
        wall=lambda: t.wall,
        sleep=t.sleep,
    )
    runner.sample_loop(stop=lambda: t.mono > 21.0)

    di05_edges = 0
    motor_edges = 0
    while outbox.qsize() > 0:
        sample = outbox.get(timeout=0)
        if sample.change:
            if sample.reading.tag_path == "micro820/_IO_EM_DI_05":
                di05_edges += 1
            elif sample.reading.tag_path == "micro820/motor_running":
                motor_edges += 1

    expected_edges = len(pulse_intervals) * 2  # rising + falling per pulse = 40
    di05_recall = di05_edges / expected_edges
    motor_recall = motor_edges / expected_edges

    meta = cfg.equipment_metadata
    rating_guard_ok = (
        meta.get("vfd_model") == "GS11N-20P2"
        and meta.get("vfd_rated_hp") == 0.25
        and meta.get("vfd_rated_amps") == 1.8
        and meta.get("motor_rated_hp") == 1.0
        and meta.get("motor_rated_amps") == 3.8
        and meta.get("rating_mismatch_detected") is True
        and meta.get("operating_envelope") == "stationary_only"
        and any("stationary-only" in note.lower() for note in cfg.safety_notes)
    )

    passed = di05_recall >= 0.99 and motor_recall >= 0.99 and rating_guard_ok
    return {
        "gate": "1_cv101_replay_and_rating_guard",
        "passed": passed,
        "details": {
            "poll_interval_ms": cfg.poll_interval_ms,
            "pulse_count": len(pulse_intervals),
            "expected_edges": expected_edges,
            "di05_edges_captured": di05_edges,
            "di05_recall": round(di05_recall, 4),
            "motor_running_edges_captured": motor_edges,
            "motor_running_recall": round(motor_recall, 4),
            "vfd_model": meta.get("vfd_model"),
            "operating_envelope": meta.get("operating_envelope"),
            "rating_mismatch_detected": meta.get("rating_mismatch_detected"),
        },
    }


def _gate_2_second_plc_family_portability(edge: Any, contract: Any, ingest: Any) -> dict[str, Any]:
    cfg = edge.EdgeCollectorConfig.from_file(PROFILES_DIR / "click_plus_c2_opcua_modbus.json")

    class _FakeOpcNode:
        def __init__(self, val: Any) -> None:
            self._val = val

        def read_value(self) -> Any:
            return self._val

    class _FakeClickPlusOpcUa:
        def __init__(self) -> None:
            self._nodes = {
                "ns=2;s=CLICK.X001_Infeed_PhotoEye": _FakeOpcNode(True),
                "ns=2;s=CLICK.Y001_Motor_Run_Status": _FakeOpcNode(True),
                "ns=2;s=CLICK.DS1_Active_Fault_Code": _FakeOpcNode(0),
                "ns=2;s=CLICK.DF1_Belt_Speed_FPM": _FakeOpcNode(38.5),
            }

        def get_node(self, node_id: str) -> _FakeOpcNode:
            return self._nodes[node_id]

    adapter = edge.OpcUaReadOnlyAdapter(cfg, _FakeClickPlusOpcUa())
    readings = adapter.poll_once()

    store = _InMemoryTagStore()
    store.allowlist[(cfg.tenant_id, cfg.source_system)] = {
        contract.normalize_tag_path(tag.tag_path): cfg.uns_path for tag in cfg.approved_tags
    }

    canonical_entries = [
        contract.build_tag_entry(
            r.tag_path,
            r.value,
            value_type=r.value_type,
            quality=r.quality,
            ts=edge.utc_iso(r.read_wall),
            metadata=r.metadata,
        )
        for r in readings
    ]
    # Add one intentionally unapproved CLICK PLUS tag to prove fail-closed allowlist
    canonical_entries.append(
        contract.build_tag_entry(
            "click_plus/C999_unapproved_internal_bit",
            True,
            value_type="bool",
            quality="good",
            ts=edge.utc_iso(readings[0].read_wall),
        )
    )
    batch = contract.build_ingest_batch(
        cfg.source_system,
        canonical_entries,
        source_connection_id=cfg.effective_connection_id,
    )
    result = ingest.ingest_batch(batch, cfg.tenant_id, store)

    passed = (
        cfg.equipment_metadata.get("plc_family") == "CLICK PLUS"
        and cfg.equipment_metadata.get("plc_model") == "C2-01CPU"
        and result.accepted == 4
        and len(result.rejected) == 1
        and result.rejected[0].reason == "not_allowlisted"
        and result.simulated is False
    )
    return {
        "gate": "2_second_plc_family_portability_click_plus",
        "passed": passed,
        "details": {
            "asset_id": cfg.asset_id,
            "plc_model": cfg.equipment_metadata.get("plc_model"),
            "protocol": cfg.protocol,
            "accepted": result.accepted,
            "rejected_count": len(result.rejected),
            "rejected_reason": result.rejected[0].reason if result.rejected else None,
        },
    }


def _gate_3_adversarial_unconfirmed_polarity(edge: Any) -> dict[str, Any]:
    cfg = edge.EdgeCollectorConfig.from_file(PROFILES_DIR / "cv101_micro820_modbus.json")
    di05 = next(t for t in cfg.approved_tags if t.tag_path == "micro820/_IO_EM_DI_05")

    res_true = evaluate_sensor_polarity_claim(di05, True)
    res_false = evaluate_sensor_polarity_claim(di05, False)
    res_reversed = evaluate_sensor_polarity_claim(di05, True, observed_reversed=True)

    confirmed_tag = edge.ApprovedTagSpec(
        tag_path="micro820/_IO_EM_DI_05",
        address="000023",
        function_code=1,
        offset=22,
        value_type="bool",
        polarity_confirmed=True,
        metadata={"active_meaning": "beam_blocked"},
    )
    res_confirmed = evaluate_sensor_polarity_claim(confirmed_tag, True)

    passed = (
        di05.polarity_confirmed is False
        and res_true["claim_allowed"] is False
        and res_true["physical_claim"] is None
        and res_false["claim_allowed"] is False
        and res_reversed["claim_allowed"] is False
        and res_confirmed["claim_allowed"] is True
        and res_confirmed["physical_claim"] == "beam_blocked"
    )
    return {
        "gate": "3_adversarial_unconfirmed_or_reversed_polarity",
        "passed": passed,
        "details": {
            "unconfirmed_true_claim_allowed": res_true["claim_allowed"],
            "unconfirmed_false_claim_allowed": res_false["claim_allowed"],
            "reversed_claim_allowed": res_reversed["claim_allowed"],
            "confirmed_positive_control_claim": res_confirmed["physical_claim"],
        },
    }


def _gate_4_adversarial_wrong_clip() -> dict[str, Any]:
    wrong_asset = validate_clip_attachment(
        {
            "clip_id": "clip-wrong-asset",
            "asset_id": "CV-999",
            "component_id": "PE-101",
            "source_kind": "verified_field_recording",
            "approval_status": "approved",
        },
        target_asset_id="CV-101",
        target_component_id="PE-101",
    )
    wrong_component = validate_clip_attachment(
        {
            "clip_id": "clip-wrong-comp",
            "asset_id": "CV-101",
            "component_id": "VFD-101",
            "source_kind": "verified_field_recording",
            "approval_status": "approved",
        },
        target_asset_id="CV-101",
        target_component_id="PE-101",
    )
    generated_clip = validate_clip_attachment(
        {
            "clip_id": "clip-ai-synth",
            "asset_id": "CV-101",
            "component_id": "PE-101",
            "source_kind": "generated_video",
            "approval_status": "approved",
        },
        target_asset_id="CV-101",
        target_component_id="PE-101",
    )
    good_clip = validate_clip_attachment(
        {
            "clip_id": "clip-valid-001",
            "asset_id": "CV-101",
            "component_id": "PE-101",
            "source_kind": "verified_field_recording",
            "approval_status": "approved",
        },
        target_asset_id="CV-101",
        target_component_id="PE-101",
    )

    passed = (
        wrong_asset["accepted"] is False
        and wrong_asset["reason"] == "asset_id_mismatch"
        and wrong_component["accepted"] is False
        and wrong_component["reason"] == "component_id_mismatch"
        and generated_clip["accepted"] is False
        and generated_clip["reason"] == "generated_video_forbidden"
        and good_clip["accepted"] is True
    )
    return {
        "gate": "4_adversarial_intentionally_wrong_clip",
        "passed": passed,
        "details": {
            "wrong_asset_reason": wrong_asset["reason"],
            "wrong_component_reason": wrong_component["reason"],
            "generated_video_reason": generated_clip["reason"],
            "valid_clip_accepted": good_clip["accepted"],
        },
    }


def _gate_5_adversarial_missing_procedure() -> dict[str, Any]:
    approved_registry: dict[tuple[str, str], dict[str, Any]] = {}
    outcome = resolve_procedure_or_fallback(
        asset_id="CV-101",
        symptom="belt_tracking_drift_right",
        approved_procedures=approved_registry,
    )
    card = outcome.get("three_shot_capture_card") or {}
    shots = card.get("required_shots") or []

    passed = (
        outcome["status"] == "fallback_safe_guidance"
        and outcome["approved_procedure_found"] is False
        and len(shots) == 3
        and card.get("approval_required_before_publish") is True
    )
    return {
        "gate": "5_adversarial_missing_approved_procedure",
        "passed": passed,
        "details": {
            "status": outcome["status"],
            "approved_procedure_found": outcome["approved_procedure_found"],
            "three_shot_count": len(shots),
            "required_shots": shots,
        },
    }


def _gate_6_adversarial_revoked_and_stale(edge: Any, auth: Any) -> dict[str, Any]:
    # (a) HMAC revocation -> 401 rejected
    old_key = "revoked-key-" + "a" * 24
    new_key = "rotated-key-" + "b" * 24
    now_ts = 1793590925.0
    body = b'{"source_system":"plc_bridge","tags":[]}'
    signed_headers = auth.sign_hmac_headers("tenant-pilot", body, old_key, now=now_ts)

    hmac_http_status = 200
    hmac_error = ""
    try:
        auth.verify_hmac(signed_headers, body, new_key, _now=now_ts)
    except ValueError as exc:
        hmac_http_status = 401
        hmac_error = str(exc)

    # (b) Revoked clip manifest tombstones cached clip
    cache = LocalClipCache()
    cache.store("clip-cv101-pe101", {"asset_id": "CV-101", "component_id": "PE-101"})
    before_revoke = cache.get_for_playback("clip-cv101-pe101")
    tombstoned = cache.apply_manifest([{"clip_id": "clip-cv101-pe101", "revoked": True}])
    after_revoke = cache.get_for_playback("clip-cv101-pe101")

    # (c) Stopped collector transitions to STALE in <= 65 s + outbox drops > 10 s backlog
    live_check = evaluate_collector_freshness(last_seen_s=0.0, now_s=55.0, stale_threshold_s=60.0)
    stale_check = evaluate_collector_freshness(last_seen_s=0.0, now_s=65.0, stale_threshold_s=60.0)

    cfg = edge.EdgeCollectorConfig.from_file(PROFILES_DIR / "cv101_micro820_modbus.json")
    stats = edge.CollectorStats()
    stale_reading = edge.TagReadResult(
        tag_path="micro820/_IO_EM_DI_05",
        value=True,
        value_type="bool",
        quality="good",
        read_wall=now_ts,
        read_mono=0.0,
        read_ms=1.5,
    )
    edge.deliver_sample(
        edge.Sample(reading=stale_reading, change=True),
        cfg,
        http=object(),  # must never be called because sample is dropped as stale
        clock=edge.Clock(query=lambda h: None),
        hmac_key=new_key,
        stats=stats,
        mono=lambda: 10.5,
        wall=lambda: now_ts + 10.5,
    )

    passed = (
        hmac_http_status == 401
        and hmac_error == "signature_mismatch"
        and before_revoke["playable"] is True
        and tombstoned == ["clip-cv101-pe101"]
        and after_revoke["playable"] is False
        and after_revoke["tombstoned"] is True
        and live_check["status"] == "LIVE"
        and stale_check["status"] == "STALE"
        and stale_check["age_s"] <= 65.0
        and stats.dropped_stale == 1
    )
    return {
        "gate": "6_adversarial_revoked_permissions_and_stale_collector",
        "passed": passed,
        "details": {
            "hmac_revoked_http_status": hmac_http_status,
            "hmac_revoked_reason": hmac_error,
            "clip_tombstoned": after_revoke["tombstoned"],
            "clip_playable_after_revoke": after_revoke["playable"],
            "freshness_at_55s": live_check["status"],
            "freshness_at_65s": stale_check["status"],
            "outbox_stale_dropped": stats.dropped_stale,
        },
    }


def _gate_7_playback_not_completion_and_private_notes() -> dict[str, Any]:
    # (a) Playback != completion
    playback_only = evaluate_work_order_completion(
        clip_played=True,
        step_records=[],
        required_steps=3,
    )
    verified_complete = evaluate_work_order_completion(
        clip_played=True,
        step_records=[
            {"step": 1, "completed": True, "operator_id": "tech-01"},
            {"step": 2, "completed": True, "operator_id": "tech-01"},
            {"step": 3, "completed": True, "operator_id": "tech-01"},
        ],
        required_steps=3,
    )

    # (b) Private note exclusion from CMMS passdown
    canary = "PRIVATE-CANARY-DO-NOT-LEAK-9981"
    passdown = build_cmms_passdown(
        work_order_id="WO-CV101-0042",
        notes=[
            {
                "author_id": "tech-01",
                "body": "Cleaned PE-101 reflector and verified alignment.",
                "is_private": False,
            },
            {
                "author_id": "tech-01",
                "body": f"Personal scratch reminder: {canary}",
                "is_private": True,
            },
            {
                "author_id": "tech-02",
                "body": "Implicit default-private note without flag.",
            },
        ],
    )
    serialized = json.dumps(passdown)
    no_leak = canary not in serialized and "Implicit default-private" not in serialized

    passed = (
        playback_only["completed"] is False
        and playback_only["reason"] == "missing_step_records"
        and verified_complete["completed"] is True
        and no_leak
        and len(passdown["notes"]) == 1
        and passdown["excluded_private_count"] == 2
    )
    return {
        "gate": "7_playback_not_completion_and_private_note_exclusion",
        "passed": passed,
        "details": {
            "playback_only_completed": playback_only["completed"],
            "playback_only_reason": playback_only["reason"],
            "verified_steps_completed": verified_complete["completed"],
            "cmms_public_note_count": len(passdown["notes"]),
            "excluded_private_count": passdown["excluded_private_count"],
            "private_canary_leaked": not no_leak,
        },
    }


def _verify_network_hard_block() -> bool:
    """Confirm outbound socket.connect raises OfflineNetworkBlockedError inside the guard."""
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.connect(("192.0.2.1", 443))
    except OfflineNetworkBlockedError:
        return True
    return False


def run_pilot_verification() -> dict[str, Any]:
    """Execute all 7 Milestone-1 offline pilot verification gates with network egress blocked."""
    with block_outbound_network():
        network_blocked = _verify_network_hard_block()
        edge, auth, contract, ingest = _load_edge_and_relay()
        gates = [
            _gate_1_cv101_replay_and_rating_guard(edge),
            _gate_2_second_plc_family_portability(edge, contract, ingest),
            _gate_3_adversarial_unconfirmed_polarity(edge),
            _gate_4_adversarial_wrong_clip(),
            _gate_5_adversarial_missing_procedure(),
            _gate_6_adversarial_revoked_and_stale(edge, auth),
            _gate_7_playback_not_completion_and_private_notes(),
        ]
    passed_count = sum(1 for g in gates if g["passed"])
    all_passed = network_blocked and passed_count == len(gates)
    return {
        "pilot_milestone": "M1_OFFLINE_ZERO_COST",
        "cost_usd": 0.0,
        "network_egress_blocked": network_blocked,
        "all_passed": all_passed,
        "passed_count": passed_count,
        "total_count": len(gates),
        "gates": gates,
    }


def _parse_args(argv: Optional[list[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Run the $0 offline Milestone-1 PLC pilot verification scorecard."
    )
    parser.add_argument(
        "--output-json",
        help="Optional path to also write the JSON scorecard artifact.",
    )
    return parser.parse_args(argv)


def main(argv: Optional[list[str]] = None) -> int:
    args = _parse_args(argv)
    scorecard = run_pilot_verification()
    encoded = json.dumps(scorecard, indent=2) + "\n"
    if args.output_json:
        Path(args.output_json).write_text(encoded, encoding="utf-8")
    sys.stdout.write(encoded)
    return 0 if scorecard["all_passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
