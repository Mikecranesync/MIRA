"""Single offline Call 2 text replay. No app startup, providers, calls or retries.

Run with python mira-voice/replay_call2.py on the audited or patched checkout.
Extract only the decision expressions and speech formatter from trusted local
source. This tests neither state transitions nor the caller's audio.
"""

import ast
import re
from pathlib import Path
from types import SimpleNamespace

path = Path(__file__).with_name("app.py")
tree = ast.parse(path.read_text(encoding="utf-8"))
fsm, = [n for n in ast.walk(tree) if isinstance(n, ast.FunctionDef)
        and n.name == "_process_fsm_turn"]
affirm, = [n for n in fsm.body if isinstance(n, ast.Assign)
           and ast.unparse(n.targets[0]) == "is_affirm"]
intake, = [n for n in fsm.body if isinstance(n, ast.If)
           and "unreadable" in ast.unparse(n.test)]
speech = [n for n in tree.body if isinstance(n, (ast.Assign, ast.AnnAssign))
          and ast.unparse(n).startswith("_TTS_")]
speech.extend(n for n in tree.body if isinstance(n, ast.FunctionDef)
              and n.name == "format_tts_speech")
scope = {"re": re}


def run(nodes, context):
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(path), "exec"), context)


run(speech, scope)
checks = {}
for phrase, expected in [
    ("That's right.", True),
    ("That’s right!", True),
    ("Yes.", True),
    ("That's right?", False),
    ("That's right, but wrong panel.", False),
    ("That's not right.", False),
]:
    ctx = {"re": re, "text": phrase}
    run([affirm], ctx)
    checks[phrase] = ctx["is_affirm"] is expected

for phrase, expected in [
    ("I don't know. I'm brand new to this, but I'm the only one here. "
     "How would I find out that?", "nameplate"),
    ("Where is the model number?", "nameplate"),
    ("The conveyor stopped.", "What model"),
    ("Blank display.", "General guidance"),
]:
    ctx = {"re": re, "text": phrase, "pkt": SimpleNamespace(incident_symptoms=["stopped"])}
    run([intake], ctx)
    checks[phrase] = expected in ctx["base"]
    if expected == "nameplate":
        checks[phrase] &= "closed" in ctx["base"] and "outside" in ctx["base"]

for phrase, expected in [
    ("Good — with PowerFlex 525", "Good, with PowerFlex five twenty-five"),
    ("-5 V, phase-to-phase", "-5 V, phase-to-phase"),
]:
    checks[phrase] = scope["format_tts_speech"](phrase) == expected

for label, passed in checks.items():
    print("PASS" if passed else "FAIL", label)
print(sum(checks.values()), "/", len(checks))
raise SystemExit(0 if len(checks) == 12 and all(checks.values()) else 1)
