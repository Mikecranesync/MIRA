// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { api, native, preferenceStore } = vi.hoisted(() => ({
  api: {
    getMe: vi.fn(),
    signIn: vi.fn(),
    listNotebooks: vi.fn(),
    createNotebook: vi.fn(),
    getNotebookDetail: vi.fn(),
    askNotebook: vi.fn(),
  },
  native: { getStatus: vi.fn() },
  preferenceStore: new Map<string, string>(),
}));

vi.mock("@capacitor/core", async (importOriginal) => {
  const core = await importOriginal<typeof import("@capacitor/core")>();
  return {
    ...core,
    Capacitor: { ...core.Capacitor, getPlatform: () => "android", isNativePlatform: () => true },
    registerPlugin: (name: string, implementations?: Parameters<typeof core.registerPlugin>[1]) =>
      name === "OfflineConnectivity" ? native : core.registerPlugin(name, implementations),
  };
});
vi.mock("@capacitor/app", () => ({
  App: {
    addListener: vi.fn(async () => ({ remove: vi.fn() })),
    minimizeApp: vi.fn(async () => undefined),
  },
}));
vi.mock("@capacitor/preferences", () => ({
  Preferences: {
    get: vi.fn(async ({ key }: { key: string }) => ({ value: preferenceStore.get(key) ?? null })),
    set: vi.fn(async ({ key, value }: { key: string; value: string }) => { preferenceStore.set(key, value); }),
    remove: vi.fn(async ({ key }: { key: string }) => { preferenceStore.delete(key); }),
    keys: vi.fn(async () => ({ keys: Array.from(preferenceStore.keys()) })),
  },
}));
vi.mock("../src/api/resources", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/api/resources")>(),
  ...api,
}));
vi.mock("../src/api/manual-search-status", () => ({
  fetchManualSearchStatus: vi.fn(async () => null),
}));
vi.mock("../src/offline/pack-search", () => ({
  searchBundledPack: vi.fn(async () => ({
    kind: "lookup",
    items: [{
      doc_id: "powerflex_40",
      series: "PowerFlex 40",
      kind: "fault",
      code: "F2",
      title: "Auxiliary Input",
      printed_page: null,
      pdf_page: null,
      provenance_tier: "shipped_pack",
      trust_tier: "shipped_mira_pack",
    }],
  })),
}));

import App from "../src/App";
import { ApiError } from "../src/api/client";
import { fetchManualSearchStatus } from "../src/api/manual-search-status";
import { Preferences } from "@capacitor/preferences";

const account = {
  id: "user-1", tenantId: "tenant-1", email: "tech@example.com",
  name: "Technician", role: "technician", capabilities: [],
};
const general = {
  id: "general", displayName: "General", manufacturer: null, model: null, equipmentType: null,
  identityStatus: "unknown", nodeId: "node", sourceCount: 0, createdAt: null, asset: null, threads: [],
};

