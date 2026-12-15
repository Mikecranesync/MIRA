"""Offline negative controls for the staging surface verifier. No live acceptance credit."""

import io
import json
import os
import subprocess
import tempfile
import unittest
import zipfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

import staging_surface as gate

START = datetime(2026, 12, 14, tzinfo=timezone.utc)
END = START + timedelta(minutes=3)
SHA = "a" * 40
PIN = {"git_sha": SHA, "built_at": START.isoformat()}


def browser():
    return {
        "stats": dict(
            startTime=START.isoformat(),
            duration=10000,
            expected=18,
            skipped=0,
            flaky=0,
            unexpected=0,
        ),
        "errors": [],
        "suites": [
            {
                "file": gate.SPEC,
                "specs": [
                    {
                        "title": title,
                        "file": gate.SPEC,
                        "ok": True,
                        "tests": [
                            {
                                "projectName": project,
                                "status": "expected",
                                "expectedStatus": "passed",
                                "results": [
                                    dict(
                                        status="passed",
                                        retry=0,
                                        duration=100,
                                        errors=[],
                                        startTime=START.isoformat(),
                                    )
                                ],
                            }
                        ],
                    }
                    for title in sorted(gate.CASES)
                    for project in sorted(gate.PROJECTS)
                ],
            }
        ],
    }


MOBILE_CASES = [dict(name="test example", file="native.test.mjs")]


def mobile():
    ms = int(START.timestamp() * 1000)
    return dict(
        success=True,
        startTime=ms,
        numTotalTests=1,
        numPassedTests=1,
        numFailedTests=0,
        numPendingTests=0,
        numTodoTests=0,
        numPassedTestSuites=1,
        numTotalTestSuites=1,
        numFailedTestSuites=0,
        numPendingTestSuites=0,
        testResults=[
            dict(
                name="native.test.mjs",
                status="passed",
                startTime=ms,
                endTime=ms + 10,
                assertionResults=[
                    dict(
                        status="passed", failureMessages=[], ancestorTitles=[], title="test example"
                    )
                ],
            )
        ],
    )


