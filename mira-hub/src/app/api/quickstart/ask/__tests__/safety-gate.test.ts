/**
 * #3876 — the public stranger route flags a safety-keyword match with a
 * hazard banner above the answer, exactly as the asset, node, notebook and
 * hub/ask chat routes do (security-boundaries.md). It no longer hard-stops
 * (OWNER DECISION 2026-09-27, Mike: "no answer blocking, just safety
 * flags") — retrieval and the provider still run, and the flag directive
 * rides the prompt via `X-Safety-Flag` (not `X-Safety-Stop`). The
 * classifier's educational carve-out keeps the questions this route exists
 * for answering.
 */
import { Children, isValidElement, type FormEvent, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ManualChunk } from "@/lib/manual-rag";

let ipCounter = 0;
vi.mock("next/headers", () => ({
  headers: vi.fn(async () => new Headers({ "x-forwarded-for": `203.0.113.${(ipCounter++ % 250) + 1}` })),
}));

const tenant = vi.hoisted(() => ({
  withTenantContext: vi.fn(async (_t: string, fn: (c: unknown) => Promise<unknown>) => fn({})),
}));
vi.mock("@/lib/tenant-context", () => tenant);

const cascade = vi.hoisted(() => ({ cascadeComplete: vi.fn() }));
vi.mock("@/lib/llm/cascade", () => cascade);

const rag = vi.hoisted(() => ({ retrieveManualChunks: vi.fn(async () => [] as ManualChunk[]) }));
vi.mock("@/lib/manual-rag", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/manual-rag")>()),
  retrieveManualChunks: rag.retrieveManualChunks,
}));

import { POST } from "@/app/api/quickstart/ask/route";
import QuickstartPage from "@/app/quickstart/page";

const usePageState = vi.hoisted(() => vi.fn<(initial: unknown) => [unknown, (value: unknown) => void]>());
vi.mock("react", async (importActual) => ({
  ...(await importActual<typeof import("react")>()),
  useState: usePageState,
  useEffect: vi.fn(),
}));

type Submit = (event: Pick<FormEvent, "preventDefault">) => Promise<void>;

function quickstartSubmit(node: ReactNode): Submit | undefined {
  if (!isValidElement<{ children?: ReactNode; "data-testid"?: string; onSubmit?: Submit }>(node)) return;
  if (node.props["data-testid"] === "quickstart-form") return node.props.onSubmit;
  for (const child of Children.toArray(node.props.children)) {
    const submit = quickstartSubmit(child);
    if (submit) return submit;
  }
}

function req(body: unknown): Request {
  return new Request("http://test/api/quickstart/ask/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  process.env.NEON_DATABASE_URL = "postgres://test";
  process.env.QUICKSTART_TENANT_ID = "11111111-1111-4111-8111-111111111111";
  vi.clearAllMocks();
  rag.retrieveManualChunks.mockResolvedValue([]);
  cascade.cascadeComplete.mockResolvedValue({ content: "answer", provider: "groq" });
});

afterEach(() => {
  usePageState.mockReset();
  vi.unstubAllGlobals();
});