beforeEach(() => {
  vi.resetAllMocks();
  preferenceStore.clear();
  // The physical S9 FE reported true in Airplane Mode with no default network.
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  native.getStatus.mockResolvedValue({ connected: true });
  api.getMe.mockResolvedValue(null);
  api.listNotebooks.mockResolvedValue([general]);
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  for (const method of ["scrollTo", "scrollIntoView"] as const) {
    if (!Element.prototype[method]) {
      Object.defineProperty(Element.prototype, method, { configurable: true, value: () => {} });
    }
  }
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mount() {
  return render(<App onBundleReady={() => undefined} />);
}

async function ask(container: HTMLElement) {
  const chat = within(container);
  fireEvent.change(await chat.findByRole("textbox", { name: "Ask MIRA" }), {
    target: { value: "PowerFlex 40 F2" },
  });
  fireEvent.click(chat.getByRole("button", { name: "Send" }));
  expect(await chat.findByText("Auxiliary Input")).toBeTruthy();
}

it("opens the public pack chat on first launch with no default Android network", async () => {
  native.getStatus.mockResolvedValue({ connected: false });
  mount();
  await ask(await screen.findByTestId("offline-chat"));
  expect(api.getMe).not.toHaveBeenCalled();
  expect(api.signIn).not.toHaveBeenCalled();
  expect(api.listNotebooks).not.toHaveBeenCalled();

  native.getStatus.mockResolvedValue({ connected: true });
  fireEvent.click(screen.getByRole("button", { name: "Open navigation" }));
  fireEvent.click(await screen.findByRole("button", { name: "Sign in" }));
  expect(await screen.findByRole("button", { name: "Use Offline Manuals & Safety" })).toBeTruthy();
});

it("offers offline manuals from sign-in when the native connection check is unavailable", async () => {
  native.getStatus.mockRejectedValue(new Error("Bridge unavailable"));
  mount();
  expect(await screen.findByRole("button", { name: "Sign in" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Use Offline Manuals & Safety" }));
  await ask(await screen.findByTestId("offline-chat"));
  expect(api.signIn).not.toHaveBeenCalled();
  expect(api.listNotebooks).not.toHaveBeenCalled();
});

it("recovers the saved session when exiting the cold-start offline chat after reconnect", async () => {
  native.getStatus.mockResolvedValue({ connected: false });
  api.getMe.mockResolvedValue(account);
  mount();
  expect(await screen.findByTestId("offline-chat")).toBeTruthy();
  expect(api.getMe).not.toHaveBeenCalled();

  native.getStatus.mockResolvedValue({ connected: true });
  fireEvent.click(screen.getByRole("button", { name: "Open navigation" }));
  fireEvent.click(await screen.findByRole("button", { name: "Sign in" }));
  expect(await screen.findByTestId("unified-home")).toBeTruthy();
  expect(api.getMe).toHaveBeenCalledOnce();
  expect(api.signIn).not.toHaveBeenCalled();
});

it("leaves a new password attempt in control if the deferred saved session arrives late", async () => {
  native.getStatus.mockResolvedValue({ connected: false });
  let restoreSavedSession!: (value: typeof account) => void;
  let failPasswordAttempt!: (reason: Error) => void;
  api.getMe.mockImplementationOnce(() => new Promise((resolve) => { restoreSavedSession = resolve; }));
  api.signIn.mockImplementationOnce(() => new Promise((_resolve, reject) => { failPasswordAttempt = reject; }));
  const app = mount();
  await screen.findByTestId("offline-chat");

  native.getStatus.mockResolvedValue({ connected: true });
  fireEvent.click(screen.getByRole("button", { name: "Open navigation" }));
  fireEvent.click(await screen.findByRole("button", { name: "Sign in" }));
  await waitFor(() => expect(api.getMe).toHaveBeenCalledOnce());
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "next@example.com" } });
  fireEvent.change(app.container.querySelector('input[type="password"]')!, { target: { value: "test-password" } });
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
  await waitFor(() => expect(api.signIn).toHaveBeenCalledOnce());

  await act(async () => restoreSavedSession(account));
  expect(screen.queryByTestId("unified-home")).toBeNull();
  expect(api.listNotebooks).not.toHaveBeenCalled();
  await act(async () => failPasswordAttempt(new Error("sign-in failed")));
});

it("answers a signed-in Home send locally even when the WebView still reports online", async () => {
  api.getMe.mockResolvedValue(account);
  mount();
  const home = await screen.findByTestId("unified-home");
  expect(fetchManualSearchStatus).not.toHaveBeenCalled();
  native.getStatus.mockResolvedValue({ connected: false });
  await ask(home);
  expect(api.createNotebook).not.toHaveBeenCalled();
  expect(api.getNotebookDetail).not.toHaveBeenCalled();
  expect(api.askNotebook).not.toHaveBeenCalled();
  expect(fetchManualSearchStatus).not.toHaveBeenCalled();
});

it("answers on Home when General project creation fails with a transport error", async () => {
  api.getMe.mockResolvedValue(account);
  api.listNotebooks.mockResolvedValue([]);
  api.createNotebook.mockRejectedValue(new ApiError("network", null, "host unreachable"));
  mount();
  await ask(await screen.findByTestId("unified-home"));
  expect(api.createNotebook).toHaveBeenCalledOnce();
  expect(api.askNotebook).not.toHaveBeenCalled();
});

it("answers the queued Home question if the existing General notebook fails to load", async () => {
  api.getMe.mockResolvedValue(account);
  api.getNotebookDetail.mockRejectedValue(new ApiError("network", null, "host unreachable"));
  const getPreference = vi.mocked(Preferences.get);
  const readPreference = getPreference.getMockImplementation()!;
  const lastThreadKey = "flm.unified.thread.v1.general";
  let finishRestore!: (value: { value: string | null }) => void;
  const lastThread = new Promise<{ value: string | null }>((resolve) => { finishRestore = resolve; });
  getPreference.mockImplementation((options) =>
    options.key === lastThreadKey ? lastThread : readPreference(options),
  );
  mount();
  await waitFor(() => expect(getPreference).toHaveBeenCalledWith({ key: lastThreadKey }));
  expect(screen.queryByTestId("unified-home")).toBeNull();
  await act(async () => { finishRestore({ value: null }); });
  const home = within(await screen.findByTestId("unified-home"));
  fireEvent.change(home.getByRole("textbox", { name: "Ask MIRA" }), { target: { value: "PowerFlex 40 F2" } });
  fireEvent.click(home.getByRole("button", { name: "Send" }));
  const offline = within(await screen.findByTestId("offline-chat"));
  expect(await offline.findByText("Auxiliary Input")).toBeTruthy();
  expect(offline.getAllByText("Auxiliary Input")).toHaveLength(1);
  expect(api.askNotebook).not.toHaveBeenCalled();
  expect(fetchManualSearchStatus).not.toHaveBeenCalledWith("home", expect.anything());
});

it("cold relaunches a previously authenticated install into public packs while offline", async () => {
  api.getMe.mockResolvedValue(account);
  const online = mount();
  await screen.findByTestId("unified-home");
  preferenceStore.set("flm.cookiejar.v1", '{"session-cookie":"synthetic-session"}');
  online.unmount();
  api.getMe.mockClear();
  api.listNotebooks.mockClear();
  native.getStatus.mockResolvedValue({ connected: false });

  mount();
  await ask(await screen.findByTestId("offline-chat"));
  expect(api.getMe).not.toHaveBeenCalled();
  expect(api.signIn).not.toHaveBeenCalled();
  expect(api.listNotebooks).not.toHaveBeenCalled();
  expect(preferenceStore.has("flm.cookiejar.v1")).toBe(true);
});
