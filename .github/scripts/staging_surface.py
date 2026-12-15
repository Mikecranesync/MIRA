"""Bind the signed-out surface checks to one staging deployment. No release authority."""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import re
import subprocess
import sys
import zipfile
from collections import Counter
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urljoin, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "tools"))
from staging_receipt import verify_receipt  # noqa: E402

WEB = "https://staging.factorylm.com"
HUB = "https://app-staging.factorylm.com"
HEALTH = {"mira-web": WEB + "/api/health", "mira-hub": HUB + "/api/health/"}
PROJECTS = {"desktop-web", "mobile-phone", "tablet-landscape"}
CASES = {
    "health endpoint reports ok + valid 40-char gitSha (and matches expected SHA when pinned)",
    "unauthenticated /api/documents returns 401 (tenant gate holds)",
    "login renders visibly with zero horizontal overflow and no uncaught page errors",
    "/v3 redirects unauthenticated visitor cleanly to /login",
    "homepage renders 200 OK with zero horizontal overflow",
    "marketing health endpoint returns 200 ok",
}
SHA = re.compile("[0-9a-f]{40}")
SPEC = "tests/e2e/vv-surface-acceptance.spec.ts"
CONFIG = "playwright.vv-acceptance.config.ts"
TRUSTED_HUB = Path(__file__).resolve().parents[2] / "mira-hub"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def now():
    return datetime.now(timezone.utc)


def timestamp(value):
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    require(parsed.tzinfo is not None, "timestamp lacks timezone")
    return parsed


def digest(data):
    return hashlib.sha256(data).hexdigest()


def gh(path):
    return subprocess.check_output(
        ["gh", "api", f"repos/{os.environ['GITHUB_REPOSITORY']}/actions/{path}"], timeout=45
    )


def deployment(run_id, attempt=None):
    """Use the approved product SHA on the receipt, never the workflow source SHA."""
    require(re.fullmatch("[1-9][0-9]*", run_id), "missing staging deployment run id")
    run = json.loads(gh(f"runs/{run_id}"))
    require(
        str(run["id"]) == run_id
        and run["repository"]["full_name"].lower() == os.environ["GITHUB_REPOSITORY"].lower()
        and run["head_repository"]["id"] == run["repository"]["id"]
        and run["head_branch"] == "main"
        and run["event"] == "workflow_dispatch"
        and run["path"] == ".github/workflows/deploy-staging.yml"
        and run["status"] == "completed"
        and run["conclusion"] == "success"
        and (not attempt or str(run["run_attempt"]) == str(attempt)),
        "not a successful trusted staging deployment attempt",
    )
    # Reject a superseded receipt even when a rebuild reused the same code.
    # A newer failed/active attempt may have changed the runtime partway through.
    latest = json.loads(
        gh("workflows/deploy-staging.yml/runs?branch=main&event=workflow_dispatch&per_page=1")
    )["workflow_runs"]
    require(
        len(latest) == 1
        and latest[0]["id"] == run["id"]
        and latest[0]["run_attempt"] == run["run_attempt"]
        and latest[0]["conclusion"] == "success",
        "deployment is superseded or unsettled",
    )
    listing = json.loads(gh(f"runs/{run_id}/artifacts?per_page=100"))
    require(listing["total_count"] == len(listing["artifacts"]), "incomplete artifact inventory")
    matches = [a for a in listing["artifacts"] if a["name"].startswith("staging-receipt-")]
    require(len(matches) == 1, "missing or ambiguous staging receipt")
    art = matches[0]
    sha = art["name"].removeprefix("staging-receipt-")
    require(
        SHA.fullmatch(sha)
        and art["expired"] is False
        and 0 < art["size_in_bytes"] < 1_000_000
        and art["workflow_run"]["id"] == run["id"]
        and art["workflow_run"]["head_sha"] == run["head_sha"]
        and art["workflow_run"]["repository_id"] == run["repository"]["id"]
        and art["workflow_run"]["head_repository_id"] == run["repository"]["id"]
        and timestamp(run["run_started_at"])
        <= timestamp(art["created_at"])
        <= timestamp(run["updated_at"]),
        "invalid, stale or unrelated staging artifact",
    )
    archive = gh(f"artifacts/{int(art['id'])}/zip")
    require(art["digest"] == "sha256:" + digest(archive), "staging artifact digest mismatch")
    with zipfile.ZipFile(io.BytesIO(archive)) as z:
        require(
            z.namelist() == ["staging-receipt.json"] and z.infolist()[0].file_size < 1_000_000,
            "unexpected staging receipt contents",
        )
        receipt = json.loads(z.read("staging-receipt.json"))
    problems = verify_receipt(
        receipt,
        approved_rc_sha=sha,
        environment="staging",
        now=now(),
        max_age_hours=168,
        expected_run_id=run_id,
        expected_run_url=run["html_url"],
    )
    require(not problems, "staging receipt failed source, age or running image verification")
    built = receipt["built_at"]
    require(
        timestamp(run["run_started_at"])
        <= timestamp(built)
        <= timestamp(receipt["deployed_at"])
        <= timestamp(art["created_at"]),
        "inconsistent staging build timeline",
    )
    return dict(
        git_sha=sha,
        built_at=built,
        deploy_id=run_id,
        deploy_attempt=run["run_attempt"],
        deployed_at=receipt["deployed_at"],
        artifact_id=art["id"],
        artifact_digest=art["digest"],
    )


