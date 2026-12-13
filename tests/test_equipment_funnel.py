import importlib.util
from pathlib import Path

import pytest

spec = importlib.util.spec_from_file_location(
    "check_equipment_funnel",
    Path(__file__).resolve().parents[1] / "tools/check_equipment_funnel.py",
)
assert spec is not None and spec.loader is not None
checker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(checker)


def captures():
    return [
        {
            "event": "guide_filter_used",
            "properties": {"tool": "parameter", "slug": "durapulse-gs4"},
        },
        {
            "event": "swap_pair_selected",
            "properties": {
                "source_slug": "durapulse-gs4",
                "target_slug": "powerflex-525",
                "match_count": 11,
            },
        },
        {
            "event": "bulletin_link_clicked",
            "properties": {
                "source_feed": "cisa_ics",
                "external_id": "ICSA-26-102-01",
                "slug": "powerflex-525",
            },
        },
        {
            "event": "guide_mira_handoff_click",
            "properties": {
                "tool": "swap",
                "slug": "durapulse-gs4-to-powerflex-525",
                "manufacturer": "Allen-Bradley",
            },
        },
    ]


def test_public_funnel_accepts_four_ordered_events():
    checker.check_funnel([{"event": "$pageview"}, *captures()])


def test_missing_or_out_of_order_event_fails():
    events = captures()
    with pytest.raises(ValueError, match="bulletin_link_clicked"):
        checker.check_funnel([*events[:2], events[3]])
    with pytest.raises(ValueError, match="guide_mira_handoff_click"):
        checker.check_funnel([*events[:2], events[3], events[2]])


@pytest.mark.parametrize(
    ("index", "field", "value", "message"),
    [
        (0, "slug", "siemens-sinamics-g120", "filtered model"),
        (1, "target_slug", "durapulse-gs4", "different models"),
        (1, "match_count", 0, "cited equivalent"),
        (2, "slug", "abb-acs580", "selected model"),
        (3, "slug", "abb-acs580-to-durapulse-gs4", "canonical swap pair"),
        (3, "tool", "parameter", "from the swap tool"),
    ],
)
def test_ordered_events_must_describe_one_cited_swap(index, field, value, message):
    events = captures()
    events[index]["properties"][field] = value
    with pytest.raises(ValueError, match=message):
        checker.check_funnel(events)


def test_reverse_selection_can_handoff_from_the_canonical_pair():
    events = captures()
    events[0]["properties"]["slug"] = "powerflex-525"
    events[1]["properties"].update(source_slug="powerflex-525", target_slug="durapulse-gs4")
    checker.check_funnel(events)


@pytest.mark.parametrize(
    ("key", "value", "message"),
    [
        ("match_count", True, "invalid match_count"),
        ("source_slug", "Personal Text", "invalid source_slug"),
        ("search_text", "Motor alarm", "unexpected properties"),
    ],
)
def test_client_event_rejects_malformed_values_or_free_text_properties(key, value, message):
    events = captures()
    events[1]["properties"][key] = value
    with pytest.raises(ValueError, match=message):
        checker.check_funnel(events)
