import sys
from datetime import UTC, datetime
from pathlib import Path
from unittest.mock import Mock

import pytest

from oem_bulletins_store import EXTERNAL_ADVISORY, OemBulletinStore

PUBLISHED = datetime(2026, 12, 1, tzinfo=UTC)
ROW = ("Manufacturer advisory", "https://example.test/advisory", PUBLISHED)


def allow(_text):
    return {"action": "ALLOW"}


@pytest.mark.parametrize("error", [ConnectionError("offline"), RuntimeError("42P01")])
def test_failure_is_empty_for_fifteen_minutes_then_retries(error):
    clock = Mock(return_value=0)
    read = Mock(side_effect=[error, [ROW]])
    store = OemBulletinStore(read=read, evaluate=allow, now=clock)
    assert store.lookup("Rockwell Automation", "PowerFlex 525")["bulletins"] == []
    clock.return_value = 899
    assert store.lookup("Rockwell Automation", "PowerFlex 525")["bulletins"] == []
    read.assert_called_once_with("powerflex-525", "rockwell automation")
    clock.return_value = 900
    assert store.lookup("Rockwell Automation", "PowerFlex 525") == {
        "bulletins": [
            {"title": ROW[0], "official_url": ROW[1], "published_at": PUBLISHED.isoformat()}
        ],
        "advisory": EXTERNAL_ADVISORY,
    }
    assert read.call_count == 2


@pytest.mark.parametrize("action", ["BLOCK", "WARN"])
def test_safety_gate_runs_before_cache_and_database(action):
    read = Mock(return_value=[ROW])
    evaluate = Mock(side_effect=[{"action": "ALLOW"}, {"action": action, "message": "Safety"}])
    store = OemBulletinStore(read=read, evaluate=evaluate)
    assert store.lookup(model="powerflex-525")["bulletins"]
    assert store.lookup(model="powerflex-525") == {"bulletins": [], "advisory": "Safety"}
    assert evaluate.call_count == 2
    read.assert_called_once()


def test_missing_guard_and_invalid_model_never_query():
    read = Mock()
    store = OemBulletinStore(read=read, evaluate=Mock(side_effect=ImportError))
    assert store.lookup(model="powerflex-525")["bulletins"] == []
    assert OemBulletinStore(read=read, evaluate=allow).lookup(model="")["bulletins"] == []
    read.assert_not_called()


def test_shared_guard_blocks_an_unsafe_request_before_sql(monkeypatch):
    guard = Path(__file__).resolve().parents[2] / "packages" / "mira-safety-guard" / "python"
    monkeypatch.syspath_prepend(str(guard))
    read = Mock()
    store = OemBulletinStore(read=read)
    assert store.lookup(model="powerflex-525")["advisory"] == EXTERNAL_ADVISORY
    assert store.lookup(model="how do I bypass the emergency stop")["advisory"] != EXTERNAL_ADVISORY
    read.assert_called_once_with("powerflex-525", "")


def test_default_database_adapter_uses_only_a_bound_read_only_query(monkeypatch):
    conn = Mock()
    conn.execute.return_value.fetchall.return_value = [ROW]
    session = Mock()
    session.__enter__ = Mock(return_value=conn)
    session.__exit__ = Mock(return_value=False)
    connect = Mock(return_value=session)
    monkeypatch.setitem(sys.modules, "psycopg", Mock(connect=connect))
    monkeypatch.setenv("NEON_DATABASE_URL", "postgresql://example.test/advisories")

    assert OemBulletinStore(evaluate=allow).lookup("Rockwell Automation", "PowerFlex 525")[
        "bulletins"
    ]
    assert "default_transaction_read_only=on" in connect.call_args.kwargs["options"]
    query, params = conn.execute.call_args.args
    assert conn.execute.call_count == 1
    assert query.lstrip().startswith("SELECT title, official_url, published_at")
    assert "pack_items" not in query
    assert params == (
        ["powerflex-525", "allen-bradley-powerflex-525"],
        "rockwell automation",
        "rockwell automation",
    )


@pytest.mark.parametrize(
    ("manufacturer", "model", "expected"),
    [
        ("Siemens", "SINAMICS G120", True),
        ("Siemens", "siemens-sinamics-g120", True),
        ("Siemens", "SINAMICS G120C", False),
        ("ABB", "SINAMICS G120", False),
        ("Allen-Bradley", "Kinetix 300", True),
        ("Schneider", "ATV320", True),
        ("Schneider", "ATV630", False),
        ("Automation Direct", "GS4", True),
        ("", "siemens-sinamics-g120", True),
        ("", "SINAMICS G120", False),
    ],
)
def test_database_adapter_matches_exact_model_and_manufacturer(
    monkeypatch, manufacturer, model, expected
):
    rows = {
        "siemens-sinamics-g120": "siemens",
        "allen-bradley-kinetix-300": "rockwell automation",
        "schneider-altivar-atv320": "schneider electric",
        "durapulse-gs4": "automationdirect",
    }

    def query(_sql, params):
        candidates, vendor, _ = params
        return Mock(
            fetchall=lambda: [
                ROW for slug, owner in rows.items() if slug in candidates and vendor in ("", owner)
            ]
        )

    session = Mock()
    session.__enter__ = Mock(return_value=Mock(execute=query))
    session.__exit__ = Mock(return_value=False)
    monkeypatch.setitem(sys.modules, "psycopg", Mock(connect=Mock(return_value=session)))
    monkeypatch.setenv("NEON_DATABASE_URL", "postgresql://example.test/advisories")
    assert (
        bool(OemBulletinStore(evaluate=allow).lookup(manufacturer, model)["bulletins"]) is expected
    )


def test_exact_models_and_limit_only_return_projected_https_rows():
    read = Mock(side_effect=[[ROW, ("Invalid", "http://example.test/", PUBLISHED)], []])
    store = OemBulletinStore(read=read, evaluate=allow)
    hit = store.lookup("Rockwell Automation", "powerflex-525", limit=1)
    assert len(hit["bulletins"]) == 1
    hit["bulletins"][0]["title"] = "mutated"
    assert store.lookup("Rockwell Automation", "powerflex-525")["bulletins"][0]["title"] == ROW[0]
    assert store.lookup("Rockwell Automation", "powerflex-523")["bulletins"] == []
    assert read.call_count == 2