def probe(url):
    # Never use -L here. A redirect can land on production at the same SHA.
    raw = subprocess.check_output(
        [
            "curl",
            "-q",
            "-sS",
            "--proto",
            "=https",
            "--max-time",
            "20",
            "--max-filesize",
            "1048576",
            "--write-out",
            "\\n%{http_code} %{redirect_url}",
            url,
        ],
        timeout=25,
    )
    body, footer = raw.rsplit(b"\n", 1)
    status, _, redirect = footer.decode().partition(" ")
    return int(status), redirect, body


def identity(pin):
    seen = {}
    for service, url in HEALTH.items():
        status, redirect, body = probe(url)
        require(status == 200 and not redirect, f"{service} health check failed or redirected")
        data = json.loads(body)
        require(
            data["service"] == service
            and data["status"] == "ok"
            and data["gitSha"] == pin["git_sha"]
            and data["builtAt"] == pin["built_at"]
            and isinstance(data["version"], str)
            and data["version"].strip() not in ("", "unknown"),
            f"{service} is unhealthy or running a different deployment",
        )
        seen[service] = {key: data[key] for key in ("gitSha", "builtAt", "version")}
    require(seen["mira-web"] == seen["mira-hub"], "staging services disagree")
    return seen


def check_redirects(evidence=None):
    """Walk only published aliases on the staging Web host. Never follow an untrusted location."""
    observed = {}
    if evidence is not None:
        evidence["redirect_checks"] = observed
    for path in ("/api/health/", "/fault-sheet/"):
        alias = WEB + path
        status, redirect, _ = probe(alias)
        target = urlsplit(urljoin(alias, redirect))
        canonical = path.rstrip("/")
        safe = (
            target.scheme == "https"
            and target.netloc == urlsplit(WEB).netloc
            and target.path == canonical
            and not target.query
            and not target.fragment
        )
        item = observed[path] = {"status": status, "passed": False}
        if redirect:
            item["origin"] = (
                "staging"
                if target.scheme == "https" and target.netloc == urlsplit(WEB).netloc
                else "production"
                if target.hostname in ("factorylm.com", "app.factorylm.com")
                else "unexpected"
            )
        if status in (301, 302, 307, 308) and safe:
            # Only request the constant, independently known canonical path.
            code, next_hop, _ = probe(WEB + canonical)
            item.update(final_status=code, passed=code == 200 and not next_hop)
        elif status == 200 and not redirect:
            item["passed"] = True
    require(
        all(check["passed"] for check in observed.values()),
        "staging alias did not stay on its canonical origin and return 200",
    )
    return observed


def browser_cases(report):
    require(report["errors"] == [], "Playwright reported errors")
    expected = {(project, title) for project in PROJECTS for title in CASES}
    actual = {}
    for suite in report["suites"]:
        require(suite["file"] == SPEC, "unrelated browser file")
        for group in [suite, *suite.get("suites", [])]:
            require(group is suite or not group.get("suites"), "unexpected nested browser suite")
            require(group["file"] == SPEC, "unrelated browser group")
            for spec in group["specs"]:
                require(spec["file"] == SPEC, "unrelated browser test source")
                require(spec["tests"], "empty browser case")
                for case in spec["tests"]:
                    key = case["projectName"], spec["title"]
                    require(
                        key not in actual and case["expectedStatus"] == "passed",
                        "duplicate or disabled browser case",
                    )
                    actual[key] = (spec["ok"], case)
    require(set(actual) == expected, "missing or unrelated browser coverage")
    return actual


