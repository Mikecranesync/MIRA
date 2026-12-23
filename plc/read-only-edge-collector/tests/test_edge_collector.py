"""Unit & static security tests for plc/read-only-edge-collector."""

from __future__ import annotations

import ast
import importlib.util
import json
import sys
import threading
import time
from pathlib import Path
from typing import Any

import pytest
import yaml

PKG_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = PKG_DIR.parents[1]
PROFILES_DIR = PKG_DIR / "profiles"


def _load_collector():
    name = "mira_readonly_edge_collector_mod"
    if name in sys.modules:
        return sys.modules[name]
    spec = importlib.util.spec_from_file_location(name, PKG_DIR / "collector.py")
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


c = _load_collector()


# ---------------------------------------------------------------------------
# 1. Static AST Security Guarantees
# ---------------------------------------------------------------------------


def test_ast_zero_write_calls_and_zero_print_calls_in_collector_package():
    """Prove statically that ZERO write/call_method calls and ZERO print() exist."""
    forbidden_attrs = {
        "write_coil",
        "write_coils",
        "write_register",
        "write_registers",
        "write_value",
        "write_values",
        "call_method",
    }
    py_files = [
        p
        for p in sorted(PKG_DIR.rglob("*.py"))
        if "tests" not in p.parts and "__pycache__" not in p.parts
    ]
    assert py_files, "Expected at least one production .py file in plc/read-only-edge-collector/"

    for py_file in py_files:
        src = py_file.read_text(encoding="utf-8")
        tree = ast.parse(src, filename=str(py_file))
        for node in ast.walk(tree):
            if isinstance(node, ast.Call):
                if isinstance(node.func, ast.Attribute):
                    attr = node.func.attr
                    assert not attr.startswith("write_"), (
                        f"{py_file.name}:{node.lineno} calls forbidden write method {attr!r}"
                    )
                    assert attr not in forbidden_attrs, (
                        f"{py_file.name}:{node.lineno} calls forbidden method {attr!r}"
                    )
                elif isinstance(node.func, ast.Name):
                    assert node.func.id != "print", (
                        f"{py_file.name}:{node.lineno} uses print() in production Python"
                    )

    # Confirm allowed Modbus FCs never include FC5/6/15/16
    assert c.ALLOWED_MODBUS_FUNCTION_CODES == frozenset({1, 2, 3, 4})
    assert c.ALLOWED_MODBUS_FUNCTION_CODES.isdisjoint({5, 6, 15, 16})


def test_ast_sample_loop_never_touches_http_or_sntp():
    src = (PKG_DIR / "collector.py").read_text(encoding="utf-8")
    tree = ast.parse(src)
    sample_fn = next(
        n for n in ast.walk(tree) if isinstance(n, ast.FunctionDef) and n.name == "sample_loop"
    )
    called = {
        node.func.id if isinstance(node.func, ast.Name) else node.func.attr
        for node in ast.walk(sample_fn)
        if isinstance(node, ast.Call) and isinstance(node.func, (ast.Name, ast.Attribute))
    }
    assert "poll_once" in called
    assert called.isdisjoint(
        {"post_signed_batch", "deliver_sample", "refresh", "sntp_offset", "stamp"}
    )


def test_container_manifests_enforce_readonly_and_zero_inbound_ports():
    compose_path = PKG_DIR / "docker-compose.customer-edge.example.yml"
    compose = yaml.safe_load(compose_path.read_text(encoding="utf-8"))
    svc = compose["services"]["mira-readonly-edge-collector"]
    assert svc["read_only"] is True
    assert "ports" not in svc
    assert "ALL" in svc["cap_drop"]
    assert "no-new-privileges:true" in svc["security_opt"]

    dockerfile_lines = (PKG_DIR / "Dockerfile").read_text(encoding="utf-8").splitlines()
    assert not any(line.strip().upper().startswith("EXPOSE ") for line in dockerfile_lines)


