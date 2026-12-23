import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/demo-auth", () => ({ sessionOrDemo: vi.fn() }));
vi.mock("@/lib/tenant-context", () => ({ withTenantContext: vi.fn() }));

import { GET as getSignalEvents } from "../route";
import { GET as getSignalHistory } from "../../signal-history/route";
import { sessionOrDemo } from "@/lib/demo-auth";
import { withTenantContext } from "@/lib/tenant-context";

const ID = "00000000-0000-0000-0000-000000001001";
const TENANT = "00000000-0000-0000-0000-000000000099";
const ctx = { userId: "u_1", tenantId: TENANT, email: "x@y", role: "owner" };
const params = Promise.resolve({ id: ID });
const UNS_PATH = "enterprise.garage.demo_cell.cv_101";

type QueryCall = { sql: string; values: unknown[] };

function mockClient(
  handlers: Array<[RegExp, { rows: unknown[] } | (() => { rows: unknown[] })]>,
) {
  const calls: QueryCall[] = [];
  return {
    calls,
    query: vi.fn(async (sql: string, values: unknown[] = []) => {
      calls.push({ sql, values });
      for (const [re, res] of handlers) {
        if (re.test(sql)) return typeof res === "function" ? res() : res;
      }
      return { rows: [] };
    }),
  };
}

function wire(client: { query: ReturnType<typeof vi.fn> }) {
  vi.mocked(withTenantContext).mockImplementation(
    ((_t: string, fn: (c: unknown) => unknown) => fn(client)) as never,
  );
}

const KG_HIT: [RegExp, { rows: unknown[] }] = [
  /FROM kg_entities/,
  { rows: [{ uns_path: UNS_PATH }] },
];

beforeEach(() => {
  vi.clearAllMocks();
  process.env.NEON_DATABASE_URL = "postgres://test";
  vi.mocked(sessionOrDemo).mockResolvedValue(ctx as never);
});

