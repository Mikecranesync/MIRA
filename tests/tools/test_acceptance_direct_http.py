"""Loopback controls for authenticated acceptance clients using direct HTTP."""

from __future__ import annotations

import json
import subprocess
import sys
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from threading import Thread
from urllib.error import HTTPError

import pytest

QA_DIR = Path(__file__).resolve().parents[2] / "tools" / "qa"
MAKE_NOTEBOOK = QA_DIR / "make_notebook.py"


@pytest.fixture
def capture_harness(monkeypatch):
    monkeypatch.syspath_prepend(str(QA_DIR))
    from capture_acceptance import Harness

    return Harness


@contextmanager
def local_origin(reply):
    class Handler(BaseHTTPRequestHandler):
        def respond(self):
            if length := self.headers.get("content-length"):
                self.rfile.read(int(length))
            status, headers, body = reply(self.command, self.path)
            self.send_response(status)
            for name, value in headers.items():
                self.send_header(name, value)
            self.end_headers()
            self.wfile.write(body)

        do_GET = respond
        do_POST = respond

        def log_message(self, *_args):
            pass

    with HTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}"
        finally:
            server.shutdown()
            thread.join()


def create_notebook(origin):
    return subprocess.run(
        [sys.executable, str(MAKE_NOTEBOOK)],
        env={"ACCEPT_BASE": f"{origin}/", "ACCEPT_COOKIE": "fixture=synthetic"},
        check=False,
        capture_output=True,
        text=True,
        timeout=5,
    )


def test_notebook_create_accepts_direct_success():
    def created(method, path):
        assert (method, path) == ("POST", "/api/equipment-notebooks/")
        return 201, {}, b'{"notebook":{"id":"fixture-notebook"}}'

    with local_origin(created) as origin:
        result = create_notebook(origin)
    assert result.returncode == 0
    assert result.stdout.strip() == "notebook=fixture-notebook"


@pytest.mark.parametrize(
    "operation", ["create", "post", "coverage", "reconcile", "diagnostics", "diagnostic-detail"]
)
def test_clients_refuse_redirects_without_contacting_the_second_listener(operation, capture_harness):
    destination_requests = []
    first_requests = []
    attempt_path = "/api/equipment-notebooks/fixture/chat/"

    def destination(method, path):
        destination_requests.append((method, path))
        return 200, {}, b"{}"

    with local_origin(destination) as other:

        def moved(method, path):
            first_requests.append((method, path))
            if operation == "diagnostic-detail" and "/turns/diagnostics/" in path:
                return 200, {}, b'{"turns":[{"traceId":"synthetic-trace","turnId":"fixture-turn"}]}'
            return 302, {"Location": f"{other}/result"}, b""

        with local_origin(moved) as origin:
            if operation == "create":
                result = create_notebook(origin)
                assert result.returncode == 1
                assert "HTTP Error 302" in result.stderr
                assert result.stdout == ""
                assert first_requests == [("POST", "/api/equipment-notebooks/")]
            else:
                harness = capture_harness(origin, "", "fixture")
                with pytest.raises(HTTPError) as blocked:
                    if operation == "post":
                        harness.chat(
                            harness.register("fixture", "direct response"), "Synthetic fixture"
                        )
                    elif operation == "coverage":
                        harness.coverage()
                    elif operation == "reconcile":
                        harness.reconcile()
                    else:
                        harness.diagnostics_for("synthetic-trace")
                assert blocked.value.code == 302
                if operation == "diagnostic-detail":
                    assert len(first_requests) == 2
                    assert first_requests[1] == (
                        "GET",
                        "/api/equipment-notebooks/fixture/turns/fixture-turn/diagnostics/",
                    )
                else:
                    assert len(first_requests) == 1
                if operation == "post":
                    assert first_requests == [("POST", attempt_path)]
    assert destination_requests == []


def test_capture_keeps_direct_response_and_reconciliation(capture_harness):
    turn_id = "fixture-turn"
    trace_id = "fixture-trace"

    def direct(method, path):
        if method == "POST":
            return 200, {"x-mira-trace-id": trace_id}, b'data: {"kind":"content"}\n\n'
        if "coverage" in path:
            return (
                200,
                {},
                json.dumps(
                    {
                        "attempts": [
                            {"client_request_id": attempt.client_request_id, "accepted": True}
                        ],
                        "reconciliation": {"lost_starts": 0},
                    }
                ).encode(),
            )
        if f"/turns/{turn_id}/diagnostics/" in path:
            return 200, {}, b'{"environment":"fixture"}'
        return 200, {}, json.dumps({"turns": [{"traceId": trace_id, "turnId": turn_id}]}).encode()

    with local_origin(direct) as origin:
        harness = capture_harness(origin, "", "fixture")
        attempt = harness.register("direct", "arrives at the original origin")
        assert harness.chat(attempt, "Synthetic fixture")
        assert attempt.http_status == 200
        assert attempt.trace_id == trace_id
        assert attempt.stream_frames == ["content"]
        harness.reconcile()
        assert attempt.accepted is True
        assert harness.coverage()["reconciliation"] == {"lost_starts": 0}
        assert harness.diagnostics_for(trace_id) == {"environment": "fixture"}