# ---------------------------------------------------------------------------
# 2. Fail-Closed Startup Configuration Validation
# ---------------------------------------------------------------------------


def _base_config_dict(**overrides: Any) -> dict[str, Any]:
    data: dict[str, Any] = {
        "tenant_id": "00000000-0000-0000-0000-000000000001",
        "asset_id": "TEST-01",
        "uns_path": "enterprise.site.area.test_01",
        "source_system": "plc_bridge",
        "protocol": "modbus_tcp_readonly",
        "poll_interval_ms": 250,
        "heartbeat_s": 5.0,
        "max_outbox_age_s": 10.0,
        "relay_url": "https://app.factorylm.com/api/v1/tags/ingest",
        "endpoint": {"host": "192.168.1.100", "port": 502, "unit_id": 1},
        "approved_tags": [
            {
                "tag_path": "micro820/_IO_EM_DI_05",
                "address": "000023",
                "function_code": 1,
                "offset": 22,
                "value_type": "bool",
                "access_mode": "read_only",
            }
        ],
    }
    data.update(overrides)
    return data


def test_startup_rejects_non_https_relay_url_by_default():
    with pytest.raises(c.ConfigValidationError, match="https://"):
        c.EdgeCollectorConfig.from_dict(
            _base_config_dict(relay_url="http://app.factorylm.com/api/v1/tags/ingest")
        )
    # Even with allow_loopback_http=True, non-loopback HTTP must still fail closed.
    with pytest.raises(c.ConfigValidationError, match="https://"):
        c.EdgeCollectorConfig.from_dict(
            _base_config_dict(relay_url="http://app.factorylm.com/api/v1/tags/ingest"),
            allow_loopback_http=True,
        )
    # Explicit loopback test flag permits 127.0.0.1 / localhost only.
    cfg = c.EdgeCollectorConfig.from_dict(
        _base_config_dict(relay_url="http://127.0.0.1:8000/api/v1/tags/ingest"),
        allow_loopback_http=True,
    )
    assert cfg.relay_url.startswith("http://127.0.0.1")


def test_startup_fails_closed_on_empty_allowlist():
    with pytest.raises(c.ConfigValidationError, match="approved_tags cannot be empty"):
        c.EdgeCollectorConfig.from_dict(_base_config_dict(approved_tags=[]))


@pytest.mark.parametrize("bad_fc", [5, 6, 15, 16, 22])
def test_startup_rejects_modbus_write_function_codes(bad_fc: int):
    bad_tag = {
        "tag_path": "micro820/illegal_write",
        "address": "000001",
        "function_code": bad_fc,
        "offset": 0,
        "value_type": "bool",
        "access_mode": "read_only",
    }
    with pytest.raises(c.ReadOnlyViolationError):
        c.EdgeCollectorConfig.from_dict(_base_config_dict(approved_tags=[bad_tag]))


@pytest.mark.parametrize("bad_op", ["write", "write_coil", "call_method", "dcmd", "force"])
def test_startup_rejects_write_operations(bad_op: str):
    with pytest.raises(c.ReadOnlyViolationError):
        c.EdgeCollectorConfig.from_dict(_base_config_dict(operations=["read", bad_op]))


def test_startup_rejects_non_readonly_access_mode():
    bad_tag = {
        "tag_path": "micro820/_IO_EM_DI_05",
        "address": "000023",
        "function_code": 1,
        "offset": 22,
        "value_type": "bool",
        "access_mode": "read_write",
    }
    with pytest.raises(c.ReadOnlyViolationError, match="read_only"):
        c.EdgeCollectorConfig.from_dict(_base_config_dict(approved_tags=[bad_tag]))


def test_config_loads_yaml_file(tmp_path: Path):
    cfg_file = tmp_path / "edge.yaml"
    cfg_file.write_text(yaml.safe_dump(_base_config_dict()), encoding="utf-8")
    cfg = c.EdgeCollectorConfig.from_file(cfg_file)
    assert cfg.asset_id == "TEST-01"
    assert len(cfg.approved_tags) == 1


