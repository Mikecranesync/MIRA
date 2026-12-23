"""Zero-dependency CLI & agent JSON interface for ``mira-solvers``.

Supports:
  - ``mira-solvers --demo`` / ``python -m mira_solvers --demo``:
      Runs all deterministic industrial solvers with a live sub-millisecond timing table.
  - ``mira-solvers --demo --json``:
      Emits crisp structured JSON for AI agents, CI checks, and MCP pipelines.
  - Individual solver subcommands (``ohms``, ``fla``, ``vfd``, ``ma``, ``units``,
    ``winding``, ``solve``) and ``--query TEXT``, each supporting ``--json``.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from typing import Any, Protocol, TextIO

from mira_solvers import (
    __version__,
    analog_4_20ma,
    convert_industrial_units,
    ohms_law,
    run_all_solvers,
    three_phase_fla,
    vfd_slip,
    winding_impedance_check,
)


class _SolverResult(Protocol):
    def to_dict(self) -> dict[str, Any]: ...


@dataclass(frozen=True)
class _DemoSpec:
    """Declarative specification for one live solver showcase row."""

    id: int
    title: str
    standard: str
    run: Callable[[], Any]
    highlight: Callable[[Any], str]


_DEMO_SPECS: tuple[_DemoSpec, ...] = (
    _DemoSpec(
        id=1,
        title="Ohm's Law & Power",
        standard="V=I*R; P=V*I",
        run=lambda: ohms_law(voltage_v=24.0, current_a=2.0),
        highlight=lambda r: f"R={r.resistance_ohm} Ω, P={r.power_w} W (24 V, 2 A)",
    ),
    _DemoSpec(
        id=2,
        title="3-Phase Motor FLA",
        standard="NEMA MG 1",
        run=lambda: three_phase_fla(voltage_v=480.0, hp=10.0, measured_current_a=18.0),
        highlight=lambda r: (
            f"FLA={r.estimated_fla_a} A, {r.apparent_power_kva} kVA ({r.load_pct_of_fla}% FLA)"
        ),
    ),
    _DemoSpec(
        id=3,
        title="VFD Speed & Slip",
        standard="N_sync=120*f/p",
        run=lambda: vfd_slip(frequency_hz=60.0, poles=4, actual_rpm=1750.0),
        highlight=lambda r: f"N_sync={r.synchronous_rpm:.0f} RPM, slip={r.slip_pct}% (1750 RPM)",
    ),
    _DemoSpec(
        id=4,
        title="4-20 mA Scaling",
        standard="NAMUR NE43",
        run=lambda: analog_4_20ma(3.2, range_low=0.0, range_high=100.0, unit="psi"),
        highlight=lambda r: f"{r.current_ma} mA -> {r.span_pct}% span [{r.namur_status}]",
    ),
    _DemoSpec(
        id=5,
        title="Units & Thermal",
        standard="IEC 60085 Class F",
        run=lambda: convert_industrial_units(160.0, "C", insulation_class="F"),
        highlight=lambda r: (
            f"160 °C = {r.values['temp_f']} °F (Class F margin {r.insulation_margin_c} °C)"
        ),
    ),
    _DemoSpec(
        id=6,
        title="Winding & Megger IR",
        standard="NEMA MG 1 / IEEE 43",
        run=lambda: winding_impedance_check(
            r_ab_ohm=1.20,
            r_bc_ohm=1.21,
            r_ca_ohm=1.35,
            insulation_mohm=0.8,
            rated_voltage_v=480.0,
        ),
        highlight=lambda r: (
            f"imbalance={r.imbalance_pct}% ({r.balance_status}), "
            f"IR={r.insulation_mohm} MΩ ({r.insulation_status})"
        ),
    ),
)


def run_demo() -> dict[str, Any]:
    """Execute the deterministic solver showcase with live sub-millisecond timing."""
    items: list[dict[str, Any]] = []
    total_ns = 0
    total_flags = 0

    for spec in _DEMO_SPECS:
        t0 = time.perf_counter_ns()
        result = spec.run()
        elapsed_ns = time.perf_counter_ns() - t0
        total_ns += elapsed_ns

        payload = result.to_dict()
        total_flags += len(payload["flags"])
        items.append(
            {
                "id": spec.id,
                "title": spec.title,
                "standard": spec.standard,
                "highlight": spec.highlight(result),
                "elapsed_ms": round(elapsed_ns / 1_000_000.0, 4),
                **payload,
            }
        )

    return {
        "package": "mira-solvers",
        "version": __version__,
        "mode": "demo",
        "runtime_dependencies": 0,
        "llm_tokens": 0,
        "checks_count": len(items),
        "flags_count": total_flags,
        "total_elapsed_ms": round(total_ns / 1_000_000.0, 4),
        "results": items,
    }


def _supports_utf8(stream: TextIO) -> bool:
    encoding = getattr(stream, "encoding", None)
    if not encoding:
        return True
    return encoding.lower().replace("-", "") in {"utf8", "utf16", "utf32"}


def _emit_json(payload: dict[str, Any], stream: TextIO) -> None:
    stream.write(json.dumps(payload, indent=2, ensure_ascii=not _supports_utf8(stream)) + "\n")


def _format_demo_table(demo: dict[str, Any]) -> str:
    """Render the live demo timing table and diagnostic flags for terminal display."""
    rows = demo["results"]
    col_id = 2
    col_title = max(len("Solver"), *(len(r["title"]) for r in rows))
    col_std = max(len("Standard"), *(len(r["standard"]) for r in rows))
    col_res = max(len("Result"), *(len(r["highlight"]) for r in rows))
    col_flags = max(len("Flags"), 5)
    col_time = max(len("Time (ms)"), 9)

    header = (
        f"{'#':<{col_id}}  "
        f"{'Solver':<{col_title}}  "
        f"{'Standard':<{col_std}}  "
        f"{'Result':<{col_res}}  "
        f"{'Flags':>{col_flags}}  "
        f"{'Time (ms)':>{col_time}}"
    )
    rule = "-" * len(header)
    banner_rule = "=" * len(header)

    lines: list[str] = [
        (
            f"mira-solvers v{demo['version']} — Deterministic Industrial Math Solvers "
            "(0 LLM tokens | 0 runtime deps)"
        ),
        banner_rule,
        header,
        rule,
    ]

    for row in rows:
        lines.append(
            f"{row['id']:<{col_id}}  "
            f"{row['title']:<{col_title}}  "
            f"{row['standard']:<{col_std}}  "
            f"{row['highlight']:<{col_res}}  "
            f"{len(row['flags']):>{col_flags}}  "
            f"{row['elapsed_ms']:>{col_time}.4f}"
        )

    lines.append(rule)
    lines.append(
        f"Total: {demo['checks_count']} deterministic checks | "
        f"{demo['flags_count']} diagnostic flags raised | "
        f"{demo['total_elapsed_ms']:.4f} ms total (0 LLM tokens)"
    )

    flagged = [(row["id"], row["solver"], flag) for row in rows for flag in row["flags"]]
    if flagged:
        lines.append("")
        lines.append("Active Diagnostic Flags:")
        for row_id, solver_name, flag in flagged:
            lines.append(f"  [{row_id}] {solver_name}: {flag}")

    return "\n".join(lines) + "\n"


def _format_single_result(payload: dict[str, Any], elapsed_ms: float) -> str:
    """Render a single structured solver result for terminal display."""
    lines = [
        f"Solver:   {payload['solver']}",
        f"Formula:  {payload['formula']}",
        f"Summary:  {payload['summary']}",
    ]
    outputs = payload.get("outputs") or {}
    if outputs:
        lines.append("Outputs:")
        width = max(len(str(k)) for k in outputs)
        for key, value in outputs.items():
            lines.append(f"  {key:<{width}} : {value}")

    flags = payload.get("flags") or []
    if flags:
        lines.append("Flags:")
        for flag in flags:
            lines.append(f"  [!] {flag}")
    else:
        lines.append("Flags:    none")

    lines.append(f"Elapsed:  {elapsed_ms:.4f} ms")
    return "\n".join(lines) + "\n"


def _format_query_results(query: str, results: list[dict[str, Any]], elapsed_ms: float) -> str:
    """Render natural-language orchestrator results for terminal display."""
    if not results:
        return f"No deterministic solvers matched query ({elapsed_ms:.4f} ms).\n"

    lines = [
        f"Query: {query}",
        f"Matched {len(results)} solver(s) in {elapsed_ms:.4f} ms (0 LLM tokens)",
        "-" * 72,
    ]
    for idx, item in enumerate(results, start=1):
        lines.append(f"[{idx}] {item['solver']}: {item['summary']}")
        for flag in item.get("flags") or []:
            lines.append(f"    [!] {flag}")
    return "\n".join(lines) + "\n"


def build_parser() -> argparse.ArgumentParser:
    """Construct the zero-dependency ``argparse`` CLI parser."""
    json_parent = argparse.ArgumentParser(add_help=False)
    json_parent.add_argument(
        "--json",
        dest="json_output",
        action="store_true",
        default=argparse.SUPPRESS,
        help="Emit structured JSON output for AI agents, CI, and MCP pipelines.",
    )

    parser = argparse.ArgumentParser(
        prog="mira-solvers",
        description=(
            "Zero-dependency deterministic electrical and industrial engineering math solvers "
            "(< 1 ms execution, 0 LLM tokens)."
        ),
    )
    parser.add_argument(
        "--version",
        action="version",
        version=f"%(prog)s {__version__}",
    )
    parser.add_argument(
        "--demo",
        action="store_true",
        help="Run all deterministic industrial solvers with a live sub-millisecond timing table.",
    )
    parser.add_argument(
        "--query",
        dest="query_text",
        metavar="TEXT",
        help="Run zero-LLM natural-language solver extraction against TEXT.",
    )
    parser.add_argument(
        "--json",
        dest="json_output",
        action="store_true",
        default=False,
        help="Emit structured JSON output for AI agents, CI, and MCP pipelines.",
    )

    subparsers = parser.add_subparsers(dest="command", metavar="COMMAND")

    # demo
    subparsers.add_parser(
        "demo",
        parents=[json_parent],
        help="Run the full deterministic solver showcase with live sub-millisecond timing.",
    )

    # ohms
    p_ohms = subparsers.add_parser(
        "ohms",
        parents=[json_parent],
        help="Solve Ohm's Law & DC/resistive power (provide >= 2 of V, I, R, P).",
    )
    p_ohms.add_argument("-v", "--voltage", type=float, dest="voltage_v", help="Voltage (V)")
    p_ohms.add_argument("-i", "--current", type=float, dest="current_a", help="Current (A)")
    p_ohms.add_argument(
        "-r", "--resistance", type=float, dest="resistance_ohm", help="Resistance (ohm)"
    )
    p_ohms.add_argument("-p", "--power", type=float, dest="power_w", help="Power (W)")

    # fla
    p_fla = subparsers.add_parser(
        "fla",
        parents=[json_parent],
        help="Compute 3-phase AC motor FLA, kVA, kW, and overload %% (NEMA MG 1).",
    )
    p_fla.add_argument(
        "-v", "--voltage", type=float, required=True, dest="voltage_v", help="Line voltage (V)"
    )
    p_fla.add_argument("--hp", type=float, help="Shaft horsepower (HP)")
    p_fla.add_argument("--kw", type=float, help="Shaft power (kW)")
    p_fla.add_argument(
        "--pf",
        "--power-factor",
        type=float,
        default=0.85,
        dest="power_factor",
        help="Power factor in (0, 1] (default: 0.85)",
    )
    p_fla.add_argument(
        "--eff",
        "--efficiency",
        type=float,
        default=0.90,
        dest="efficiency",
        help="Motor efficiency in (0, 1] (default: 0.90)",
    )
    p_fla.add_argument(
        "-m",
        "--measured-amps",
        type=float,
        dest="measured_current_a",
        help="Optional measured motor current (A) for overload check",
    )

    # vfd
    p_vfd = subparsers.add_parser(
        "vfd",
        parents=[json_parent],
        help="Compute VFD synchronous speed (120*f/poles) & induction motor slip.",
    )
    p_vfd.add_argument(
        "-f", "--frequency", type=float, required=True, dest="frequency_hz", help="Frequency (Hz)"
    )
    p_vfd.add_argument(
        "--poles", type=int, default=4, help="Even motor pole count >= 2 (default: 4)"
    )
    p_vfd.add_argument(
        "--rpm",
        "--actual-rpm",
        type=float,
        dest="actual_rpm",
        help="Optional measured shaft speed (RPM)",
    )

    # ma
    p_ma = subparsers.add_parser(
        "ma",
        aliases=["4-20ma", "analog"],
        parents=[json_parent],
        help="Scale a 4-20 mA analog loop signal & run NAMUR NE43 diagnostics.",
    )
    p_ma.add_argument("current_ma", type=float, help="Measured loop current (mA)")
    p_ma.add_argument("--low", "--range-low", type=float, dest="range_low", help="LRV (4 mA)")
    p_ma.add_argument("--high", "--range-high", type=float, dest="range_high", help="URV (20 mA)")
    p_ma.add_argument("--unit", default="", help="Engineering unit (e.g. psi, bar, C)")

    # units
    p_units = subparsers.add_parser(
        "units",
        parents=[json_parent],
        help="Convert pressure (psi/bar/kPa) or temperature (C/F/K) + IEC 60085 thermal class.",
    )
    p_units.add_argument("value", type=float, help="Numeric value to convert")
    p_units.add_argument("unit", help="Input unit (psi, bar, kPa, C, F, K)")
    p_units.add_argument(
        "--insulation-class",
        default="F",
        help="Motor insulation class for temperature checks: B, F, or H (default: F)",
    )
    p_units.add_argument(
        "--pneumatic",
        action="store_true",
        help="Apply pneumatic actuator low-pressure check (< 4.0 bar)",
    )

    # winding
    p_wind = subparsers.add_parser(
        "winding",
        aliases=["megger"],
        parents=[json_parent],
        help="Check 3-phase winding balance (NEMA MG 1) & Megger IR (IEEE Std 43-2013).",
    )
    p_wind.add_argument("--r-ab", type=float, dest="r_ab_ohm", help="Phase A-B resistance (ohm)")
    p_wind.add_argument("--r-bc", type=float, dest="r_bc_ohm", help="Phase B-C resistance (ohm)")
    p_wind.add_argument("--r-ca", type=float, dest="r_ca_ohm", help="Phase C-A resistance (ohm)")
    p_wind.add_argument(
        "--megger",
        "--insulation-mohm",
        type=float,
        dest="insulation_mohm",
        help="Megger insulation resistance (MOhm)",
    )
    p_wind.add_argument(
        "--rated-voltage",
        type=float,
        default=480.0,
        dest="rated_voltage_v",
        help="Motor rated voltage (V, default: 480)",
    )

    # solve
    p_solve = subparsers.add_parser(
        "solve",
        parents=[json_parent],
        help="Run zero-LLM natural-language & telemetry solver extraction.",
    )
    p_solve.add_argument(
        "solve_query",
        nargs="+",
        metavar="QUERY",
        help="Natural-language engineering query containing measurements/units",
    )
    p_solve.add_argument(
        "--telemetry",
        help="Optional JSON object string with structured telemetry fields",
    )

    return parser


def _parse_telemetry_json(raw: str | None) -> dict[str, Any] | None:
    if raw is None:
        return None
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise ValueError(f"--telemetry must be valid JSON: {exc.msg}") from exc
    if not isinstance(parsed, dict):
        raise ValueError("--telemetry must be a JSON object")
    return parsed


def _emit_error(message: str, *, json_output: bool, stderr: TextIO) -> int:
    if json_output:
        _emit_json({"error": message}, stderr)
    else:
        stderr.write(f"error: {message}\n")
    return 2


def main(
    argv: Sequence[str] | None = None,
    *,
    stdout: TextIO | None = None,
    stderr: TextIO | None = None,
) -> int:
    """CLI entrypoint for ``mira-solvers`` and ``python -m mira_solvers``."""
    out = sys.stdout if stdout is None else stdout
    err = sys.stderr if stderr is None else stderr
    parser = build_parser()
    args = parser.parse_args(list(argv) if argv is not None else None)
    json_output = bool(args.json_output)

    active_modes = sum(
        [
            bool(args.demo),
            args.query_text is not None,
            args.command is not None,
        ]
    )
    if active_modes > 1:
        return _emit_error(
            "Choose only one of --demo, --query, or a subcommand",
            json_output=json_output,
            stderr=err,
        )

    if active_modes == 0:
        parser.print_help(file=out)
        return 0

    try:
        if args.demo or args.command == "demo":
            demo = run_demo()
            if json_output:
                _emit_json(demo, out)
            else:
                out.write(_format_demo_table(demo))
            return 0

        if args.query_text is not None or args.command == "solve":
            query_text = (
                args.query_text if args.query_text is not None else " ".join(args.solve_query)
            )
            telemetry = _parse_telemetry_json(getattr(args, "telemetry", None))
            t0 = time.perf_counter_ns()
            results = run_all_solvers(query_text, telemetry=telemetry)
            elapsed_ms = round((time.perf_counter_ns() - t0) / 1_000_000.0, 4)
            if json_output:
                _emit_json(
                    {
                        "package": "mira-solvers",
                        "version": __version__,
                        "mode": "query",
                        "query": query_text,
                        "elapsed_ms": elapsed_ms,
                        "matched_solvers": len(results),
                        "results": results,
                    },
                    out,
                )
            else:
                out.write(_format_query_results(query_text, results, elapsed_ms))
            return 0

        t0 = time.perf_counter_ns()
        result: _SolverResult
        if args.command == "ohms":
            result = ohms_law(
                voltage_v=args.voltage_v,
                current_a=args.current_a,
                resistance_ohm=args.resistance_ohm,
                power_w=args.power_w,
            )
            mode = "ohms"
        elif args.command == "fla":
            result = three_phase_fla(
                voltage_v=args.voltage_v,
                hp=args.hp,
                kw=args.kw,
                power_factor=args.power_factor,
                efficiency=args.efficiency,
                measured_current_a=args.measured_current_a,
            )
            mode = "fla"
        elif args.command == "vfd":
            result = vfd_slip(
                frequency_hz=args.frequency_hz,
                poles=args.poles,
                actual_rpm=args.actual_rpm,
            )
            mode = "vfd"
        elif args.command in {"ma", "4-20ma", "analog"}:
            result = analog_4_20ma(
                args.current_ma,
                range_low=args.range_low,
                range_high=args.range_high,
                unit=args.unit,
            )
            mode = "ma"
        elif args.command == "units":
            result = convert_industrial_units(
                args.value,
                args.unit,
                insulation_class=args.insulation_class,
                pneumatic_context=args.pneumatic,
            )
            mode = "units"
        elif args.command in {"winding", "megger"}:
            result = winding_impedance_check(
                r_ab_ohm=args.r_ab_ohm,
                r_bc_ohm=args.r_bc_ohm,
                r_ca_ohm=args.r_ca_ohm,
                insulation_mohm=args.insulation_mohm,
                rated_voltage_v=args.rated_voltage_v,
            )
            mode = "winding"
        else:  # pragma: no cover - argparse restricts valid subcommands
            return _emit_error(
                f"Unknown command: {args.command}",
                json_output=json_output,
                stderr=err,
            )
        elapsed_ms = round((time.perf_counter_ns() - t0) / 1_000_000.0, 4)

        payload = result.to_dict()
        if json_output:
            _emit_json(
                {
                    "package": "mira-solvers",
                    "version": __version__,
                    "mode": mode,
                    "elapsed_ms": elapsed_ms,
                    "result": payload,
                },
                out,
            )
        else:
            out.write(_format_single_result(payload, elapsed_ms))
        return 0
    except ValueError as exc:
        return _emit_error(str(exc), json_output=json_output, stderr=err)
