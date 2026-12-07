// #5069: phone web Back closes the open layer instead of leaving /v3. Drives the controller
// against a fake history that models one browser tab's entry stack.
import { describe, expect, it } from "vitest";
import { createLayerBack } from "./layer-back-history";

function fakeTab(url = "https://app.test/v3?thread=a", state: unknown = { host: 1 }) {
  const entries: { state: unknown; url: string }[] = [{ state, url }];
  let index = 0;
  const listeners: (() => void)[] = [];
  let backs = 0;
  const history = {
    get state() { return entries[index].state; },
    pushState(state: unknown, _t: string, next?: string | URL | null) { entries.splice(index + 1); entries.push({ state, url: next ? String(next) : entries[index].url }); index += 1; },
    replaceState(state: unknown, _t: string, next?: string | URL | null) { entries[index] = { state, url: next ? String(next) : entries[index].url }; },
    back() { backs += 1; },
  };
  return {
    history,
    entries,
    get index() { return index; },
    get backs() { return backs; },
    url: () => entries[index].url,
    /** The browser finishing a back navigation (user Back, or a queued history.back()). */
    pop() { index -= 1; listeners.forEach((l) => l()); },
    forward() { index += 1; listeners.forEach((l) => l()); },
    onPopState(l: () => void) { listeners.push(l); return () => listeners.splice(listeners.indexOf(l), 1); },
  };
}

function setup(tab = fakeTab()) {
  let raised = 0;
  const ctl = createLayerBack({ history: tab.history, currentUrl: tab.url, onPopState: (l) => tab.onPopState(l), raiseBack: () => { raised += 1; } });
  return { tab, ctl, raised: () => raised };
}

describe("#5069 Back closes the open layer", () => {
  it("opening a layer pushes one placeholder entry that keeps the host's state", () => {
    const { tab, ctl } = setup();
    ctl.sync(true);
    ctl.sync(true);
    expect(tab.entries).toHaveLength(2);
    expect(tab.entries[1].state).toMatchObject({ host: 1, flLayerBack: true });
  });

  it("user Back while a layer is open raises the shell's Back event instead of leaving", () => {
    const { tab, ctl, raised } = setup();
    ctl.sync(true);
    tab.pop();
    expect(raised()).toBe(1);
    ctl.sync(false); // the shell closed the layer
    expect(tab.backs).toBe(0); // the placeholder is already gone; nothing more to pop
  });

  it("a layer closed in the UI consumes its placeholder and keeps the address the host wrote", () => {
    const { tab, ctl, raised } = setup();
    ctl.sync(true);
    tab.history.replaceState(tab.history.state, "", "https://app.test/v3?thread=b"); // writeSearch on pick
    ctl.sync(false);
    expect(tab.backs).toBe(1);
    tab.pop();
    expect(raised()).toBe(0);
    expect(tab.index).toBe(0);
    expect(tab.url()).toBe("https://app.test/v3?thread=b");
  });

  it("lets the setup layer finish its browser Back before opening the next project", () => {
    const { tab, ctl, raised } = setup();
    ctl.sync(true);
    let opened = false;
    ctl.closeThen(() => {
      opened = true;
      tab.history.replaceState(tab.history.state, "", "https://app.test/v3?thread=new-project");
    });
    expect(opened).toBe(false);
    expect(tab.backs).toBe(1);
    tab.pop();
    expect(opened).toBe(true);
    expect(raised()).toBe(0);
    expect(tab.url()).toBe("https://app.test/v3?thread=new-project");
  });

  it("can open the project immediately when no placeholder was armed", () => {
    const { tab, ctl } = setup();
    let opened = false;
    ctl.closeThen(() => { opened = true; });
    expect(opened).toBe(true);
    expect(tab.backs).toBe(0);
  });

  it("Back that closes a sheet over the drawer re-arms for the drawer", () => {
    const { tab, ctl, raised } = setup();
    ctl.sync(true); // drawer
    tab.pop(); // Back closes the sheet on top
    expect(raised()).toBe(1);
    ctl.sync(true); // drawer is now the top layer
    expect(tab.entries).toHaveLength(2);
    tab.pop();
    expect(raised()).toBe(2);
  });

  it("reuses a placeholder across reloads and lets one Back from a closed reader reach the prior page", () => {
    const previous = "https://app.test/previous";
    const notebook = "https://app.test/v3?thread=a";
    const tab = fakeTab(previous);
    tab.history.pushState({ host: 1 }, "", notebook);
    let layer = setup(tab);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      layer.ctl.sync(true);
      layer.ctl.dispose();
      layer = setup(tab);
      layer.ctl.sync(false);
      expect(tab.url()).toBe(notebook);
      expect(tab.backs).toBe(0);
    }

    expect(tab.entries).toHaveLength(3);
    tab.pop(); // user Back lands on the redundant notebook entry
    expect(tab.backs).toBe(1);
    tab.pop(); // the controller reconciles the redundant entry
    expect(tab.url()).toBe(previous);
    expect(layer.raised()).toBe(0);

    tab.forward();
    tab.forward(); // return to the marked entry with browser Forward
    tab.pop();
    expect(tab.backs).toBe(2);
    tab.pop();
    expect(tab.url()).toBe(previous);
  });

  it("Back closes a new layer after reload without a second controller skipping its base", () => {
    const { tab, ctl } = setup();
    ctl.sync(true);
    ctl.dispose();
    const passive = setup(tab);
    const reloaded = setup(tab);
    passive.ctl.sync(false);
    reloaded.ctl.sync(false);
    expect(tab.backs).toBe(0);

    reloaded.ctl.sync(true);
    expect(tab.entries).toHaveLength(2);
    tab.pop();
    expect(reloaded.raised()).toBe(1);
    expect(passive.raised()).toBe(0);
    expect(tab.url()).toBe("https://app.test/v3?thread=a");
    reloaded.ctl.sync(false);
    expect(tab.backs).toBe(0);
  });

  it("keeps the reloaded notebook's address if it changed while a layer was open", () => {
    const { tab, ctl } = setup();
    const updatedUrl = "https://app.test/v3?thread=b";
    ctl.sync(true);
    tab.history.replaceState(tab.history.state, "", updatedUrl);
    ctl.dispose();
    const reloaded = setup(tab);
    reloaded.ctl.sync(true);
    tab.pop();
    expect(reloaded.raised()).toBe(1);
    expect(tab.url()).toBe(updatedUrl);
  });

  it("control: Back with no layer open is ordinary navigation", () => {
    const { tab, ctl, raised } = setup();
    ctl.sync(false);
    tab.history.pushState({ host: 2 }, ""); // some other navigation inside /v3
    tab.pop();
    expect(raised()).toBe(0);
    expect(tab.entries[0].state).toEqual({ host: 1 }); // nothing rewritten
    expect(tab.backs).toBe(0);
  });
});
