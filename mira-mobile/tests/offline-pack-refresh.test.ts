import { beforeEach, expect, it, vi } from "vitest";

const prefs = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn() }));
const sqlite = vi.hoisted(() => ({
  copyFromAssets: vi.fn(),
  createConnection: vi.fn(),
  closeConnection: vi.fn(),
  open: vi.fn(),
  query: vi.fn(),
}));

vi.mock("@capacitor/core", () => ({ Capacitor: { getPlatform: () => "android" } }));
vi.mock("@capacitor/preferences", () => ({ Preferences: prefs }));
vi.mock("@capacitor-community/sqlite", () => ({
  CapacitorSQLite: {},
  SQLiteConnection: class {
    copyFromAssets = sqlite.copyFromAssets;
    createConnection = sqlite.createConnection;
    closeConnection = sqlite.closeConnection;
  },
}));

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  prefs.get.mockResolvedValue({ value: null });
  prefs.set.mockResolvedValue(undefined);
  sqlite.copyFromAssets.mockResolvedValue(undefined);
  sqlite.createConnection.mockResolvedValue({ open: sqlite.open, query: sqlite.query });
  sqlite.closeConnection.mockResolvedValue(undefined);
  sqlite.open.mockResolvedValue(undefined);
  sqlite.query.mockResolvedValue({ values: [] });
});

it.each([
  ["unversioned", null],
  ["older", "4b6ec4de9e2f220fd869fb622b52371794a43744d984eb9fd1fbe7c77cf918cd"],
])("replaces an %s cached pack once, even for concurrent first lookups", async (_label, installedHash) => {
  const { searchBundledPack, OFFLINE_PACK_SHA256 } = await import("../src/offline/pack-search");
  prefs.get.mockResolvedValue({ value: installedHash });
  await Promise.all([searchBundledPack("Micro820 0x0001"), searchBundledPack("PowerFlex 40 F2")]);

  expect(sqlite.copyFromAssets).toHaveBeenCalledExactlyOnceWith(true);
  expect(prefs.set).toHaveBeenCalledExactlyOnceWith({
    key: "flm.public-offline-pack.sha256.v1", value: OFFLINE_PACK_SHA256,
  });
  expect(sqlite.query).toHaveBeenCalledTimes(2);
});

it("keeps the current public pack on a cold relaunch", async () => {
  const { searchBundledPack, OFFLINE_PACK_SHA256 } = await import("../src/offline/pack-search");
  prefs.get.mockResolvedValue({ value: OFFLINE_PACK_SHA256 });

  await searchBundledPack("SINAMICS V20 F2");

  expect(sqlite.copyFromAssets).toHaveBeenCalledExactlyOnceWith(false);
  expect(prefs.set).not.toHaveBeenCalled();
});

it("retries an update that could not open the database before recording the revision", async () => {
  const { searchBundledPack } = await import("../src/offline/pack-search");
  sqlite.open.mockRejectedValueOnce(new Error("incomplete copy"));

  await expect(searchBundledPack("SINAMICS V20 F2")).rejects.toThrow("incomplete copy");
  expect(prefs.set).not.toHaveBeenCalled();
  expect(sqlite.closeConnection).toHaveBeenCalledExactlyOnceWith("mira_offline_packs", true);

  await searchBundledPack("SINAMICS V20 F2");
  expect(sqlite.copyFromAssets.mock.calls).toEqual([[true], [true]]);
  expect(prefs.set).toHaveBeenCalledOnce();
});
