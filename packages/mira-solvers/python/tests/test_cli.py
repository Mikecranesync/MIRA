"""Comprehensive unit tests for the ``mira-solvers`` CLI and agent JSON mode."""

from __future__ import annotations

import io
import json
import os
import subprocess
import sys
import tomllib
from pathlib import Path
from typing import Any

import pytest
from mira_solvers import __version__
from mira_solvers.cli import main, run_demo

PKG_PYTHON_DIR = Path(__file__).resolve().parent.parent


def _invoke(argv: list[str]) -> tuple[int, str, str]:
    out = io.StringIO()
    err = io.StringIO()
    code = main(argv, stdout=out, stderr=err)
    return code, out.getvalue(), err.getvalue()


# ---------------------------------------------------------------------------
# 1. --demo & demo subcommand (human table + agent JSON + python -m)
# ---------------------------------------------------------------------------


def test_demo_table_output_covers_all_solvers_and_flags() -> None:
    code, out, err = _invoke(["--demo"])
    assert code == 0
    assert err == ""
    assert f"mira-solvers v{__version__}" in out
    assert "0 LLM tokens" in out
    assert "Time (ms)" in out
    for expected in (
        "Ohm's Law & Power",
        "3-Phase Motor FLA",
        "NEMA MG 1",
        "VFD Speed & Slip",
        "4-20 mA Scaling",
        "NAMUR NE43",
        "Units & Thermal",
        "IEC 60085 Class F",
        "Winding & Megger IR",
        "IEEE 43",
        "Active Diagnostic Flags:",
        "DO NOT ENERGIZE",
    ):
        assert expected in out

    # Subcommand form produces the same showcase structure
    code2, out2, err2 = _invoke(["demo"])
    assert code2 == 0
    assert err2 == ""
    assert "6 deterministic checks" in out2


@pytest.mark.parametrize(
    "argv",
    [
        ["--demo", "--json"],
        ["--json", "--demo"],
        ["demo", "--json"],
        ["--json", "demo"],
    ],
)
def test_demo_json_mode_schema_and_golden_values(argv: list[str]) -> None:
    code, out, err = _invoke(argv)
    assert code == 0
    assert err == ""

    payload = json.loads(out)
    assert payload["package"] == "mira-solvers"
    assert payload["version"] == __version__
    assert payload["mode"] == "demo"
    assert payload["runtime_dependencies"] == 0
    assert payload["llm_tokens"] == 0
    assert payload["checks_count"] == 6
    assert payload["flags_count"] == 6
    assert isinstance(payload["total_elapsed_ms"], float)
    assert 0.0 <= payload["total_elapsed_ms"] < 50.0

    results = payload["results"]
    assert [r["solver"] for r in results] == [
        "ohms_law",
        "three_phase_fla",
        "vfd_speed_slip",
        "sensor_4_20ma",
        "unit_threshold",
        "winding_impedance",
    ]
    assert results[0]["outputs"]["resistance_ohm"] == 12.0
    assert results[0]["outputs"]["power_w"] == 48.0
    assert results[1]["outputs"]["estimated_fla_a"] == 11.72
    assert results[2]["outputs"]["synchronous_rpm"] == 1800.0
    assert results[2]["outputs"]["slip_pct"] == 2.78
    assert results[3]["outputs"]["namur_status"] == "FAULT_LOW"
    assert results[4]["outputs"]["temp_f"] == 320.0
    assert results[4]["outputs"]["insulation_margin_c"] == -5.0
    assert results[5]["outputs"]["imbalance_pct"] == 7.71
    assert results[5]["outputs"]["insulation_status"] == "FAIL_CRITICAL"
    for item in results:
        assert isinstance(item["elapsed_ms"], float)
        assert item["elapsed_ms"] >= 0.0


def test_run_demo_is_deterministic_in_values() -> None:
    first = run_demo()
    second = run_demo()
    assert len(first["results"]) == len(second["results"]) == 6
    for left, right in zip(first["results"], second["results"], strict=True):
        assert left["solver"] == right["solver"]
        assert left["inputs"] == right["inputs"]
        assert left["outputs"] == right["outputs"]
        assert left["flags"] == right["flags"]
        assert left["summary"] == right["summary"]