# ---------------------------------------------------------------------------
# 3. Protocol Adapter Unit Tests (Modbus FC1-FC4, OPC UA, Sparkplug B)
# ---------------------------------------------------------------------------


class _FakeModbusResp:
    def __init__(self, *, bits=None, registers=None, exc=None):
        self.bits = bits if bits is not None else []
        self.registers = registers if registers is not None else []
        self.exception_code = exc

    def isError(self):  # noqa: N802 — pymodbus API
        return self.exception_code is not None


class _FakeModbusClient:
    def __init__(self):
        self.calls: list[tuple[str, int]] = []

    def read_coils(self, offset: int, count: int = 1, device_id: int = 1):
        self.calls.append(("FC1", offset))
        return _FakeModbusResp(bits=[True])

    def read_discrete_inputs(self, offset: int, count: int = 1, device_id: int = 1):
        self.calls.append(("FC2", offset))
        return _FakeModbusResp(bits=[False])

    def read_holding_registers(self, offset: int, count: int = 1, device_id: int = 1):
        self.calls.append(("FC3", offset))
        return _FakeModbusResp(registers=[145])

    def read_input_registers(self, offset: int, count: int = 1, device_id: int = 1):
        self.calls.append(("FC4", offset))
        return _FakeModbusResp(registers=[240])


def test_modbus_adapter_supports_fc1_through_fc4_and_blocks_writes():
    cfg = c.EdgeCollectorConfig.from_dict(
        _base_config_dict(
            approved_tags=[
                {
                    "tag_path": "plc/coil_1",
                    "address": "000023",
                    "function_code": 1,
                    "offset": 22,
                    "value_type": "bool",
                },
                {
                    "tag_path": "plc/di_2",
                    "address": "100001",
                    "function_code": 2,
                    "offset": 0,
                    "value_type": "bool",
                },
                {
                    "tag_path": "plc/hr_3",
                    "address": "400102",
                    "function_code": 3,
                    "offset": 101,
                    "value_type": "float",
                    "metadata": {"scale": 0.1},
                },
                {
                    "tag_path": "plc/ir_4",
                    "address": "300010",
                    "function_code": 4,
                    "offset": 9,
                    "value_type": "int",
                },
            ]
        )
    )
    client = _FakeModbusClient()
    adapter = c.ModbusTcpReadOnlyAdapter(cfg, client)
    results = adapter.poll_once()

    assert [(r.tag_path, r.value) for r in results] == [
        ("plc/coil_1", True),
        ("plc/di_2", False),
        ("plc/hr_3", 14.5),
        ("plc/ir_4", 240),
    ]
    assert client.calls == [("FC1", 22), ("FC2", 0), ("FC3", 101), ("FC4", 9)]

    for forbidden_fc in (5, 6, 15, 16, 99):
        with pytest.raises(c.ReadOnlyViolationError):
            adapter.read_function_code(forbidden_fc, 0)

    unapproved = c.ApprovedTagSpec(
        tag_path="plc/unapproved", address="000005", function_code=1, offset=4
    )
    with pytest.raises(c.ReadOnlyViolationError, match="allowlist"):
        adapter.read_tag(unapproved)