def check_browser(report, start, end):
    stats = report["stats"]
    began = timestamp(stats["startTime"])
    duration = stats["duration"]
    require(
        type(duration) in (float, int)
        and duration > 0
        and start <= began < began + timedelta(milliseconds=duration) <= end,
        "stale browser report",
    )
    actual = browser_cases(report)
    for ok, case in actual.values():
        require(
            ok is True and case["status"] == "expected" and len(case["results"]) == 1,
            "skipped, failed or retried browser test",
        )
        result = case["results"][0]
        ran = timestamp(result["startTime"])
        require(
            result["status"] == "passed"
            and result["retry"] == 0
            and result["errors"] == []
            and type(result["duration"]) in (float, int)
            and result["duration"] > 0
            and began <= ran < ran + timedelta(milliseconds=result["duration"]) <= end,
            "incomplete, stale or unsuccessful browser result",
        )
    require(
        stats["expected"] == len(actual)
        and all(stats[k] == 0 for k in ("skipped", "flaky", "unexpected")),
        "inconsistent browser totals",
    )
    return len(actual)


def check_mobile(report, files, start, end, discovered):
    # Parameterized tests can intentionally share names, so compare multiplicities.
    expected = Counter((Path(row["file"]).resolve(), row["name"]) for row in discovered)
    actual = Counter()
    require(report["success"] is True and files, "missing or unsuccessful mobile suite")
    require(
        start.timestamp() <= report["startTime"] / 1000 <= end.timestamp(), "stale mobile report"
    )
    seen = set()
    count = 0
    for suite in report["testResults"]:
        require(
            report["startTime"] <= suite["startTime"] <= suite["endTime"] <= end.timestamp() * 1000,
            "stale mobile suite",
        )
        name = Path(suite["name"]).resolve()
        require(
            name in files
            and name not in seen
            and suite["status"] == "passed"
            and suite["assertionResults"],
            "missing, duplicate, unrelated or failed mobile file",
        )
        seen.add(name)
        for test in suite["assertionResults"]:
            require(
                test["status"] == "passed" and test["failureMessages"] == [],
                "mobile test skipped or failed",
            )
            key = " > ".join([*test["ancestorTitles"], test["title"]])
            actual[name, key] += 1
            count += 1
    require(
        seen == files
        and actual == expected
        and report["numPassedTests"] == report["numTotalTests"] == count
        and report["numPassedTestSuites"] == report["numTotalTestSuites"] > 0
        and all(
            report[k] == 0
            for k in (
                "numFailedTests",
                "numPendingTests",
                "numTodoTests",
                "numFailedTestSuites",
                "numPendingTestSuites",
            )
        ),
        "incomplete mobile coverage",
    )
    return count


def verify_browser_sources(source):
    """An older spec can have identical case names and lack the staging origin guard."""
    hub = source / "mira-hub"
    for name in (SPEC, CONFIG):
        files = (hub / name, TRUSTED_HUB / name)
        for path in files:
            require(
                path.is_file() and not path.is_symlink() and path.stat().st_size > 0,
                "missing or invalid browser source: " + name,
            )
        require(
            files[0].read_bytes() == files[1].read_bytes(),
            "browser source differs from trusted workflow revision: " + name,
        )


def verify_reports(folder, source, start, end):
    verify_browser_sources(source)

    def git(*args):
        return subprocess.check_output(["git", "-C", source, *args], text=True).strip()

    tracked = git("ls-files", "--", "mira-mobile").splitlines()
    files = {
        (source / f).resolve() for f in tracked if re.search(r"\.(?:test|spec)\.[cm]?[jt]sx?$", f)
    }
    paths = ("mira-hub", "mira-web", "mira-mobile", "packages", "docs/contracts", ".github")
    git("diff", "--quiet", "HEAD", "--", *paths)
    extras = git("ls-files", "--others", "--exclude-standard", "--", *paths).splitlines()
    require(
        not any(re.search(r"\.[cm]?[jt]sx?$", f) for f in extras),
        "untracked application or test code in candidate",
    )
    manifest = (folder / "mobile-collected.json").read_bytes()
    collected = json.loads(manifest)
    results = {}
    for name in ("mobile", "browser"):
        raw = (folder / (name + ".json")).read_bytes()
        report = json.loads(raw)
        n = (
            check_mobile(report, files, start, end, collected)
            if name == "mobile"
            else check_browser(report, start, end)
        )
        results[name] = {"passed": n, "skipped": 0, "sha256": digest(raw)}
    results["browser"]["spec_sha256"] = digest((source / "mira-hub" / SPEC).read_bytes())
    results["browser"]["config_sha256"] = digest((source / "mira-hub" / CONFIG).read_bytes())
    results["mobile"]["inventory_sha256"] = digest(manifest)
    results["mobile"]["files"] = len(files)
    return results