def test_python_module_entrypoint_subprocess() -> None:
    env = dict(os.environ)
    existing = env.get("PYTHONPATH", "")
    env["PYTHONPATH"] = (
        f"{PKG_PYTHON_DIR}{os.pathsep}{existing}" if existing else str(PKG_PYTHON_DIR)
    )

    proc_table = subprocess.run(
        [sys.executable, "-m", "mira_solvers", "--demo"],
        capture_output=True,
        text=True,
        env=env,
        check=False,
    )
    assert proc_table.returncode == 0
    assert proc_table.stderr == ""
    assert "6 deterministic checks" in proc_table.stdout

    proc_json = subprocess.run(
        [sys.executable, "-m", "mira_solvers", "--demo", "--json"],
        capture_output=True,
        text=True,
        env=env,
        check=False,
    )
    assert proc_json.returncode == 0
    assert proc_json.stderr == ""
    data = json.loads(proc_json.stdout)
    assert data["mode"] == "demo"
    assert data["checks_count"] == 6


# ---------------------------------------------------------------------------
# 2. Individual solver subcommands (human + --json before/after)
# ---------------------------------------------------------------------------


def test_subcommand_ohms_human_and_json() -> None:
    code, out, err = _invoke(["ohms", "-v", "24", "-i", "2"])
    assert code == 0 and err == ""
    assert "Solver:   ohms_law" in out
    assert "resistance_ohm : 12.0" in out
    assert "Flags:    none" in out

    # Consistency check flag + --json placed after subcommand
    code_j, out_j, err_j = _invoke(["ohms", "-v", "24", "-i", "3", "-r", "12", "--json"])
    assert code_j == 0 and err_j == ""
    data = json.loads(out_j)
    assert data["mode"] == "ohms"
    assert data["result"]["outputs"]["expected_voltage_v"] == 36.0
    assert any("Measurement inconsistency" in f for f in data["result"]["flags"])


def test_subcommand_fla_hp_and_kw() -> None:
    code, out, err = _invoke(["--json", "fla", "-v", "480", "--hp", "10", "-m", "18"])
    assert code == 0 and err == ""
    data = json.loads(out)
    assert data["mode"] == "fla"
    assert data["result"]["outputs"]["estimated_fla_a"] == 11.72
    assert any("OVERLOAD" in f for f in data["result"]["flags"])

    code_kw, out_kw, err_kw = _invoke(["fla", "-v", "480", "--kw", "7.5", "--json"])
    assert code_kw == 0 and err_kw == ""
    assert json.loads(out_kw)["result"]["outputs"]["estimated_fla_a"] == 11.79


def test_subcommand_vfd() -> None:
    code, out, err = _invoke(["vfd", "-f", "60", "--poles", "4", "--rpm", "1650", "--json"])
    assert code == 0 and err == ""
    data = json.loads(out)
    assert data["mode"] == "vfd"
    assert data["result"]["outputs"]["synchronous_rpm"] == 1800.0
    assert data["result"]["outputs"]["slip_pct"] == 8.33
    assert any("EXCESSIVE SLIP" in f for f in data["result"]["flags"])


@pytest.mark.parametrize("alias", ["ma", "4-20ma", "analog"])
def test_subcommand_ma_and_aliases(alias: str) -> None:
    code, out, err = _invoke(
        [alias, "12", "--low", "-50", "--high", "150", "--unit", "C", "--json"]
    )
    assert code == 0 and err == ""
    data = json.loads(out)
    assert data["mode"] == "ma"
    assert data["result"]["outputs"]["span_pct"] == 50.0
    assert data["result"]["outputs"]["scaled_value"] == 50.0
    assert data["result"]["outputs"]["namur_status"] == "NORMAL"


def test_subcommand_units_negative_temp_and_pneumatic() -> None:
    code, out, err = _invoke(["units", "-40", "C", "--json"])
    assert code == 0 and err == ""
    data = json.loads(out)
    assert data["mode"] == "units"
    assert data["result"]["outputs"]["temp_f"] == -40.0

    code_p, out_p, err_p = _invoke(["units", "3.2", "bar", "--pneumatic", "--json"])
    assert code_p == 0 and err_p == ""
    data_p = json.loads(out_p)
    assert any("LOW PNEUMATIC PRESSURE" in f for f in data_p["result"]["flags"])


@pytest.mark.parametrize("alias", ["winding", "megger"])
def test_subcommand_winding_and_megger_alias(alias: str) -> None:
    code, out, err = _invoke(
        [
            alias,
            "--r-ab",
            "1.20",
            "--r-bc",
            "1.21",
            "--r-ca",
            "1.35",
            "--megger",
            "0.8",
            "--rated-voltage",
            "480",
            "--json",
        ]
    )
    assert code == 0 and err == ""
    data = json.loads(out)
    assert data["mode"] == "winding"
    assert data["result"]["outputs"]["imbalance_pct"] == 7.71
    assert data["result"]["outputs"]["balance_status"] == "FAULT"
    assert data["result"]["outputs"]["insulation_status"] == "FAIL_CRITICAL"


