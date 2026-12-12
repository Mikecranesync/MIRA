---
name: print-eval-email-loop
description: Use when running a public OEM electrical print through MIRA's REAL Telegram print-translator production path to grade it and email one standalone report — the internet-print evaluation loop (tools/internet_print_test/runner.py). Triggers on "run the print email loop", "test a print", "run this diagram through the real path", "grade a print", "email me a print report", "run the next corpus case", or evaluating print-interpretation quality on a new drawing. One case at a time; the deterministic grader owns import safety, never the prose. Use this even when the user just names a manufacturer print and says "see how MIRA does with it".
# Manual-only: spends paid inference and emails a report (Codex review #6154 F4; owner rule: ask Mike before spending or sending outside). Never auto-invoke.
disable-model-invocation: true
---

> ⚠️ **Spends money and sends email** (Codex review #6154 F4). Run only when a person asks. Before any paid interpret or send, state the dollar budget and the named recipient and get a yes. A request that only says "grade this print" means `--dry-run` only.

# print-eval-email-loop

Run ONE public OEM electrical print through the **real** MIRA Telegram print-translator (the same code a technician hits), grade it, and email exactly one report. This is an **orchestration** skill — it drives `tools/internet_print_test/runner.py`; it is **not** a grader and holds no scoring logic.

## Why this exists

> **Good prose does not imply a trustworthy graph.**

The Schneider ATV340 run read fluently and scored 81/B from the LLM judge — while its structured graph invented terminal names (`DQ1`→`DO1`), mis-wired RS422, and merged frame variants. A useful explanation can still carry a machine artifact that would corrupt a wiring map, machine pack, or KG on import. So every case gets two separate verdicts — **quality tier** (useful to a tech?) and **import verdict** (safe to auto-import?) — and the deterministic grader owns the import verdict. Full contract: `docs/plans/2026-07-13-print-eval-gold-standard.md` (extends `printsense/PATH_TO_A.md`).

## Skill boundary — what this skill must NEVER contain

The value of a repeatable loop is that the *bar* lives in one place. Do not embed here: scoring thresholds, label grammar, truth data, manufacturer-specific rules, or benchmark expected values. Grading goes through the stable grader interface / `runner.py`. If you're tempted to add a "for Schneider, expect DQ1" rule here, that belongs in the case's `rubric.json`, not the skill.

## The loop (one case at a time)

1. **Pick the case.** A `test_id` from `tools/internet_print_test/sources.json`, or a new `--source-url` / `--local-file`. For the corpus queue + what's already run, see the durable spec §6.
2. **Verify the page BEFORE spending an interpret.** A paid interpret is ~90–250 s and real money — don't burn it on a cover/TOC page. Preview with `--dry-run --test-id <id>` (validates + plans, no download/submit/email), and eyeball that the selected `--page` is the actual schematic. Always pass `--dry-run` explicitly for a preview: dry-run is the default only when NO selector flag is given, and any of `--test-id`, `--source-url`, `--local-file`, `--count`, `--category`, `--regrade` or `--send-email` makes it run, with a paid interpret. Several corpus `page` values needed correcting this way; page choice is load-bearing (a Siemens case moved 110→127 to hit the real wiring).
3. **Run through the REAL production path** (see command below). PDFs are **not** interpreted in prod — the runner renders the selected page to PNG (PyMuPDF) and submits via the **photo** path, exactly what a technician gets by photographing a print. `--telegram-production-path` pre-flights the real bot import and **exits 2** if it can't load, so you can never accidentally grade a mock.
4. **Grade.** The runner produces the deterministic grade (import safety) and, unless `--no-judge`, the qualitative LLM judge. The deterministic verdict is authoritative — a qualitative judge may explain a failure but never clears it.
5. **Email exactly one report** (`--send-email`). One case = one email. An ungraded result is **HELD**, never sent — a report must always carry a score/tier/verdict.
6. **Confirm the send, then classify.** Success is the line `email send: {'sent': True, 'status': 200, 'id': ...}` in `internet_print_tests/<id>/run.log` — not "it probably sent". Then classify any failure and map it to the `PATH_TO_A` product backlog (Phase 0/2/3); rerun only after a relevant fix, never to manufacture a better number.

## Canonical command

```
doppler run -p factorylm -c stg -- python3 tools/internet_print_test/runner.py \
  --telegram-production-path --test-id <id> --send-email --recipient <approved-address>
```

Always pass `--recipient` with the exact address the person approved. Without it the runner falls back to `MORNING_REPORT_EMAIL`, and with that unset to an address hard-coded in `mailer.py`; never rely on either. If no address was approved, or the approved address differs from the one in the command, stop before sending.

A regrade is zero-spend only for one explicit case whose folder already holds its saved response: `--regrade --no-judge` plus that case's selector, without `--send-email`. `--test-id` matches corpus entries only. For a local-file case pass the same `--local-file <path>` (its ID comes from the file name); for a direct-URL case pass the same `--source-url <url>`. A selector that matches nothing exits with "no sources selected". Check the saved files in the runner's effective results root: `$PRINT_TESTS_ROOT/<id>/` when `PRINT_TESTS_ROOT` is set, otherwise `internet_print_tests/<id>/`. That folder must hold `source.json`, `telegram_response.json` and `tested_page.png`. A regrade also rewrites `judge_1.json`, the report and the case's index row in place, so run it against a scratch copy: copy the case folder into an empty scratch directory, set `PRINT_TESTS_ROOT` to that directory, and regrade there; the original evidence stays untouched. The runner does not enforce any of this: without a case selector, or with the response missing, it fetches and interprets afresh, which spends. A fresh interpretation or a cloud-judged regrade needs the person's spending approval first.

Interprets take minutes — **run it in the background** and confirm via `run.log`, don't block on it.

**Flags:** `--dry-run` (default only when no selector flag is given — no download/submit/email) · `--test-id <id[,id]>` · `--category <c>` · `--count <n>` · `--source-url <url>` · `--local-file <path>` · `--page <i>` (default 0) · `--dpi <n>` (default 200) · `--caption <text>` · `--regrade` (re-judge saved artifacts; a case with no saved `telegram_response.json` is interpreted afresh, which spends, so check it exists first and stop if it does not; the judge itself is a paid cloud call unless `--no-judge` is also passed) · `--resume` (skip cases already having `telegram_response.json`) · `--send-email` · `--recipient <addr>` (default from `MORNING_REPORT_EMAIL`) · `--no-judge` (offline) · `--telegram-production-path` (require the real handler) · `--allow-degraded-ocr` (do not use for grading; without it the runner exits 2 when the Tesseract OCR floor is missing).

## Caption gate — use a passing phrase verbatim

The production caption gate is `print_translator.is_print_question()` (signal-based, `mira-bots/shared/print_translator.py`). The runner default `--caption 'Explain this print.'` passes. If a caption is declined, use one of these verified phrases verbatim:

- `Explain this print.`
- `Explain this circuit.`
- `What devices and I/O are wired in this print?`
- `Describe the theory of operation.`
- `How does this work?`

## Safety & secrets (already enforced — respect, don't reimplement)

`safety.py` fails **closed**: robots.txt (disallow → drop, e.g. Yaskawa V1000), a content-sniffed MIME allowlist `{pdf,jpeg,png,webp,tiff}`, a 60 MB cap, 30 s timeout, 3 s/host politeness, and archive/executable magic rejection. Only public, robots-permitted manufacturer documents. Secrets come from **Doppler `factorylm/stg`** (`OPENAI_API_KEY` for the default interpreter, since `PRINT_VISION_PROVIDER` defaults to `openai` with `anthropic` or `together` optional; plus `RESEND_API_KEY`, `RESEND_FROM`, `MORNING_REPORT_EMAIL`) — never printed, never committed; every reported response is secret-redacted.

## Artifacts (immutable per run) — `internet_print_tests/<id>/`

`source.json` · `sha256.txt` · `tested_page.png` (gitignored) · `telegram_request.json` · `telegram_response.json` · `telegram_response.txt` (**LF-locked** by `.gitattributes` — don't "fix" its line endings) · `extraction.json` (the graph) · `deterministic_grade.json` · `judge_1.json` (+ `judge_2.json` only on a hard-fail escalation) · `report.md`/`report.html` · `run.log` · `email_manifest.json`. Preserve failures and prior attempts — never overwrite or delete a bad run.

## Done-when

The case ran against the real production path, `run.log` shows the `email send: {'sent': True …}` line (or an explicit `dry_run`/`HELD`/`failed` state), artifacts are intact and byte-faithful, and any failure is classified and linked to a `PATH_TO_A` backlog item. Evidence before assertion — confirm the send line; don't claim "emailed" from memory.

## What NOT to do

- ❌ Spend a paid interpret before eyeballing the page (use `--dry-run` first).
- ❌ Send more than one email per case, or retry a failed send into duplicates.
- ❌ Email an ungraded result (it must be HELD).
- ❌ Add scoring thresholds, label grammar, truth data, or manufacturer rules to this skill — that's the grader/`rubric.json`.
- ❌ Use an unverified caption without checking it passes the gate (start from the list above).
- ❌ Swap a source just because it scored badly — replace only for access/robots/corruption/wrong-page reasons, and record why.

## Status

The runner + real production path + email + safety are live (merged via #2674). The **deterministic grader wiring** (two-axis verdict, `deterministic_grade.json`, grader-before-judge) lands across PRs 2/4 of the durable spec; until then the runner's grade comes from the LLM judge alone. Cross-refs: `docs/plans/2026-07-13-print-eval-gold-standard.md`, `printsense/PATH_TO_A.md`, `tools/internet_print_test/PLAN.md`.