describe("POST /api/quickstart/ask — safety flags (#3876)", () => {
  it("a hazard report is flagged (X-Safety-Flag header, banner above the answer) but retrieval and the provider still run", async () => {
    cascade.cascadeComplete.mockResolvedValue({ content: "Isolate and verify zero energy first, then…", provider: "groq" });
    const res = await POST(req({ question: "Is it safe to work on this live panel with the cover off?" }));
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Safety-Stop")).toBeNull();
    const flagTrigger = res.headers.get("X-Safety-Flag");
    expect(flagTrigger).toBeTruthy();
    const body = await res.json();
    expect(body.answer).toContain("⚠️");
    expect(body.answer).toContain("Isolate and verify zero energy first, then…");
    expect(body.answer).not.toContain("SAFETY STOP");
    expect(rag.retrieveManualChunks).toHaveBeenCalledTimes(1);
    expect(cascade.cascadeComplete).toHaveBeenCalledTimes(1);
    const [messages] = cascade.cascadeComplete.mock.calls[0] as [Array<{ role: string; content: string }>];
    const system = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n");
    expect(system).toContain(`SAFETY FLAG: ${flagTrigger}`);
  });

  it("an educational safety question still answers (classifier carve-out): 'What is LOTO and when is it required'", async () => {
    cascade.cascadeComplete.mockResolvedValue({ content: "Lockout/tagout is…", provider: "groq" });
    const res = await POST(req({ question: "What is LOTO and when is it required" }));
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Safety-Stop")).toBeNull();
    expect(cascade.cascadeComplete).toHaveBeenCalledTimes(1);
    // Still answered (not hard-stopped). It cited no manual, so it also
    // carries the #4224 "not grounded" notice ahead of the provider text.
    const answer = (await res.json()).answer as string;
    expect(answer.endsWith("Lockout/tagout is…")).toBe(true);
    expect(answer).toMatch(/not grounded/i);
  });

  it("the ordinary stranger question is unchanged: retrieval then provider", async () => {
    const res = await POST(req({ question: "What does fault F004 mean on a PowerFlex 525" }));
    expect(res.status).toBe(200);
    expect(rag.retrieveManualChunks).toHaveBeenCalledTimes(1);
    expect(cascade.cascadeComplete).toHaveBeenCalledTimes(1);
  });

  it("a flagged question whose providers are all down still shows its banner (review of #4040)", async () => {
    cascade.cascadeComplete.mockResolvedValue(null);
    const res = await POST(req({ question: "Is it safe to work on this live panel with the cover off?" }));
    expect(res.status).toBe(503);
    expect(res.headers.get("X-Safety-Flag")).toBeTruthy();
    expect((await res.json()).answer).toMatch(/^⚠️/);
  });

  it("renders the fuel-gas warning and outage after Quickstart submits an odor report", async () => {
    cascade.cascadeComplete.mockResolvedValue(null);
    const question = "I smell propane near the heater.";
    // Supply the typed question and retain state across the two renders. The
    // actual Quickstart submit handler and error markup run with the real POST.
    const state: unknown[] = [[], "", question, false, null, null];
    let stateIndex = 0;
    usePageState.mockImplementation(() => {
      const index = stateIndex++;
      return [state[index], (value) => { state[index] = value; }];
    });
    const fetchAsk = vi.fn(async (_url: string, init: RequestInit) => POST(
      new Request("http://test/api/quickstart/ask/", init),
    ));
    vi.stubGlobal("fetch", fetchAsk);

    const submit = quickstartSubmit(QuickstartPage());
    expect(submit).toBeTypeOf("function");
    await submit!({ preventDefault: vi.fn() });

    expect(fetchAsk).toHaveBeenCalledWith(
      expect.stringMatching(/\/api\/quickstart\/ask\/$/),
      expect.objectContaining({ method: "POST", body: JSON.stringify({ question }) }),
    );
    const response = await fetchAsk.mock.results[0].value;
    expect(response.status).toBe(503);
    expect(response.headers.get("X-Safety-Flag")).toBe("fuel-gas-leak");
    stateIndex = 0;
    const html = renderToStaticMarkup(QuickstartPage());
    const error = html.match(/data-testid="quickstart-error">([^<]*)<\/div>/)?.[1];
    expect(error).toContain("leave the area immediately");
    expect(error).toContain("Call emergency services or the gas supplier from a safe location");
    expect(error).toContain("every model provider is unreachable right now");
  });

  it("renders the carbon monoxide warning and outage on HTTP 503 when the CO alarm just went off", async () => {
    cascade.cascadeComplete.mockResolvedValue(null);
    const question = "The carbon monoxide alarm just went off.";
    const state: unknown[] = [[], "", question, false, null, null];
    let stateIndex = 0;
    usePageState.mockImplementation(() => {
      const index = stateIndex++;
      return [state[index], (value) => { state[index] = value; }];
    });
    const fetchAsk = vi.fn(async (_url: string, init: RequestInit) => POST(
      new Request("http://test/api/quickstart/ask/", init),
    ));
    vi.stubGlobal("fetch", fetchAsk);

    const submit = quickstartSubmit(QuickstartPage());
    expect(submit).toBeTypeOf("function");
    await submit!({ preventDefault: vi.fn() });

    const response = await fetchAsk.mock.results[0].value;
    expect(response.status).toBe(503);
    expect(response.headers.get("X-Safety-Flag")).toBe("carbon-monoxide");
    stateIndex = 0;
    const html = renderToStaticMarkup(QuickstartPage());
    const error = html.match(/data-testid="quickstart-error">([^<]*)<\/div>/)?.[1];
    expect(error).toContain("move to fresh air immediately");
    expect(error).toContain("every model provider is unreachable right now");
  });

  it.each([
    "The propane alarm just went off.",
    "The gas detector is beeping.",
    "Natural gas is still leaking.",
    "The gas is still leaking.",
    "Propane has been leaking.",
    "The propane tank is leaking.",
    "The propane cylinder is leaking.",
    "The propane smell is getting stronger.",
    "The gas leak alarm is sounding.",
    "The gas leak stopped for a minute and has started again.",
    "The gas leak was isolated but it is still leaking.",
    "The gas leak stopped but it is hissing again.",
    "The gas leak stopped. It started again.",
  ])("F10/F12/F15/F17: renders the fuel-gas warning and outage on HTTP 503 for %s", async (question) => {
    cascade.cascadeComplete.mockResolvedValue(null);
    const state: unknown[] = [[], "", question, false, null, null];
    let stateIndex = 0;
    usePageState.mockImplementation(() => {
      const index = stateIndex++;
      return [state[index], (value) => { state[index] = value; }];
    });
    const fetchAsk = vi.fn(async (_url: string, init: RequestInit) => POST(
      new Request("http://test/api/quickstart/ask/", init),
    ));
    vi.stubGlobal("fetch", fetchAsk);

    const submit = quickstartSubmit(QuickstartPage());
    expect(submit).toBeTypeOf("function");
    await submit!({ preventDefault: vi.fn() });

    const response = await fetchAsk.mock.results[0].value;
    expect(response.status).toBe(503);
    expect(response.headers.get("X-Safety-Flag")).toBe("fuel-gas-leak");
    stateIndex = 0;
    const html = renderToStaticMarkup(QuickstartPage());
    const error = html.match(/data-testid="quickstart-error">([^<]*)<\/div>/)?.[1];
    expect(error).toContain("leave the area immediately");
    expect(error).toContain("Call emergency services or the gas supplier from a safe location");
    expect(error).toContain("every model provider is unreachable right now");
  });

  it.each([
    "We do not smell gas.",
    "There is no gas leak.",
    "The gas leak alarm did not go off.",
    "Natural gas is no longer leaking.",
    "The propane leak was fixed.",
    "The gas leak has already been fixed.",
    "The gas leak was just repaired.",
    "The propane tank is not leaking.",
    "There is no propane tank leak.",
    "The gas smell is gone.",
    "The gas leak was repaired and has stayed resolved.",
    "The gas leak has been fixed. The pump started again.",
    "The gas leak was repaired. The compressor restarted.",
  ])("F11/F13/F15/F16/F17/F18: omits the active fuel-gas evacuation banner for negated/resolved report %s", async (question) => {
    const res = await POST(req({ question }));
    expect(res.status).toBe(200);
    const { answer } = await res.json();
    expect(answer).not.toContain("leave the area immediately");
    expect(res.headers.get("X-Safety-Flag")).not.toBe("fuel-gas-leak");
  });

  it.each([
    "The gas leak was repaired and has stayed resolved.",
    "The gas leak has been fixed. The pump started again.",
  ])("F17/F18: omits the active fuel-gas evacuation warning on HTTP 503 outage for non-active report %s", async (question) => {
    cascade.cascadeComplete.mockResolvedValue(null);
    const res = await POST(req({ question }));
    expect(res.status).toBe(503);
    expect(res.headers.get("X-Safety-Flag")).not.toBe("fuel-gas-leak");
    const body = await res.json();
    expect(String(body.error ?? "")).not.toContain("leave the area immediately");
  });

  it("F11: preserves the active fuel-gas evacuation banner when a later clause reports an active alarm", async () => {
    const res = await POST(req({ question: "We do not smell gas, but the propane alarm is sounding." }));
    expect(res.status).toBe(200);
    const { answer } = await res.json();
    expect(answer).toContain("leave the area immediately");
    expect(res.headers.get("X-Safety-Flag")).toBe("fuel-gas-leak");
  });

  it.each([
    {
      question: "There is a gas leak by the heater.",
      directives: ["leave the area immediately"],
    },
    {
      question: "I smell propane and the CO alarm is sounding.",
      directives: ["leave the area immediately", "move to fresh air immediately"],
    },
    {
      question: "There was an arc flash and the CO alarm is sounding.",
      directives: ["Give the electrical equipment a wide berth", "move to fresh air immediately"],
    },
  ])("keeps active incident guidance for $question", async ({ question, directives }) => {
    const res = await POST(req({ question }));
    expect(res.status).toBe(200);
    const { answer } = await res.json();
    const [messages] = cascade.cascadeComplete.mock.calls[0];
    for (const directive of directives) {
      expect(answer).toContain(directive);
      expect(messages[0].content).toContain(directive);
    }
  });
});
