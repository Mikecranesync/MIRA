"""Clean launcher for the hardened MIRA Voice FastAPI server."""

from __future__ import annotations

import argparse
import importlib.util
import sys
from pathlib import Path


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8096)
    args = ap.parse_args()

    # Pure-Python uvicorn resides in Homebrew python3.12 site-packages on CHARLIE
    py312_site = "/opt/homebrew/lib/python3.12/site-packages"
    if py312_site not in sys.path:
        sys.path.append(py312_site)
    import uvicorn

    root = Path(__file__).resolve().parent
    if str(root.parent) not in sys.path:
        sys.path.insert(0, str(root.parent))

    def _load(name: str, file_path: Path):
        spec = importlib.util.spec_from_file_location(name, file_path)
        assert spec and spec.loader
        mod = importlib.util.module_from_spec(spec)
        sys.modules[name] = mod
        spec.loader.exec_module(mod)
        return mod

    pkg = _load("mira_voice", root / "__init__.py")
    pkg.__path__ = [str(root)]
    _load("mira_voice.normalizer", root / "normalizer.py")
    _load("mira_voice.session_store", root / "session_store.py")
    _load("mira_voice.safety_layer", root / "safety_layer.py")
    _load("mira_voice.intelligence", root / "intelligence.py")
    app_mod = _load("mira_voice.app", root / "app.py")

    uvicorn.run(app_mod.create_app(), host=args.host, port=args.port, log_level="info")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
