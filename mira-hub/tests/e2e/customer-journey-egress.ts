/**
 * Test-only Chromium proxy. The browser must establish a permitted connection
 * before it sends the next request, including when the preceding request was
 * redirected. CONNECT is an opaque TLS tunnel to exactly one allowed origin.
 */
import { once } from "node:events";
import * as http from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { forwardableRequestHeaders, forwardableResponseHeaders } from "../local-fixtures/magic-link-return/browser-isolation";
import { assertAllowedNetworkUrl } from "./customer-journey-guards";

const HOST = "127.0.0.1";

export interface JourneyEgress {
  proxy: { server: string; bypass: string };
  blocked: string[];
  close(): Promise<void>;
}

// Proxy HTTP(S) and WebSockets, including loopback. Allow the test process
// itself to resolve upstream names, not Chromium. Disable transports that can
// leave the proxy or coalesce different HTTPS origins into one TLS connection.
export const journeyChromiumArgs = [
  "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
  "--disable-quic",
  "--disable-http2",
  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
];

function destination(raw: string, tunnel: boolean): URL | null {
  if (tunnel && (!raw || /[\\/@?#\s]/.test(raw))) return null;
  try {
    const url = new URL(tunnel ? "https://" + raw : raw);
    if (url.protocol !== (tunnel ? "https:" : "http:") ||
        url.username || url.password || url.hash) return null;
    return url;
  } catch {
    return null;
  }
}

export async function startJourneyEgress(allowedOrigins: ReadonlySet<string>): Promise<JourneyEgress> {
  const blocked: string[] = [];
  const sockets = new Set<Socket>();
  const track = (socket: Socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
  };

  function allow(target: URL | null, mode: string): target is URL {
    try {
      if (!target) throw new Error("Missing proxy destination");
      assertAllowedNetworkUrl(target.href, allowedOrigins);
      return true;
    } catch {
      blocked.push(mode + " " + (target?.origin ?? "invalid destination"));
      return false;
    }
  }

  const server = http.createServer((request, response) => {
    const target = destination(request.url ?? "", false);
    if (!allow(target, "HTTP")) {
      request.socket.destroy();
      return;
    }
    const upstream = http.request(target, {
      agent: false,
      method: request.method,
      headers: { ...forwardableRequestHeaders(request), host: target.host },
    }, (reply) => {
      response.writeHead(reply.statusCode ?? 502, forwardableResponseHeaders(reply.rawHeaders));
      reply.on("error", () => response.destroy());
      reply.on("close", () => {
        if (!reply.complete) response.destroy();
      });
      reply.pipe(response);
    });
    upstream.once("socket", track);
    upstream.on("error", () => response.destroy());
    upstream.setTimeout(30_000, () => upstream.destroy());
    response.on("close", () => upstream.destroy());
    request.pipe(upstream);
  });

  server.on("connect", (request, browser, head) => {
    const target = destination(request.url ?? "", true);
    if (!allow(target, "CONNECT")) {
      browser.destroy();
      return;
    }
    const upstream = connect(Number(target.port || 443), target.hostname.replace(/^\[|\]$/g, ""));
    track(upstream);
    upstream.setTimeout(30_000, () => upstream.destroy());
    upstream.once("connect", () => {
      upstream.setTimeout(0);
      browser.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      browser.pipe(upstream);
      upstream.pipe(browser);
    });
    browser.once("close", () => upstream.destroy());
    upstream.once("close", () => browser.destroy());
  });

  server.on("upgrade", (_request, socket) => {
    blocked.push("Unsupported cleartext upgrade");
    socket.destroy();
  });
  server.on("connection", track);
  server.listen(0, HOST);
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return {
    // Subtract Chromium's implicit loopback exception.
    proxy: { server: `http://${HOST}:${port}`, bypass: "<-loopback>" },
    blocked,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      for (const socket of sockets) socket.destroy();
    }),
  };
}