def run(action, folder, source, evidence=None):
    pin = deployment(os.environ["DEPLOY_ID"], os.getenv("DEPLOY_ATTEMPT"))
    live = identity(pin)
    owner = {k: os.environ[k] for k in ("GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT", "GITHUB_SHA")}
    if action == "begin":
        folder.mkdir(parents=True, exist_ok=False)
        payload = json.dumps(
            dict(pin=pin, live=live, owner=owner, started=now().isoformat())
        ).encode()
        (folder / "start.json").write_bytes(payload)
        with open(os.environ["GITHUB_OUTPUT"], "a") as stream:
            print(f"sha={pin['git_sha']}\npin_digest={digest(payload)}", file=stream)
        print(f"Staging {pin['git_sha']} built {pin['built_at']}")
        return

    raw = (folder / "start.json").read_bytes()
    require(digest(raw) == os.environ["PIN_DIGEST"], "start evidence changed")
    first = json.loads(raw)
    require(
        first["pin"] == pin and first["live"] == live and first["owner"] == owner,
        "staging generation or workflow attempt changed",
    )
    require(
        os.environ["MOBILE_OUTCOME"] == os.environ["SURFACE_OUTCOME"] == "success",
        "missing or unsuccessful test step",
    )
    head = subprocess.check_output(["git", "-C", source, "rev-parse", "HEAD"], text=True).strip()
    require(
        head == pin["git_sha"] == os.environ["DEPLOYED_SHA"],
        "checkout differs from staged revision",
    )
    start, end = timestamp(first["started"]), now()
    require(timedelta() < end - start <= timedelta(minutes=20), "stale or reversed audit interval")
    results = verify_reports(folder, source, start, end)
    receipt = dict(
        schema="factorylm.staging-surface/2",
        environment="staging",
        authorizes=False,
        hub_url=HUB,
        web_url=WEB,
        overall="FAIL",
        surface_web_mobile_tablet="success",
        mobile_unit_suite="success",
        version=live["mira-web"]["version"],
        **pin,
        start=first["live"],
        end=live,
        started_at=first["started"],
        recorded_at=now().isoformat(),
        workflow=owner,
        verifier_sha256=digest(Path(__file__).read_bytes()),
        run_url=os.environ["RUN_URL"],
        results=results,
    )
    if evidence is not None:
        evidence.update(receipt)
        receipt = evidence
    check_redirects(receipt)
    receipt.update(overall="PASS", recorded_at=now().isoformat())
    (folder / "staging-vv-surface-receipt.json").write_text(json.dumps(receipt, indent=2) + "\n")
    print(
        f"PASS: {results['browser']['passed']} browser and {results['mobile']['passed']} mobile checks"
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("begin", "finish", "discovery", "preflight"))
    parser.add_argument("folder", type=Path)
    parser.add_argument("--source", type=Path, default=Path.cwd())
    args = parser.parse_args()
    if args.action == "preflight":
        verify_browser_sources(args.folder)
        print("Browser spec and configuration match the trusted workflow revision.")
        sys.exit(0)
    if args.action == "discovery":
        cases = browser_cases(json.loads(args.folder.read_bytes()))
        print(f"Discovered {len(cases)} browser cases. No acceptance tests executed.")
        sys.exit(0)
    evidence = {}
    try:
        run(args.action, args.folder, args.source, evidence)
    except Exception as exc:
        if args.action == "finish" and args.folder.is_dir():
            (args.folder / "staging-vv-surface-receipt.json").write_text(
                json.dumps(
                    {
                        **evidence,
                        "schema": "factorylm.staging-surface/2",
                        "environment": "staging",
                        "authorizes": False,
                        "overall": "FAIL",
                        "git_sha": os.environ.get("DEPLOYED_SHA"),
                        "run_url": os.environ.get("RUN_URL"),
                        "recorded_at": now().isoformat(),
                        "mobile_unit_suite": os.environ.get("MOBILE_OUTCOME"),
                        "surface_web_mobile_tablet": os.environ.get("SURFACE_OUTCOME"),
                        "error": str(exc) if type(exc) is ValueError else type(exc).__name__,
                    },
                    indent=2,
                )
                + "\n"
            )
        raise
