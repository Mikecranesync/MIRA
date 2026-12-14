"""FastAPI + SSE server for the FactoryLM Cortex Intelligence Arena.

Binds by default to Tailscale dev interface ``100.70.49.126:8787`` (configurable
via ``--host``/``--port`` or ``CORTEX_HOST``/``CORTEX_PORT``). Serves the
vanilla HTML/CSS/JS Arena UI from ``cortex/ui/`` at ``/``.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import threading
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from cortex.engine.orchestrator import CortexOrchestrator

DEFAULT_HOST = "100.70.49.126"
DEFAULT_PORT = 8787
UI_DIR = Path(__file__).resolve().parents[1] / "ui"


class ArenaOptions(BaseModel):
    use_kg: bool = True
    use_memory: bool = True
    use_solver: bool = True
    use_verifier: bool = True
    max_iterations: int = Field(default=2, ge=1, le=3)


class ArenaRequest(BaseModel):
    query: str = Field(..., min_length=1)
    modes: list[str] = Field(default_factory=lambda: ["raw", "rag", "cortex", "flagship"])
    model: str | None = None
    asset_id: str | None = None
    include_sim_context: bool = False
    options: ArenaOptions = Field(default_factory=ArenaOptions)


class SimActionRequest(BaseModel):
    action: str = Field(..., description="reset|load|advance|step|set_conditions|inject_fault")
    scenario_id: str | None = None
    ticks: int = Field(default=1, ge=1, le=100)
    overrides: dict[str, Any] | None = None
    conditions: dict[str, Any] | None = None
    asset_id: str | None = None
    fault_code: str | None = None
    severity: str = "high"
    details: str = ""


class SimGradeRequest(BaseModel):
    answer: str | None = None
    answer_text: str | None = None


class MemoryRecordRequest(BaseModel):
    asset_id: str = Field(..., min_length=1)
    fault_code: str = ""
    resolution: str = Field(..., min_length=1)
    uns_path: str = ""
    symptom: str = ""
    verified: bool = True
    confidence: float = Field(default=1.0, ge=0.0, le=1.0)
    source: str = "operator"


def _load_plant_bridge() -> Any | None:
    try:
        from cortex.sim import plant_bridge  # type: ignore[import-not-found]

        return plant_bridge
    except Exception:
        return None


def _load_scorecards_module() -> Any | None:
    try:
        from cortex.bench import scorecards  # type: ignore[import-not-found]

        return scorecards
    except Exception:
        return None


def _format_sse(event: str, payload: dict[str, Any]) -> str:
    data = json.dumps(payload, ensure_ascii=False, default=str)
    return f"event: {event}\ndata: {data}\n\n"


def create_app(orchestrator: CortexOrchestrator | None = None) -> FastAPI:
    """Create the FactoryLM Cortex FastAPI application."""
    orch = orchestrator or CortexOrchestrator()

    app = FastAPI(
        title="FactoryLM Cortex Intelligence Arena",
        version="0.1.0",
        description="Neuro-symbolic small-model intelligence engine ($0 local inference).",
    )
    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_credentials=False,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @app.get("/api/health")
    def api_health() -> dict[str, Any]:
        return orch.health_info()

    def _resolve_sim_context(include_sim_context: bool) -> dict[str, Any] | None:
        if not include_sim_context:
            return None
        bridge = _load_plant_bridge()
        if bridge is None:
            return None
        try:
            return bridge.get_plant_snapshot()
        except Exception:
            return None

    @app.post("/api/arena/run")
    def api_arena_run(req: ArenaRequest) -> dict[str, Any]:
        sim_ctx = _resolve_sim_context(req.include_sim_context)
        try:
            return orch.run_arena(
                query=req.query,
                modes=req.modes,
                model=req.model,
                asset_id=req.asset_id,
                sim_context=sim_ctx,
                options=req.options.model_dump(),
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post("/api/arena/stream")
    async def api_arena_stream(req: ArenaRequest) -> StreamingResponse:
        sim_ctx = _resolve_sim_context(req.include_sim_context)
        loop = asyncio.get_running_loop()
        queue: asyncio.Queue[tuple[str, dict[str, Any]] | None] = asyncio.Queue()

        def _callback(event_type: str, payload: dict[str, Any]) -> None:
            loop.call_soon_threadsafe(queue.put_nowait, (event_type, payload))

        def _worker() -> None:
            try:
                orch.run_arena(
                    query=req.query,
                    modes=req.modes,
                    model=req.model,
                    asset_id=req.asset_id,
                    sim_context=sim_ctx,
                    options=req.options.model_dump(),
                    event_callback=_callback,
                )
            except Exception as exc:
                loop.call_soon_threadsafe(
                    queue.put_nowait,
                    ("done", {"ok": False, "error": str(exc), "total_latency_ms": 0}),
                )
            finally:
                loop.call_soon_threadsafe(queue.put_nowait, None)

        thread = threading.Thread(target=_worker, daemon=True)
        thread.start()

        async def _event_generator():
            while True:
                item = await queue.get()
                if item is None:
                    break
                ev_type, payload = item
                yield _format_sse(ev_type, payload)

        return StreamingResponse(
            _event_generator(),
            media_type="text/event-stream",
            headers={
                "Cache-Control": "no-cache",
                "Connection": "keep-alive",
                "X-Accel-Buffering": "no",
            },
        )

    @app.get("/api/sim/scenarios")
    def api_sim_scenarios() -> dict[str, Any]:
        bridge = _load_plant_bridge()
        if bridge is None:
            return {"scenarios": [], "available": False}
        return {"scenarios": bridge.list_scenarios(), "available": True}

    @app.get("/api/sim/state")
    def api_sim_state() -> dict[str, Any]:
        bridge = _load_plant_bridge()
        if bridge is None:
            return {
                "available": False,
                "tick": 0,
                "scenario_id": None,
                "packml": {},
                "operating_conditions": {},
                "alarms": [],
                "assets": [],
                "topology": {"nodes": [], "edges": []},
            }
        return bridge.get_plant_snapshot()

    @app.post("/api/sim/action")
    def api_sim_action(req: SimActionRequest) -> dict[str, Any]:
        bridge = _load_plant_bridge()
        if bridge is None:
            raise HTTPException(status_code=503, detail="Simulated plant bridge not available")
        act = req.action.strip().lower()
        try:
            if act == "reset":
                return bridge.reset_plant()
            if act == "load":
                if not req.scenario_id:
                    raise HTTPException(status_code=400, detail="scenario_id is required for load")
                return bridge.load_scenario(req.scenario_id)
            if act in ("advance", "step"):
                return bridge.step_ticks(req.ticks)
            if act in ("set_conditions", "conditions"):
                overrides = req.overrides or req.conditions or {}
                return bridge.set_operating_conditions(overrides)
            if act in ("inject_fault", "fault"):
                if not req.asset_id or not req.fault_code:
                    raise HTTPException(
                        status_code=400,
                        detail="asset_id and fault_code are required for inject_fault",
                    )
                return bridge.inject_fault(
                    req.asset_id,
                    req.fault_code,
                    severity=req.severity,
                    details=req.details,
                )
        except HTTPException:
            raise
        except Exception as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        raise HTTPException(status_code=400, detail=f"Unsupported sim action: {req.action!r}")

    @app.post("/api/sim/grade")
    def api_sim_grade(req: SimGradeRequest) -> dict[str, Any]:
        bridge = _load_plant_bridge()
        if bridge is None:
            return {
                "available": False,
                "score": 0,
                "details": "Simulated plant bridge not available",
            }
        text = (req.answer or req.answer_text or "").strip()
        if not text:
            raise HTTPException(status_code=400, detail="answer text is required")
        return bridge.grade_diagnosis(text)

    @app.get("/api/memory")
    def api_memory_list(limit: int = Query(default=50, ge=1, le=200)) -> dict[str, Any]:
        return {"episodes": orch.memory.list_episodes(limit=limit)}

    @app.post("/api/memory/record")
    def api_memory_record(req: MemoryRecordRequest) -> dict[str, Any]:
        try:
            return orch.memory.record(
                asset_id=req.asset_id,
                fault_code=req.fault_code,
                resolution=req.resolution,
                uns_path=req.uns_path,
                symptom=req.symptom,
                verified=req.verified,
                confidence=req.confidence,
                source=req.source,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.get("/api/bench/scorecards")
    def api_bench_scorecards() -> dict[str, Any]:
        mod = _load_scorecards_module()
        if mod is None:
            return {
                "reference_models": [],
                "local_runs": [],
                "ablation_summary": None,
                "compute_receipt": {
                    "track2_ceiling_cu": 20.0,
                    "track2_prior_cu": 8.85,
                    "cortex_mission_cu": 0.0,
                    "local_inference_cost_usd": 0.0,
                },
                "holdout_policy": "sealed_never_exposed",
            }
        return mod.get_benchmark_payload()

    # Serve static UI at / if cortex/ui/ exists
    if UI_DIR.is_dir():

        @app.get("/", include_in_schema=False)
        def serve_index() -> Any:
            index_file = UI_DIR / "index.html"
            if index_file.is_file():
                return FileResponse(index_file)
            return JSONResponse(
                {"status": "ok", "message": "Cortex API running (UI index.html not found)"}
            )

        app.mount("/", StaticFiles(directory=str(UI_DIR), html=True), name="cortex-ui")
    else:

        @app.get("/", include_in_schema=False)
        def serve_root_fallback() -> dict[str, str]:
            return {"status": "ok", "service": "factorylm-cortex"}

    return app


app = create_app()


def main() -> None:
    """CLI entry point to launch the FactoryLM Cortex Arena server."""
    import uvicorn

    parser = argparse.ArgumentParser(description="Run FactoryLM Cortex Intelligence Arena server")
    parser.add_argument("--host", default=os.environ.get("CORTEX_HOST", DEFAULT_HOST))
    parser.add_argument(
        "--port", type=int, default=int(os.environ.get("CORTEX_PORT", str(DEFAULT_PORT)))
    )
    parser.add_argument("--reload", action="store_true", default=False)
    args = parser.parse_args()

    uvicorn.run(
        "cortex.engine.server:app" if args.reload else app,
        host=args.host,
        port=args.port,
        reload=args.reload,
    )


if __name__ == "__main__":
    main()
