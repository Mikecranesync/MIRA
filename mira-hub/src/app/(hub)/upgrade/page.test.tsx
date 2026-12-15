import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import UpgradePage from "./page";

const hooks = vi.hoisted(() => ({
  index: 0,
  values: [] as unknown[],
  effect: undefined as (() => void | (() => void)) | undefined,
}));

vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useState(initial: unknown) {
    const index = hooks.index++;
    if (!(index in hooks.values)) hooks.values[index] = initial;
    return [hooks.values[index], (value: unknown) => { hooks.values[index] = value; }];
  },
  useEffect(effect: () => void | (() => void)) { hooks.effect = effect; },
  useSyncExternalStore() { return "https://staging.factorylm.com"; },
}));

const request = vi.fn<typeof fetch>();
const navigate = vi.fn();

type ActionProps = {
  "data-cta"?: string;
  children?: ReactNode;
  disabled?: boolean;
  href?: string;
  onClick?: () => Promise<void>;
};

function findAction(node: ReactNode, cta: string): ReactElement<ActionProps> | undefined {
  if (!isValidElement<ActionProps>(node)) return;
  if (node.props["data-cta"] === cta) return node;
  for (const child of Children.toArray(node.props.children)) {
    const action = findAction(child, cta);
    if (action) return action;
  }
}

function action(cta: string) {
  hooks.index = 0;
  const button = findAction(UpgradePage(), cta);
  if (!button) throw new Error(`Missing upgrade action ${cta}`);
  return button.props;
}

async function showBillingStatus(response: Response, label: string) {
  request.mockResolvedValueOnce(response);
  action("hub-upgrade-solo-tech");
  hooks.effect?.();
  await vi.waitFor(() => {
    expect(hooks.values[0]).toBe(label);
  });
}

beforeEach(() => {
  hooks.values = [];
  hooks.effect = undefined;
  request.mockReset();
  navigate.mockReset();
  vi.stubGlobal("fetch", request);
  vi.stubGlobal("window", { location: { assign: navigate } });
});

afterEach(() => vi.unstubAllGlobals());

describe("Hub upgrade billing actions", () => {
  it("keeps paid options disabled while signed-in billing state is unresolved, and leaves the pilot link usable", async () => {
    expect(action("hub-upgrade-solo-tech")).toMatchObject({ disabled: true });
    expect(action("hub-upgrade-plant-team").href).toBeUndefined();
    expect(action("hub-upgrade-connected-pilot").href).toBe("https://staging.factorylm.com/demo?intent=connected-pilot");

    await showBillingStatus(new Response(null, { status: 401 }), "unavailable");
    expect(action("hub-upgrade-solo-tech").disabled).toBe(true);
    expect(navigate).not.toHaveBeenCalled();
  });

  it.each(["solo_tech", "plant_team"])("routes paid %s accounts to the billing portal", async (plan) => {
    await showBillingStatus(Response.json({ status: "approved", plan }), "portal");
    expect(action("hub-upgrade-solo-tech").href).toBeUndefined();
    expect(action("hub-upgrade-plant-team").disabled).toBe(false);

    request.mockResolvedValueOnce(Response.json({ status: "approved", plan }));
    request.mockResolvedValueOnce(Response.json({ url: "https://billing.stripe.com/p/session/test_fixture" }));
    await action("hub-upgrade-plant-team").onClick?.();
    expect(request.mock.calls.map(([url, options]) => [String(url).split("/api/")[1], options?.method])).toEqual([
      ["billing/portal/?view=status", undefined],
      ["billing/portal/?view=status", undefined],
      ["billing/portal/", "POST"],
    ]);
    expect(navigate).toHaveBeenCalledExactlyOnceWith("https://billing.stripe.com/p/session/test_fixture");
  });

  it.each([
    { status: "approved", plan: "technician_free" },
    { status: "trial", plan: null },
    { status: "expired", plan: "solo_tech" },
  ])("opens staging Checkout for resolved $status accounts", async (billing) => {
    await showBillingStatus(Response.json(billing), "checkout");
    request.mockResolvedValueOnce(Response.json(billing));
    await action("hub-upgrade-solo-tech").onClick?.();
    expect(navigate).toHaveBeenCalledExactlyOnceWith("https://staging.factorylm.com/api/checkout/session?product=solo-tech");
  });

  it("rechecks billing state on click before allowing a previously free customer to check out", async () => {
    await showBillingStatus(Response.json({ status: "approved", plan: "technician_free" }), "checkout");
    request.mockResolvedValueOnce(Response.json({ status: "approved", plan: "solo_tech" }));
    request.mockResolvedValueOnce(Response.json({ url: "https://billing.stripe.com/p/session/test_fixture" }));
    await action("hub-upgrade-solo-tech").onClick?.();
    expect(navigate).toHaveBeenCalledExactlyOnceWith("https://billing.stripe.com/p/session/test_fixture");
  });

  it("does not start Checkout when billing state becomes unavailable on click", async () => {
    await showBillingStatus(Response.json({ status: "approved", plan: "technician_free" }), "checkout");
    request.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await action("hub-upgrade-solo-tech").onClick?.();
    expect(action("hub-upgrade-solo-tech").disabled).toBe(true);
    expect(navigate).not.toHaveBeenCalled();
  });
});
