import { expect, test, type Browser, type PlaywrightWorkerArgs } from "@playwright/test";
import { once } from "node:events";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { journeyChromiumArgs, startJourneyEgress } from "../../e2e/customer-journey-egress";

const HOST = "127.0.0.1";

async function listen(server: http.Server) {
  server.listen(0, HOST);
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  return { origin: "http://" + HOST + ":" + port, authority: HOST + ":" + port };
}

function close(server: http.Server) {
  server.closeAllConnections();
  return new Promise<void>((resolve) => { server.close(() => resolve()); });
}

async function checkBrowserRedirect(playwright: PlaywrightWorkerArgs["playwright"], allowDestination: boolean) {
  let destinationRequests = 0;
  const receiver = http.createServer((_request, response) => {
    destinationRequests += 1;
    response.end("redirect arrived");
  });
  const destination = await listen(receiver);
  const sender = http.createServer((_request, response) => {
    response.writeHead(302, { location: destination.origin + "/result" });
    response.end();
  });
  const source = await listen(sender);
  const allowedOrigins = new Set([source.origin]);
  if (allowDestination) allowedOrigins.add(destination.origin);
  const proxy = await startJourneyEgress(allowedOrigins);
  let browser: Browser | undefined;
  try {
    browser = await playwright.chromium.launch({ proxy: proxy.proxy, args: journeyChromiumArgs });
    const page = await browser.newPage();
    if (allowDestination) {
      await page.goto(source.origin);
      await expect(page.getByText("redirect arrived")).toBeVisible();
      expect(destinationRequests).toBe(1);
      expect(proxy.blocked).toEqual([]);
    } else {
      await expect(page.goto(source.origin)).rejects.toThrow();
      expect(proxy.blocked).toEqual(["HTTP " + destination.origin]);
      expect(destinationRequests).toBe(0);
    }
  } finally {
    await browser?.close();
    await proxy.close();
    await Promise.all([close(sender), close(receiver)]);
  }
}

test("Chromium reaches the second destination when both loopback origins are allowed", async ({ playwright }) => {
  await checkBrowserRedirect(playwright, true);
});

test("Chromium does not connect directly when a redirect leaves the allowlisted loopback origin", async ({ playwright }) => {
  await checkBrowserRedirect(playwright, false);
});

function requestTunnel(proxyUrl: string, authority: string) {
  return new Promise<number | undefined>((resolve) => {
    const request = http.request(proxyUrl, { method: "CONNECT", path: authority, agent: false });
    request.on("connect", (response, socket) => {
      socket.destroy();
      resolve(response.statusCode);
    });
    request.on("error", () => resolve(undefined));
    request.end();
  });
}

test("CONNECT opens just the allowlisted destination socket", async () => {
  let allowedConnections = 0;
  let deniedConnections = 0;
  const receiver = http.createServer();
  receiver.on("connection", (socket) => {
    allowedConnections += 1;
    socket.once("error", () => socket.destroy());
  });
  const bystander = http.createServer();
  bystander.on("connection", () => { deniedConnections += 1; });
  const allowed = await listen(receiver);
  const denied = await listen(bystander);
  const proxy = await startJourneyEgress(new Set(["https://" + allowed.authority]));
  try {
    expect(await requestTunnel(proxy.proxy.server, allowed.authority)).toBe(200);
    expect(await requestTunnel(proxy.proxy.server, denied.authority)).toBeUndefined();
    expect(allowedConnections).toBe(1);
    expect(deniedConnections).toBe(0);
    expect(proxy.blocked).toEqual(["CONNECT https://" + denied.authority]);
  } finally {
    await proxy.close();
    await Promise.all([close(receiver), close(bystander)]);
  }
});