describe("GET /api/assets/[id]/signal-events", () => {
  it("returns 503 when NEON_DATABASE_URL is not configured", async () => {
    delete process.env.NEON_DATABASE_URL;
    const res = await getSignalEvents(
      new Request("http://t/api/assets/1/signal-events"),
      { params },
    );
    expect(res.status).toBe(503);
  });

  it("returns empty timeline when asset has no UNS path", async () => {
    wire(mockClient([[/FROM kg_entities/, { rows: [] }]]));
    const res = await getSignalEvents(
      new Request("http://t/api/assets/1/signal-events?window_minutes=2000"),
      { params },
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      asset_id: ID,
      uns_path: null,
      window_minutes: 1440,
      include_booleans: true,
      events: [],
      transitions: [],
      tag_freshness: {},
    });
  });

  it("returns canonical boolean + numeric transitions, evaluated freshness, poll_interval_ms, and provenance", async () => {
    const nowIso = new Date().toISOString();
    const tenSecAgoIso = new Date(Date.now() - 10_000).toISOString();
    const staleIso = new Date(Date.now() - 5 * 60_000).toISOString();

    const eventRows = [
      {
        event_id: "e1",
        tag_path: "[default]CV101/Run",
        uns_path: UNS_PATH,
        value: "false",
        value_type: "bool",
        quality: "good",
        source_system: "ignition",
        simulated: false,
        event_timestamp: tenSecAgoIso,
        ingested_at: tenSecAgoIso,
        metadata: { poll_interval_ms: 250 },
      },
      {
        event_id: "e2",
        tag_path: "[default]CV101/Run",
        uns_path: UNS_PATH,
        value: "true",
        value_type: "bool",
        quality: "good",
        source_system: "ignition",
        simulated: false,
        event_timestamp: nowIso,
        ingested_at: nowIso,
        metadata: { poll_interval_ms: 250 },
      },
      {
        event_id: "e3",
        tag_path: "[default]CV101/vfd_dc_bus",
        uns_path: UNS_PATH,
        value: "3200",
        value_type: "int",
        quality: "good",
        source_system: "plc_bridge",
        simulated: false,
        event_timestamp: staleIso,
        ingested_at: staleIso,
        metadata: {},
      },
      {
        event_id: "e4",
        tag_path: "[default]CV101/vfd_dc_bus",
        uns_path: UNS_PATH,
        value: "3250",
        value_type: "int",
        quality: "good",
        source_system: "plc_bridge",
        simulated: false,
        event_timestamp: staleIso,
        ingested_at: staleIso,
        metadata: {},
      },
    ];

    const cacheRows = [
      {
        plc_tag: "[default]CV101/Run",
        latest_quality: "good",
        last_seen_at: nowIso,
        simulated: false,
        source_system: "ignition",
        expected_freshness_seconds: 60,
        properties: { poll_interval_ms: 250 },
      },
      {
        plc_tag: "[default]CV101/vfd_dc_bus",
        latest_quality: "good", // DB says good, but silent-stop 5m ago -> must be stale!
        last_seen_at: staleIso,
        simulated: false,
        source_system: "plc_bridge",
        expected_freshness_seconds: 60,
        properties: { poll_interval_ms: 1000 },
      },
    ];

    const client = mockClient([
      KG_HIT,
      [/FROM tag_events/, { rows: eventRows }],
      [/FROM live_signal_cache/, { rows: cacheRows }],
    ]);
    wire(client);

    const res = await getSignalEvents(
      new Request(
        "http://t/api/assets/1/signal-events?window_minutes=15&include_booleans=1",
      ),
      { params },
    );
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.events).toHaveLength(4);
    expect(body.transitions).toHaveLength(2);
    expect(body.transitions[0]).toMatchObject({
      tag_path: "[default]CV101/Run",
      transition: "rising_edge",
      from_value: false,
      to_value: true,
      poll_interval_ms: 250,
      source_system: "ignition",
      simulated: false,
      freshness_status: "live",
    });
    expect(body.transitions[1]).toMatchObject({
      tag_path: "[default]CV101/vfd_dc_bus",
      transition: "value_changed",
      from_value: 320,
      to_value: 325,
      poll_interval_ms: 1000,
      freshness_status: "stale",
    });
    expect(body.tag_freshness["[default]CV101/Run"].freshness_status).toBe("live");
    expect(body.tag_freshness["[default]CV101/vfd_dc_bus"].freshness_status).toBe(
      "stale",
    );
  });

  it("excludes boolean events when include_booleans=0", async () => {
    const client = mockClient([
      KG_HIT,
      [/FROM tag_events/, { rows: [] }],
      [/FROM live_signal_cache/, { rows: [] }],
    ]);
    wire(client);

    const res = await getSignalEvents(
      new Request(
        "http://t/api/assets/1/signal-events?window_minutes=30&include_booleans=0",
      ),
      { params },
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.include_booleans).toBe(false);
    expect(body.window_minutes).toBe(30);

    const tagEventsCall = client.calls.find((c) => /FROM tag_events/.test(c.sql));
    expect(tagEventsCall).toBeDefined();
    expect(tagEventsCall!.sql).toContain("interval '30 minutes'");
    expect(tagEventsCall!.sql).not.toContain("'bool'");
  });
});

describe("GET /api/assets/[id]/signal-history opt-in extensions", () => {
  it("returns boolean_events alongside series when include_booleans=1 and clamps window_minutes", async () => {
    const nowIso = new Date().toISOString();
    const client = mockClient([
      KG_HIT,
      [
        /value_type IN \('int', 'float'\)/,
        {
          rows: [{ tag_path: "[default]MIRA_IOCheck/VFD/vfd_dc_bus", t: 100, v: 3200 }],
        },
      ],
      [
        /value_type = 'bool'/,
        {
          rows: [
            {
              event_id: "b1",
              tag_path: "[default]CV101/EStop",
              uns_path: UNS_PATH,
              value: "true",
              value_type: "bool",
              quality: "good",
              source_system: "ignition",
              simulated: false,
              event_timestamp: nowIso,
              ingested_at: nowIso,
              metadata: { poll_interval_ms: 500 },
            },
          ],
        },
      ],
    ]);
    wire(client);

    const res = await getSignalHistory(
      new Request("http://t/api/assets/1/signal-history?include_booleans=1&window_minutes=99999"),
      { params },
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.series["[default]MIRA_IOCheck/VFD/vfd_dc_bus"]).toEqual([
      { t: 100, v: 320 },
    ]);
    expect(body.boolean_events).toHaveLength(1);
    expect(body.boolean_events[0]).toMatchObject({
      tag_path: "[default]CV101/EStop",
      bool_value: true,
      poll_interval_ms: 500,
      freshness_status: "live",
    });

    const numCall = client.calls.find((c) => /value_type IN \('int', 'float'\)/.test(c.sql));
    expect(numCall!.sql).toContain("interval '1440 minutes'");
  });
});