def test_opcua_adapter_browse_and_allowlisted_read_only():
    cfg = c.EdgeCollectorConfig.from_file(PROFILES_DIR / "click_plus_c2_opcua_modbus.json")

    class _FakeDataValue:
        def __init__(self, val: Any, status: str = "Good"):
            class _Inner:
                Value = val

            self.Value = _Inner()
            self.StatusCode = status

    class _FakeNode:
        def __init__(self, val: Any, status: str = "Good"):
            self._val = val
            self._status = status

        def read_data_value(self):
            return _FakeDataValue(self._val, self._status)

    class _FakeOpcUaClient:
        def __init__(self):
            self._nodes = {
                "ns=2;s=CLICK.X001_Infeed_PhotoEye": _FakeNode(True, "Good"),
                "ns=2;s=CLICK.Y001_Motor_Run_Status": _FakeNode(False, "Good"),
                "ns=2;s=CLICK.DS1_Active_Fault_Code": _FakeNode(0, "Uncertain"),
                "ns=2;s=CLICK.DF1_Belt_Speed_FPM": _FakeNode(42.5, "Bad"),
                "ns=2;s=CLICK.SECRET_CONTROL_WORD": _FakeNode(99, "Good"),
            }

        def browse_nodes(self):
            return [{"node_id": nid, "browse_name": nid} for nid in self._nodes]

        def get_node(self, node_id: str):
            return self._nodes[node_id]

    adapter = c.OpcUaReadOnlyAdapter(cfg, _FakeOpcUaClient())
    browsed = adapter.browse_allowlisted_nodes()
    assert len(browsed) == 4
    assert all(item["node_id"] != "ns=2;s=CLICK.SECRET_CONTROL_WORD" for item in browsed)

    readings = adapter.poll_once()
    assert [(r.tag_path, r.value, r.quality) for r in readings] == [
        ("click_plus/X001_infeed_photoeye", True, "good"),
        ("click_plus/Y001_motor_run_status", False, "good"),
        ("click_plus/DS1_active_fault_code", 0, "uncertain"),
        ("click_plus/DF1_belt_speed_fpm", 42.5, "bad"),
    ]

    with pytest.raises(c.ReadOnlyViolationError, match="allowlist"):
        adapter.read_node("ns=2;s=CLICK.SECRET_CONTROL_WORD")

    for forbidden_svc in ("Write", "Call", "Method", "DeleteNodes"):
        with pytest.raises(c.ReadOnlyViolationError):
            adapter.guard_service(forbidden_svc)


def test_sparkplug_adapter_normalizes_allowlisted_ddata_and_blocks_commands():
    cfg = c.EdgeCollectorConfig.from_dict(
        _base_config_dict(
            protocol="sparkplug_b_readonly",
            endpoint={
                "broker_host": "10.0.0.5",
                "broker_port": 8883,
                "group_id": "plant1",
                "edge_node_id": "edge01",
                "device_id": "cv101",
            },
            approved_tags=[
                {
                    "tag_path": "spb/cv101/di05",
                    "address": "Inputs/DI_05",
                    "value_type": "bool",
                    "polarity_confirmed": False,
                },
                {
                    "tag_path": "spb/cv101/motor_amps",
                    "address": "VFD/OutputCurrentA",
                    "value_type": "float",
                },
            ],
        )
    )
    adapter = c.SparkplugReadOnlyAdapter(cfg)
    assert adapter.subscription_topics() == [
        "spBv1.0/plant1/DDATA/edge01/cv101",
        "spBv1.0/plant1/DBIRTH/edge01/cv101",
    ]

    payload = {
        "metrics": [
            {"name": "Inputs/DI_05", "value": True},
            {"name": "VFD/OutputCurrentA", "value": 1.4},
            {"name": "Controls/RunCommand", "value": 1},  # unapproved -> dropped
        ]
    }
    results = adapter.ingest_message("spBv1.0/plant1/DDATA/edge01/cv101", payload)
    assert len(results) == 2
    assert adapter.dropped_unapproved == 1
    assert results[0].tag_path == "spb/cv101/di05"
    assert results[0].metadata["polarity_confirmed"] is False

    batch = c.build_canonical_payload(
        cfg, results[0], results[0].read_wall, {"clock_source": "host", "clock_offset_s": None}
    )
    assert batch["source_system"] == "plc_bridge"
    assert batch["tags"][0]["tag_path"] == "spb/cv101/di05"

    for cmd_topic in (
        "spBv1.0/plant1/DCMD/edge01/cv101",
        "spBv1.0/plant1/NCMD/edge01",
    ):
        with pytest.raises(c.ReadOnlyViolationError):
            adapter.ingest_message(cmd_topic, payload)