def test_query_flag_and_solve_subcommand_with_telemetry() -> None:
    code, out, err = _invoke(
        [
            "solve",
            "4-pole motor at 60 Hz reading 1650 RPM",
            "--telemetry",
            '{"line_voltage_v": 410.0, "loop_current_ma": 3.2}',
            "--json",
        ]
    )
    assert code == 0 and err == ""
    data = json.loads(out)
    assert data["mode"] == "query"
    assert data["matched_solvers"] >= 3
    names = {r["solver"] for r in data["results"]}
    assert {"vfd_speed_slip", "sensor_4_20ma", "unit_threshold"} <= names

    # Top-level --query flag in human mode
    code_q, out_q, err_q = _invoke(["--query", "Control circuit measures 24 V and draws 2 A"])
    assert code_q == 0 and err_q == ""
    assert "ohms_law" in out_q
    assert "R = 12.0" in out_q

    # Non-matching query
    code_empty, out_empty, err_empty = _invoke(["--query", "How do I apply LOTO?"])
    assert code_empty == 0 and err_empty == ""
    assert "No deterministic solvers matched query" in out_empty


# ---------------------------------------------------------------------------
# 3. Help, version, validation errors, ASCII stream safety & packaging guards
# ---------------------------------------------------------------------------


def test_no_args_prints_help_and_version_flag(capsys: pytest.CaptureFixture[str]) -> None:
    code, out, err = _invoke([])
    assert code == 0
    assert err == ""
    assert "usage: mira-solvers" in out
    assert "--demo" in out

    for subcmd in ("demo", "ohms", "fla", "vfd", "ma", "units", "winding", "solve"):
        with pytest.raises(SystemExit) as sub_exc:
            main([subcmd, "--help"])
        assert sub_exc.value.code == 0
        sub_cap = capsys.readouterr()
        assert f"mira-solvers {subcmd}" in sub_cap.out

    with pytest.raises(SystemExit) as exc_info:
        main(["--version"])
    assert exc_info.value.code == 0
    captured = capsys.readouterr()
    assert f"mira-solvers {__version__}" in captured.out


@pytest.mark.parametrize(
    "argv",
    [
        ["ohms", "-v", "24"],
        ["fla", "-v", "480", "--hp", "10", "--kw", "7.5"],
        ["vfd", "-f", "60", "--poles", "3"],
        ["ma", "12", "--low", "10", "--high", "10"],
        ["units", "-300", "C"],
        ["winding", "--r-ab", "1.2", "--r-bc", "1.2"],
        ["solve", "check motor", "--telemetry", "{bad-json"],
        ["solve", "check motor", "--telemetry", "[1, 2, 3]"],
        ["--demo", "--query", "24V 2A"],
        ["--demo", "ohms", "-v", "24", "-i", "2"],
    ],
)
def test_validation_and_mode_errors_return_exit_code_2(argv: list[str]) -> None:
    code, out, err = _invoke(argv)
    assert code == 2
    assert out == ""
    assert err.startswith("error: ")

    # Same failure with --json emits JSON error on stderr and leaves stdout clean
    code_j, out_j, err_j = _invoke(["--json", *argv])
    assert code_j == 2
    assert out_j == ""
    parsed_err: dict[str, Any] = json.loads(err_j)
    assert "error" in parsed_err and isinstance(parsed_err["error"], str)


def test_ascii_stream_fallback_for_json_output() -> None:
    class _AsciiStringIO(io.StringIO):
        encoding = "ascii"

    out = _AsciiStringIO()
    err = _AsciiStringIO()
    code = main(["--demo", "--json"], stdout=out, stderr=err)
    assert code == 0
    assert err.getvalue() == ""
    raw = out.getvalue()
    # Must be strictly ASCII-encodable when stream advertises ASCII encoding
    raw.encode("ascii")
    assert json.loads(raw)["checks_count"] == 6


def test_pyproject_metadata_zero_deps_script_and_neutral_license() -> None:
    pyproject_path = PKG_PYTHON_DIR / "pyproject.toml"
    data = tomllib.loads(pyproject_path.read_text(encoding="utf-8"))
    project = data["project"]

    assert project["name"] == "mira-solvers"
    assert project["version"] == __version__
    assert project["dependencies"] == []
    assert project["scripts"]["mira-solvers"] == "mira_solvers.cli:main"
    assert project["authors"]
    assert project["keywords"]
    assert project["classifiers"]
    assert set(project["urls"]) >= {"Homepage", "Repository", "Issues"}

    # IP boundary: license attribution remains neutral pending owner D5 sign-off
    assert "license" not in project
    assert not any(c.startswith("License ::") for c in project["classifiers"])
    assert not (PKG_PYTHON_DIR / "LICENSE").exists()
    assert not (PKG_PYTHON_DIR.parent / "LICENSE").exists()
