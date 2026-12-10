"""Regression tests for Ignition Jython Java-exception handling in mira_chat._cfg (#6460)."""

from __future__ import annotations

import importlib.util
import sys
import types
from pathlib import Path


CODE_PATH = (
    Path(__file__).resolve().parent.parent
    / "plc/ignition-project/NorthwindBottling/ignition/script-python/mira_chat/code.py"
)


class _FakeJavaException(BaseException):
    """Models Jython's java.lang.Exception, which does not inherit from Python Exception."""


class _FakeFileNotFoundException(_FakeJavaException):
    """Models java.io.FileNotFoundException raised on directories or unreadable files."""


def _load_mira_chat():
    spec = importlib.util.spec_from_file_location("northwind_mira_chat_test", CODE_PATH)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _install_fake_java(monkeypatch, *, file_map: dict[str, dict[str, str] | BaseException]):
    java_pkg = types.ModuleType("java")
    java_io = types.ModuleType("java.io")
    java_util = types.ModuleType("java.util")
    java_lang = types.ModuleType("java.lang")

    class _File:
        def __init__(self, path: str) -> None:
            self._path = path

        def exists(self) -> bool:
            return self._path in file_map

    class _FileInputStream:
        def __init__(self, path: str) -> None:
            entry = file_map[path]
            if isinstance(entry, BaseException):
                raise entry
            self.data = entry
            self.closed = False

        def close(self) -> None:
            self.closed = True

    class _Properties:
        def __init__(self) -> None:
            self._props: dict[str, str] = {}

        def load(self, stream: _FileInputStream) -> None:
            self._props = dict(stream.data)

        def getProperty(self, key: str, default: str = "") -> str:
            return self._props.get(key, default)

    java_pkg.__path__ = []  # type: ignore[attr-defined]
    java_io.__path__ = []  # type: ignore[attr-defined]
    java_util.__path__ = []  # type: ignore[attr-defined]
    java_lang.__path__ = []  # type: ignore[attr-defined]
    java_io.File = _File  # type: ignore[attr-defined]
    java_io.FileInputStream = _FileInputStream  # type: ignore[attr-defined]
    java_util.Properties = _Properties  # type: ignore[attr-defined]
    java_lang.Exception = _FakeJavaException  # type: ignore[attr-defined]
    java_pkg.io = java_io  # type: ignore[attr-defined]
    java_pkg.util = java_util  # type: ignore[attr-defined]
    java_pkg.lang = java_lang  # type: ignore[attr-defined]

    monkeypatch.setitem(sys.modules, "java", java_pkg)
    monkeypatch.setitem(sys.modules, "java.io", java_io)
    monkeypatch.setitem(sys.modules, "java.io.File", _File)
    monkeypatch.setitem(sys.modules, "java.io.FileInputStream", _FileInputStream)
    monkeypatch.setitem(sys.modules, "java.util", java_util)
    monkeypatch.setitem(sys.modules, "java.util.Properties", _Properties)
    monkeypatch.setitem(sys.modules, "java.lang", java_lang)


def test_cfg_falls_through_java_file_exception_to_next_properties_path(monkeypatch) -> None:
    mod = _load_mira_chat()
    first, second = mod._PROP_PATHS[0], mod._PROP_PATHS[1]
    _install_fake_java(
        monkeypatch,
        file_map={
            first: _FakeFileNotFoundException("Is a directory"),
            second: {"mira.url": "https://staging.factorylm.com/ask"},
        },
    )
    assert mod._cfg("mira.url", "fallback") == "https://staging.factorylm.com/ask"


def test_cfg_returns_default_when_all_paths_fail_with_java_exception(monkeypatch) -> None:
    mod = _load_mira_chat()
    _install_fake_java(
        monkeypatch,
        file_map={p: _FakeFileNotFoundException("unreadable") for p in mod._PROP_PATHS},
    )
    assert mod._cfg("mira.url", "fallback-default") == "fallback-default"