# ---------------------------------------------------------------------------
# 4. Outbox 10s Stale Drop, SNTP Clock Offset, HMAC Signing & Two-Thread Split
# ---------------------------------------------------------------------------


def test_outbox_drops_stale_reading_older_than_10s():
    cfg = c.EdgeCollectorConfig.from_file(PROFILES_DIR / "cv101_micro820_modbus.json")
    stats = c.CollectorStats()

    class _FailHttp:
        def post(self, *args, **kwargs):
            raise AssertionError("Stale reading (>10s) must never be posted as live")

    reading = c.TagReadResult(
        tag_path="micro820/_IO_EM_DI_05",
        value=True,
        value_type="bool",
        quality="good",
        read_wall=1793590925.0,
        read_mono=10.0,
        read_ms=2.1,
    )
    done = c.deliver_sample(
        c.Sample(reading=reading, change=True),
        cfg,
        _FailHttp(),
        c.Clock(query=lambda h: None),
        "k" * 32,
        stats=stats,
        mono=lambda: 20.5,  # 10.5s > 10.0s max_outbox_age_s
        wall=lambda: 1793590935.5,
    )
    assert done is True
    assert stats.dropped_stale == 1
    assert stats.samples_sent == 0


def test_sntp_clock_offset_and_hmac_signing_verify_against_mira_relay():
    relay_auth = c._AUTH_MOD
    cfg = c.EdgeCollectorConfig.from_file(PROFILES_DIR / "cv101_micro820_modbus.json")
    server_now = 1793590925.0
    host_wall = server_now - 45.6
    host_mono = 100.0

    clock = c.Clock(
        query=lambda host: 45.6,
        wall=lambda: host_wall,
        mono=lambda: host_mono,
        ntp_hosts=("time.cloudflare.com",),
    )
    clock.refresh()

    reading = c.TagReadResult(
        tag_path="micro820/_IO_EM_DI_05",
        value=True,
        value_type="bool",
        quality="good",
        read_wall=host_wall,
        read_mono=host_mono,
        read_ms=3.0,
        metadata={"polarity_confirmed": False},
    )
    captured: dict[str, Any] = {}

    class _VerifyingHttp:
        def post(self, url: str, content: bytes, headers: dict[str, str]):
            tenant = relay_auth.verify_hmac(
                headers, content, "secret-key-" + "x" * 24, _now=server_now
            )
            assert tenant == cfg.tenant_id
            captured["url"] = url
            captured["body"] = json.loads(content)

            class _Resp:
                status_code = 200

                @staticmethod
                def json():
                    return {"accepted": 1, "rejected": []}

            return _Resp()

    stats = c.CollectorStats()
    ok = c.deliver_sample(
        c.Sample(reading=reading, change=True),
        cfg,
        _VerifyingHttp(),
        clock,
        "secret-key-" + "x" * 24,
        stats=stats,
        mono=lambda: host_mono + 0.2,
        wall=lambda: host_wall + 0.2,
    )
    assert ok is True
    assert stats.samples_sent == 1
    meta = captured["body"]["tags"][0]["metadata"]
    assert meta["clock_source"] == "sntp:time.cloudflare.com"
    assert meta["clock_offset_s"] == pytest.approx(45.6, abs=0.01)
    assert meta["poll_interval_ms"] == 250
    assert "host_clock_utc" in meta
    assert meta["polarity_confirmed"] is False


