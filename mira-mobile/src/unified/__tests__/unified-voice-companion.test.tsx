// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const prefs = vi.hoisted(() => {
  const store = new Map<string, string>();
  return {
    store,
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    set: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
    }),
    remove: vi.fn(async (key: string) => {
      store.delete(key);
    }),
  };
});

vi.mock("../../lib/offline-queue", () => ({
  preferencesStore: {
    get: prefs.get,
    set: prefs.set,
    remove: prefs.remove,
  },
}));

import {
  VOICE_COMPANION_URL_KEY,
  buildVoiceCompanionJoinUrl,
  buildVoiceCompanionReaderUrl,
  normalizeVoiceCompanionBaseUrl,
  sanitizeVoicePhoneHref,
} from "../../lib/voice-companion";
import { UnifiedVoiceCompanion } from "../UnifiedVoiceCompanion";

beforeEach(() => {
  prefs.store.clear();
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("voice-companion URL & phone validation", () => {
  it("accepts clean HTTPS URLs and strips trailing slashes, query tokens, and join suffixes", () => {
    expect(normalizeVoiceCompanionBaseUrl("https://voice.factorylm.com/")).toBe(
      "https://voice.factorylm.com",
    );
    expect(
      normalizeVoiceCompanionBaseUrl("https://voice.factorylm.com/companion/join?t=secret-leak#top"),
    ).toBe("https://voice.factorylm.com");
    expect(
      normalizeVoiceCompanionBaseUrl("https://voice.factorylm.com/companion/join-reader/"),
    ).toBe("https://voice.factorylm.com");
    expect(buildVoiceCompanionJoinUrl("https://voice.factorylm.com/")).toBe(
      "https://voice.factorylm.com/companion/join",
    );
    expect(buildVoiceCompanionReaderUrl("https://voice.factorylm.com/")).toBe(
      "https://voice.factorylm.com/companion/join-reader",
    );
  });

  it("rejects non-HTTPS, javascript, data, credentialed, or malformed URLs", () => {
    expect(normalizeVoiceCompanionBaseUrl("http://voice.factorylm.com")).toBeNull();
    expect(normalizeVoiceCompanionBaseUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeVoiceCompanionBaseUrl("data:text/html,hi")).toBeNull();
    expect(normalizeVoiceCompanionBaseUrl("https://user:pass@voice.factorylm.com")).toBeNull();
    expect(normalizeVoiceCompanionBaseUrl("not-a-url")).toBeNull();
    expect(normalizeVoiceCompanionBaseUrl("")).toBeNull();
  });

  it("validates optional phone numbers for safe tel: hrefs", () => {
    expect(sanitizeVoicePhoneHref("+1 (555) 010-0010")).toBe("tel:+15550100010");
    expect(sanitizeVoicePhoneHref("javascript:evil")).toBeNull();
    expect(sanitizeVoicePhoneHref("")).toBeNull();
  });
});

describe("UnifiedVoiceCompanion screen", () => {
  it("saves a validated HTTPS host and opens Owner and Reader pages in the system browser", async () => {
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    const onBack = vi.fn();

    render(<UnifiedVoiceCompanion onBack={onBack} defaultBaseUrl={null} hotline={null} />);

    const ownerBtn = screen.getByRole("button", { name: "Open Owner Field Sheet" }) as HTMLButtonElement;
    const readerBtn = screen.getByRole("button", {
      name: "Open Shift / Management Reader",
    }) as HTMLButtonElement;
    expect(ownerBtn.disabled).toBe(true);
    expect(readerBtn.disabled).toBe(true);

    // Reject insecure http:// URL
    const input = screen.getByLabelText(/HTTPS server URL/i);
    fireEvent.change(input, { target: { value: "http://insecure.example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Save address" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(prefs.set).not.toHaveBeenCalled();

    // Accept valid HTTPS URL (stripping any ?t= token)
    fireEvent.change(input, {
      target: { value: "https://voice.factorylm.com/companion/join?t=forbidden" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save address" }));

    await waitFor(() => {
      expect(prefs.set).toHaveBeenCalledWith(VOICE_COMPANION_URL_KEY, "https://voice.factorylm.com");
      expect(ownerBtn.disabled).toBe(false);
      expect(readerBtn.disabled).toBe(false);
    });

    fireEvent.click(ownerBtn);
    expect(openSpy).toHaveBeenCalledWith(
      "https://voice.factorylm.com/companion/join",
      "_blank",
      "noopener,noreferrer",
    );

    fireEvent.click(readerBtn);
    expect(openSpy).toHaveBeenCalledWith(
      "https://voice.factorylm.com/companion/join-reader",
      "_blank",
      "noopener,noreferrer",
    );

    // Back returns to shell
    fireEvent.click(screen.getByRole("button", { name: /Back/i }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("restores a previously saved HTTPS companion address from Preferences", async () => {
    prefs.store.set(VOICE_COMPANION_URL_KEY, "https://saved-voice.factorylm.com");
    render(<UnifiedVoiceCompanion onBack={() => {}} defaultBaseUrl={null} hotline={null} />);

    await waitFor(() => {
      const ownerBtn = screen.getByRole("button", {
        name: "Open Owner Field Sheet",
      }) as HTMLButtonElement;
      expect(ownerBtn.disabled).toBe(false);
    });
  });

  it("never displays Restart Authorized copy", () => {
    render(
      <UnifiedVoiceCompanion
        onBack={() => {}}
        defaultBaseUrl="https://voice.factorylm.com"
        hotline={{ display: "+1 555-010-0010", href: "tel:+15550100010" }}
      />,
    );
    expect(document.body.textContent).not.toContain("Restart Authorized");
    expect(screen.getByRole("link", { name: /Call MIRA Voice/i }).getAttribute("href")).toBe(
      "tel:+15550100010",
    );
  });
});