class SurfaceTest(unittest.TestCase):
    def setUp(self):
        # Synthetic fixture messages must never appear as acceptance output.
        output = patch.object(gate, "print", create=True)
        output.start()
        self.addCleanup(output.stop)

    def test_complete_matrix(self):
        self.assertEqual(gate.check_browser(browser(), START, END), 18)
        self.assertEqual(
            gate.check_mobile(
                mobile(), {Path("native.test.mjs").resolve()}, START, END, MOBILE_CASES
            ),
            1,
        )

    def test_missing_marketing_duplicate_wrong_target_and_unrelated_tests(self):
        for mutation in (
            "hub_only",
            "duplicate",
            "wrong_project",
            "wrong_file",
            "wrong_test",
            "expected_fail",
        ):
            with self.subTest(mutation):
                report = browser()
                suite = report["suites"][0]
                spec = suite["specs"][0]
                if mutation == "hub_only":
                    suite["specs"] = [
                        s
                        for s in suite["specs"]
                        if not s["title"].startswith(("homepage", "marketing"))
                    ]
                elif mutation == "duplicate":
                    suite["specs"][1] = spec
                elif mutation == "wrong_project":
                    spec["tests"][0]["projectName"] = "other"
                elif mutation == "wrong_file":
                    suite["file"] = "unrelated.spec.ts"
                elif mutation == "wrong_test":
                    spec["title"] = "mock success"
                else:
                    spec["tests"][0]["expectedStatus"] = "failed"
                with self.assertRaises(ValueError):
                    gate.check_browser(report, START, END)

    def test_green_totals_cannot_hide_skips_retries_failures_or_stale_rows(self):
        for mutation in (
            "skipped",
            "failed",
            "timedOut",
            "empty",
            "retry",
            "stale",
            "future",
            "wrong_spec",
            "zero_duration",
            "unfinished",
            "error",
        ):
            with self.subTest(mutation):
                report = browser()
                rows = report["suites"][0]["specs"][0]["tests"][0]["results"]
                if mutation == "empty":
                    rows.clear()
                elif mutation == "retry":
                    rows.append(dict(rows[0], retry=1))
                elif mutation in ("stale", "future"):
                    rows[0]["startTime"] = (
                        START + timedelta(days=-1 if mutation == "stale" else 1)
                    ).isoformat()
                elif mutation == "wrong_spec":
                    report["suites"][0]["specs"][0]["file"] = "unrelated.spec.ts"
                elif mutation == "zero_duration":
                    rows[0]["duration"] = 0
                elif mutation == "unfinished":
                    rows[0]["duration"] = 10**6
                elif mutation == "error":
                    report["errors"] = [{"message": "unhandled"}]
                else:
                    rows[0]["status"] = mutation
                with self.assertRaises(ValueError):
                    gate.check_browser(report, START, END)

    def test_mobile_must_cover_real_files_and_each_assertion(self):
        for mutation in (
            "partial",
            "skipped",
            "empty",
            "duplicate",
            "stale",
            "miscount",
            "todo",
            "broken",
        ):
            with self.subTest(mutation):
                report = mobile()
                suite = report["testResults"][0]
                files = {Path(suite["name"]).resolve()}
                if mutation == "partial":
                    files.add(Path("second.test.ts").resolve())
                elif mutation == "skipped":
                    suite["assertionResults"][0]["status"] = "pending"
                elif mutation == "empty":
                    suite["assertionResults"].clear()
                elif mutation == "duplicate":
                    report["testResults"].append(suite)
                elif mutation == "stale":
                    suite["startTime"] -= 1000
                elif mutation == "miscount":
                    report["numPassedTests"] = 2
                elif mutation == "todo":
                    report["numTodoTests"] = 1
                else:
                    report["success"] = False
                with self.assertRaises(ValueError):
                    gate.check_mobile(report, files, START, END, MOBILE_CASES)

    def test_mobile_passing_totals_cannot_substitute_different_or_missing_cases(self):
        files = {Path("native.test.mjs").resolve()}
        for inventory in ([], [dict(name="other test", file="native.test.mjs")], MOBILE_CASES * 2):
            with self.subTest(inventory), self.assertRaises(ValueError):
                gate.check_mobile(mobile(), files, START, END, inventory)

    def test_both_identities_and_build_times_must_match(self):
        for change in (
            {},
            {"gitSha": SHA[:7]},
            {"gitSha": "b" * 40},
            {"builtAt": END.isoformat()},
            {"service": "mira-hub"},
            {"status": "degraded"},
            {"version": "3.2.2"},
        ):

            def read(url):
                service = "mira-web" if url.startswith(gate.WEB) else "mira-hub"
                body = dict(
                    gitSha=SHA,
                    builtAt=PIN["built_at"],
                    version="3.2.1",
                    service=service,
                    status="ok",
                )
                if service == "mira-web":
                    body.update(change)
                return 200, "", json.dumps(body)

            with self.subTest(change), patch.object(gate, "probe", read):
                if change:
                    with self.assertRaises(ValueError):
                        gate.identity(PIN)
                else:
                    self.assertEqual(set(gate.identity(PIN)), set(gate.HEALTH))

    def test_no_off_origin_redirect_even_at_same_sha(self):
        for target in (
            "https://factorylm.com/api/health",
            "//app.factorylm.com/",
            "http://staging.factorylm.com/",
            "https://staging.factorylm.com:8443/",
        ):
            with (
                patch.object(gate, "probe", return_value=(301, target, b"")),
                self.assertRaises(ValueError),
            ):
                gate.check_redirects()
        canonical = [
            (308, "/api/health", b""),
            (200, "", b""),
            (301, "/fault-sheet", b""),
            (200, "", b""),
        ]
        with patch.object(gate, "probe", side_effect=canonical):
            self.assertTrue(all(t["passed"] for t in gate.check_redirects().values()))
        for status in (301, 404, 503):
            evidence = {}
            with (
                patch.object(gate, "probe", return_value=(status, "", b"")) as mock_probe,
                self.assertRaises(ValueError),
            ):
                gate.check_redirects(evidence)
            self.assertEqual(mock_probe.call_count, 2)
            self.assertFalse(any(t["passed"] for t in evidence["redirect_checks"].values()))
        with (
            patch.object(
                gate,
                "probe",
                side_effect=[canonical[0], (301, "https://factorylm.com/", b""), *canonical[2:]],
            ) as mock_probe,
            self.assertRaises(ValueError),
        ):
            gate.check_redirects()
        self.assertEqual(mock_probe.call_count, 4)

    def test_trigger_and_archive_binding(self):
        repo = {"id": 123, "full_name": "example/repo"}
        run = dict(
            id=11,
            run_attempt=2,
            event="workflow_dispatch",
            head_branch="main",
            head_sha=SHA,
            head_repository=repo,
            repository=repo,
            path=".github/workflows/deploy-staging.yml",
            status="completed",
            conclusion="success",
            html_url="https://example.invalid/11",
            run_started_at=START.isoformat(),
            updated_at=END.isoformat(),
        )
        images = {name: "sha256:" + "b" * 64 for name in gate.HEALTH}
        receipt = dict(
            schema="factorylm.deploy-receipt/1",
            approved_rc_sha=SHA,
            environment="staging",
            built_at=START.isoformat(),
            deployed_at=END.isoformat(),
            run_id="11",
            run_url=run["html_url"],
            target={"host": "staging", "compose": "staging.yml"},
            built_images=images,
            running_images=images,
            runtime={s: SHA for s in images},
        )
        for mutation in (
            "valid",
            "missing",
            "digest",
            "attempt",
            "path",
            "failed",
            "images",
            "superseded",
            "head",
            "cross_repo",
            "stale",
            "sha",
        ):
            with self.subTest(mutation):
                buf = io.BytesIO()
                with zipfile.ZipFile(buf, "w") as z:
                    item = receipt if mutation != "images" else dict(receipt, running_images={})
                    z.writestr("staging-receipt.json", json.dumps(item))
                data = buf.getvalue()
                art = dict(
                    id=3,
                    name="staging-receipt-" + (SHA[:8] if mutation == "sha" else SHA),
                    created_at=END.isoformat(),
                    digest="sha256:" + gate.digest(data),
                    size_in_bytes=len(data),
                    expired=False,
                    workflow_run={
                        "id": 11,
                        "head_sha": "d" * 40 if mutation == "head" else SHA,
                        "repository_id": 123,
                        "head_repository_id": 456 if mutation == "cross_repo" else 123,
                    },
                )
                actual = dict(run)
                if mutation == "path":
                    actual["path"] = "other.yml"
                if mutation == "failed":
                    actual["conclusion"] = "failure"
                items = [] if mutation == "missing" else [art]
                replies = [
                    json.dumps(actual),
                    json.dumps(
                        {"workflow_runs": [dict(actual, id=22 if mutation == "superseded" else 11)]}
                    ),
                    json.dumps(dict(total_count=len(items), artifacts=items)),
                    b"other" if mutation == "digest" else data,
                ]
                with (
                    patch.dict(os.environ, GITHUB_REPOSITORY=repo["full_name"]),
                    patch.object(gate, "gh", side_effect=replies),
                    patch.object(
                        gate,
                        "now",
                        return_value=END + timedelta(days=8 if mutation == "stale" else 0),
                    ),
                ):
                    if mutation == "valid":
                        self.assertEqual(gate.deployment("11", "2")["git_sha"], SHA)
                    else:
                        with self.assertRaises(ValueError):
                            gate.deployment("11", "1" if mutation == "attempt" else "2")

    def test_browser_preflight_blocks_an_older_spec_or_different_configuration(self):
        with tempfile.TemporaryDirectory() as td:
            source = Path(td)
            for name in (gate.SPEC, gate.CONFIG):
                path = source / "mira-hub" / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes((gate.TRUSTED_HUB / name).read_bytes())
            gate.verify_browser_sources(source)
            for name in (gate.SPEC, gate.CONFIG):
                path = source / "mira-hub" / name
                trusted = gate.TRUSTED_HUB / name
                with self.subTest(name=name):
                    path.write_bytes(trusted.read_bytes() + b"// previous revision")
                    with self.assertRaisesRegex(ValueError, "differs"):
                        gate.verify_browser_sources(source)
                    path.unlink()
                    with self.assertRaisesRegex(ValueError, "missing"):
                        gate.verify_browser_sources(source)
                    path.symlink_to(trusted)
                    with self.assertRaisesRegex(ValueError, "invalid"):
                        gate.verify_browser_sources(source)
                    path.unlink()
                    path.write_bytes(trusted.read_bytes())
            gate.verify_browser_sources(source)

    def test_full_offline_receipt_is_bounded_by_checkout_and_both_observations(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            source = root / "candidate"
            source.mkdir()

            def git(*args):
                return subprocess.check_output(
                    [
                        "git",
                        "-C",
                        source,
                        "-c",
                        "core.hooksPath=/dev/null",
                        "-c",
                        "commit.gpgsign=false",
                        *args,
                    ],
                    text=True,
                ).strip()

            git("init", "-q")
            (source / "mira-mobile").mkdir()
            (source / "mira-mobile/native.test.mjs").write_text("// offline fixture only")
            for name in (gate.SPEC, gate.CONFIG):
                path = source / "mira-hub" / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes((gate.TRUSTED_HUB / name).read_bytes())
            git("add", ".")
            git(
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.invalid",
                "commit",
                "-qm",
                "offline fixture",
            )
            sha = git("rev-parse", "HEAD")
            pin = dict(PIN, git_sha=sha)
            live = {
                name: dict(gitSha=sha, version="3.2.1", builtAt=pin["built_at"])
                for name in gate.HEALTH
            }
            folder = root / "fresh"
            with (
                patch.dict(
                    os.environ,
                    GITHUB_OUTPUT=str(root / "output"),
                    GITHUB_RUN_ID="1",
                    GITHUB_RUN_ATTEMPT="1",
                    GITHUB_SHA=SHA,
                    DEPLOY_ID="2",
                    MOBILE_OUTCOME="success",
                    SURFACE_OUTCOME="success",
                    DEPLOYED_SHA=sha,
                    RUN_URL="https://example.invalid/fixture",
                ),
                patch.object(gate, "deployment", return_value=pin),
                patch.object(gate, "identity", return_value=live),
                patch.object(gate, "probe", return_value=(200, "", b"")),
                patch.object(gate, "now", return_value=START) as clock,
            ):
                gate.run("begin", folder, source)
                clock.return_value = END
                test_path = str((source / "mira-mobile/native.test.mjs").resolve())
                collected = [dict(name="test example", file=test_path)]
                report = mobile()
                report["testResults"][0]["name"] = test_path
                for artifact, payload in [
                    ("mobile-collected", collected),
                    ("mobile", report),
                    ("browser", browser()),
                ]:
                    (folder / (artifact + ".json")).write_text(json.dumps(payload))
                os.environ["PIN_DIGEST"] = gate.digest((folder / "start.json").read_bytes())
                gate.run("finish", folder, source)
                rec = json.loads((folder / "staging-vv-surface-receipt.json").read_bytes())
                self.assertEqual(rec["overall"], "PASS")
                self.assertIs(rec["authorizes"], False)
                self.assertEqual(rec["git_sha"], sha)
                self.assertEqual(rec["results"]["browser"]["passed"], 18)
                self.assertEqual(rec["results"]["mobile"]["passed"], 1)
                with (
                    patch.dict(os.environ, DEPLOYED_SHA="b" * 40),
                    self.assertRaisesRegex(ValueError, "checkout"),
                ):
                    gate.run("finish", folder, source)
                with (
                    patch.dict(os.environ, PIN_DIGEST="0" * 64),
                    self.assertRaisesRegex(ValueError, "changed"),
                ):
                    gate.run("finish", folder, source)
                with (
                    patch.object(gate, "identity", return_value={}),
                    self.assertRaisesRegex(ValueError, "generation"),
                ):
                    gate.run("finish", folder, source)
                (source / "mira-mobile/not-listed.test.ts").write_text("// other")
                with self.assertRaisesRegex(ValueError, "untracked"):
                    gate.run("finish", folder, source)

    def test_stale_state_never_crosses_attempts(self):
        with tempfile.TemporaryDirectory() as td:
            dest = Path(td) / "results"
            out = Path(td) / "outputs"
            with (
                patch.object(gate, "deployment", return_value=PIN),
                patch.object(gate, "identity", return_value={}),
                patch.dict(
                    os.environ,
                    GITHUB_OUTPUT=str(out),
                    GITHUB_RUN_ID="1",
                    GITHUB_RUN_ATTEMPT="1",
                    GITHUB_SHA=SHA,
                    DEPLOY_ID="2",
                ),
            ):
                gate.run("begin", dest, Path(td))
                with self.assertRaises(FileExistsError):
                    gate.run("begin", dest, Path(td))
                pin_hash = gate.digest((dest / "start.json").read_bytes())
                with patch.dict(os.environ, PIN_DIGEST=pin_hash, GITHUB_RUN_ATTEMPT="2"):
                    with self.assertRaisesRegex(ValueError, "attempt changed"):
                        gate.run("finish", dest, Path(td))
                with patch.dict(
                    os.environ,
                    PIN_DIGEST=pin_hash,
                    MOBILE_OUTCOME="skipped",
                    SURFACE_OUTCOME="success",
                ):
                    with self.assertRaisesRegex(ValueError, "test step"):
                        gate.run("finish", dest, Path(td))


if __name__ == "__main__":
    unittest.main()