def test_two_thread_runner_decouples_slow_http_from_sampling():
    cfg = c.EdgeCollectorConfig.from_dict(_base_config_dict(poll_interval_ms=50))
    values = iter([False, True, False, False])
    reads_done = threading.Event()
    count = {"n": 0}

    class _ScriptAdapter:
        def poll_once(self):
            val = next(values, False)
            count["n"] += 1
            if count["n"] >= 3:
                reads_done.set()
            now_m = time.monotonic()
            return [
                c.TagReadResult(
                    tag_path="micro820/_IO_EM_DI_05",
                    value=val,
                    value_type="bool",
                    quality="good",
                    read_wall=time.time(),
                    read_mono=now_m,
                    read_ms=1.0,
                )
            ]

    posted: list[bool] = []
    waited_ok: list[bool] = []

    class _SlowHttp:
        def post(self, url: str, content: bytes, headers: dict[str, str]):
            if not posted:
                waited_ok.append(reads_done.wait(3.0))
            posted.append(json.loads(content)["tags"][0]["value"])

            class _R:
                status_code = 200

                @staticmethod
                def json():
                    return {"accepted": 1}

            return _R()

    runner = c.EdgeCollectorRunner(
        cfg,
        _ScriptAdapter(),
        _SlowHttp(),
        "k" * 32,
        clock=c.Clock(query=lambda h: None),
        sleep=lambda dt: None,
    )
    stop_sender = threading.Event()
    sender_thread = threading.Thread(target=runner.send_loop, args=(stop_sender,), daemon=True)
    sender_thread.start()

    runner.sample_loop(stop=lambda: count["n"] >= 4)
    deadline = time.monotonic() + 3.0
    while len(posted) < 3 and time.monotonic() < deadline:
        time.sleep(0.01)
    stop_sender.set()
    sender_thread.join(2.0)

    assert waited_ok == [True]
    assert posted == [False, True, False]
    assert runner.stats.samples_sent == 3


# ---------------------------------------------------------------------------
# 5. Validate All 4 Device Profile Templates
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "profile_name,expected_protocol",
    [
        ("cv101_micro820_modbus.json", "modbus_tcp_readonly"),
        ("click_plus_c2_opcua_modbus.json", "opcua_readonly"),
        ("compactlogix_v21_opcua.json", "opcua_readonly"),
        ("siemens_s7_1200_1500_opcua.json", "opcua_readonly"),
    ],
)
def test_all_four_device_profiles_validate_fail_closed(profile_name: str, expected_protocol: str):
    profile_path = PROFILES_DIR / profile_name
    assert profile_path.is_file(), f"Missing device profile template: {profile_path}"
    cfg = c.EdgeCollectorConfig.from_file(profile_path)
    assert cfg.protocol == expected_protocol
    assert cfg.relay_url.startswith("https://")
    assert len(cfg.approved_tags) >= 3
    assert all(tag.access_mode == "read_only" for tag in cfg.approved_tags)


def test_cv101_profile_carries_di05_polarity_and_gs11n_stationary_only_safety_metadata():
    cfg = c.EdgeCollectorConfig.from_file(PROFILES_DIR / "cv101_micro820_modbus.json")
    assert cfg.equipment_metadata["plc_model"] == "2080-LC20-20QBB"
    assert cfg.equipment_metadata["vfd_model"] == "GS11N-20P2"
    assert cfg.equipment_metadata["vfd_rated_hp"] == 0.25
    assert cfg.equipment_metadata["vfd_rated_amps"] == 1.8
    assert cfg.equipment_metadata["motor_rated_hp"] == 1.0
    assert cfg.equipment_metadata["motor_rated_amps"] == 3.8
    assert cfg.equipment_metadata["rating_mismatch_detected"] is True
    assert cfg.equipment_metadata["operating_envelope"] == "stationary_only"

    di05 = next(t for t in cfg.approved_tags if t.tag_path == "micro820/_IO_EM_DI_05")
    assert di05.address == "000023"
    assert di05.offset == 22
    assert di05.function_code == 1
    assert di05.polarity_confirmed is False
    assert any(
        "GS11N-20P2" in note and "stationary-only" in note.lower() for note in cfg.safety_notes
    )
