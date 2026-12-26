import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildAuthSecretFingerprint,
  logAuthSecretFingerprint,
} from "../auth-secret-fingerprint";

const turnReconcilerEnabledMock = vi.fn().mockReturnValue(false);

vi.mock("../../instrumentation.node", () => ({
  shutdownTelemetry: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../capabilities/observability/config", () => ({
  turnReconcilerEnabled: (...args: unknown[]) => turnReconcilerEnabledMock(...args),
  turnReconcilerIntervalMs: vi.fn().mockReturnValue(60_000),
  turnReconcilerStaleMs: vi.fn().mockReturnValue(300_000),
}));

function sha256Prefix8(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 8);
}

function parseFingerprintLogs(logSpy: ReturnType<typeof vi.spyOn>) {
  return logSpy.mock.calls
    .map((args) => {
      try {
        return JSON.parse(String(args[0]));
      } catch {
        return null;
      }
    })
    .filter((entry) => entry?.event === "auth.secret_fingerprint");
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
  vi.doUnmock("../auth-secret-fingerprint");
  turnReconcilerEnabledMock.mockReset().mockReturnValue(false);
});

describe("buildAuthSecretFingerprint", () => {
  it("hashes AUTH_SECRET with SHA-256 8-hex prefix when set", () => {
    const secret = "unit-fixture-auth-primary-9x7q2m";
    const result = buildAuthSecretFingerprint({ AUTH_SECRET: secret });

    expect(result).toEqual({
      service: "mira-hub",
      component: "auth",
      event: "auth.secret_fingerprint",
      source: "AUTH_SECRET",
      sha256_prefix: sha256Prefix8(secret),
    });
    expect(result.sha256_prefix).toMatch(/^[0-9a-f]{8}$/);
  });

  it("prefers AUTH_SECRET over NEXTAUTH_SECRET when both are non-empty", () => {
    const primary = "unit-fixture-primary-secret-alpha";
    const fallback = "unit-fixture-fallback-secret-beta";

    const result = buildAuthSecretFingerprint({
      AUTH_SECRET: primary,
      NEXTAUTH_SECRET: fallback,
    });

    expect(result.source).toBe("AUTH_SECRET");
    expect(result.sha256_prefix).toBe(sha256Prefix8(primary));
    expect(result.sha256_prefix).not.toBe(sha256Prefix8(fallback));
  });

  it("falls back to NEXTAUTH_SECRET when AUTH_SECRET is undefined or empty", () => {
    const fallback = "unit-fixture-nextauth-fallback-gamma";

    const whenUndefined = buildAuthSecretFingerprint({
      NEXTAUTH_SECRET: fallback,
    });
    expect(whenUndefined).toEqual({
      service: "mira-hub",
      component: "auth",
      event: "auth.secret_fingerprint",
      source: "NEXTAUTH_SECRET",
      sha256_prefix: sha256Prefix8(fallback),
    });

    const whenEmpty = buildAuthSecretFingerprint({
      AUTH_SECRET: "",
      NEXTAUTH_SECRET: fallback,
    });
    expect(whenEmpty).toEqual(whenUndefined);
  });

  it("reports missing with null prefix when both vars are unset or empty", () => {
    expect(buildAuthSecretFingerprint({})).toEqual({
      service: "mira-hub",
      component: "auth",
      event: "auth.secret_fingerprint",
      source: "missing",
      sha256_prefix: null,
    });

    expect(
      buildAuthSecretFingerprint({
        AUTH_SECRET: "",
        NEXTAUTH_SECRET: "",
      }),
    ).toEqual({
      service: "mira-hub",
      component: "auth",
      event: "auth.secret_fingerprint",
      source: "missing",
      sha256_prefix: null,
    });
  });

  it("matches auth.ts/middleware.ts/NextAuth raw non-empty truthiness without trimming whitespace", () => {
    const spacesOnly = "   ";
    const fallback = "unit-fixture-unused-fallback";
    const spaceResult = buildAuthSecretFingerprint({
      AUTH_SECRET: spacesOnly,
      NEXTAUTH_SECRET: fallback,
    });
    expect(spaceResult.source).toBe("AUTH_SECRET");
    expect(spaceResult.sha256_prefix).toBe(sha256Prefix8(spacesOnly));

    const clean = "unit-fixture-secret-value";
    const withTrailingNewline = `${clean}\n`;
    expect(
      buildAuthSecretFingerprint({ AUTH_SECRET: withTrailingNewline }).sha256_prefix,
    ).not.toBe(buildAuthSecretFingerprint({ AUTH_SECRET: clean }).sha256_prefix);
  });

  it("never exposes raw characters of AUTH_SECRET or NEXTAUTH_SECRET in serialized JSON", () => {
    // Disjoint uppercase/symbol markers so no 4-char slice collides with fixed schema keys/values or lowercase hex.
    const rawPrimary = "ZQXJ!KWVP#BGFY$MNTR%9876";
    const rawFallback = "WPVK!XQZJ#YFGB$RTMN%6789";
    const emitted: string[] = [];

    logAuthSecretFingerprint(
      { AUTH_SECRET: rawPrimary, NEXTAUTH_SECRET: rawFallback },
      (line) => emitted.push(line),
    );

    expect(emitted).toHaveLength(1);
    const serialized = emitted[0];
    expect(serialized).not.toContain(rawPrimary);
    expect(serialized).not.toContain(rawFallback);
    for (const secret of [rawPrimary, rawFallback]) {
      for (let i = 0; i <= secret.length - 4; i++) {
        expect(serialized).not.toContain(secret.slice(i, i + 4));
      }
    }

    const parsed = JSON.parse(serialized);
    expect(Object.keys(parsed).sort()).toEqual([
      "component",
      "event",
      "service",
      "sha256_prefix",
      "source",
    ]);
    expect(parsed.sha256_prefix).toBe(sha256Prefix8(rawPrimary));
  });
});

describe("logAuthSecretFingerprint", () => {
  it("logs valid structured JSON to console.log by default", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    const secret = "unit-fixture-default-console-secret";

    const payload = logAuthSecretFingerprint({ AUTH_SECRET: secret });

    expect(spy).toHaveBeenCalledTimes(1);
    const logged = spy.mock.calls[0][0];
    expect(typeof logged).toBe("string");
    expect(JSON.parse(logged as string)).toEqual(payload);
    expect(payload?.sha256_prefix).toBe(sha256Prefix8(secret));
  });

  it("never throws if the writer or env getter throws", () => {
    expect(() =>
      logAuthSecretFingerprint({ AUTH_SECRET: "fixture" }, () => {
        throw new Error("broken stdout pipe");
      }),
    ).not.toThrow();

    const hostileEnv = {} as Record<string, string | undefined>;
    Object.defineProperty(hostileEnv, "AUTH_SECRET", {
      get() {
        throw new Error("env read exploded");
      },
    });
    expect(logAuthSecretFingerprint(hostileEnv, () => {})).toBeNull();
  });
});

describe("instrumentation.ts startup hook", () => {
  it("emits auth.secret_fingerprint strictly once per runtime instance even on repeated or concurrent register()", async () => {
    const secret = "unit-fixture-instrumentation-nodejs-secret";
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    vi.stubEnv("AUTH_SECRET", secret);
    vi.stubEnv("NEXTAUTH_SECRET", "");
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const sigtermSpy = vi.spyOn(process, "once").mockImplementation(() => process);

    const { register } = await import("../../instrumentation");
    await Promise.all([register(), register()]);
    await register();

    expect(sigtermSpy).toHaveBeenCalledWith("SIGTERM", expect.any(Function));
    expect(parseFingerprintLogs(logSpy)).toEqual([
      {
        service: "mira-hub",
        component: "auth",
        event: "auth.secret_fingerprint",
        source: "AUTH_SECRET",
        sha256_prefix: sha256Prefix8(secret),
      },
    ]);
  });

  it("does not import or emit auth.secret_fingerprint on edge runtime or unset NEXT_RUNTIME", async () => {
    const helperFactorySpy = vi.fn(() => ({
      logAuthSecretFingerprint: vi.fn(),
    }));
    vi.doMock("../auth-secret-fingerprint", helperFactorySpy);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const { register } = await import("../../instrumentation");

    vi.stubEnv("NEXT_RUNTIME", "edge");
    vi.stubEnv("AUTH_SECRET", "unit-fixture-edge-secret");
    await register();

    vi.stubEnv("NEXT_RUNTIME", "");
    await register();

    vi.stubEnv("NEXT_RUNTIME", undefined);
    expect(process.env.NEXT_RUNTIME).toBeUndefined();
    await register();

    expect(helperFactorySpy).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("never fails register() or blocks reconciler startup if dynamic import or console.log throws", async () => {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    vi.stubEnv("AUTH_SECRET", "unit-fixture-throwing-import-secret");
    vi.spyOn(process, "once").mockImplementation(() => process);
    vi.doMock("../auth-secret-fingerprint", () => {
      throw new Error("synthetic module-load failure");
    });

    const { register } = await import("../../instrumentation");
    await expect(register()).resolves.toBeUndefined();
    expect(turnReconcilerEnabledMock).toHaveBeenCalledTimes(1);

    vi.resetModules();
    vi.doUnmock("../auth-secret-fingerprint");
    turnReconcilerEnabledMock.mockClear();
    vi.spyOn(console, "log").mockImplementation(() => {
      throw new Error("stdout unavailable");
    });

    const { register: registerWithBadStdout } = await import("../../instrumentation");
    await expect(registerWithBadStdout()).resolves.toBeUndefined();
    expect(turnReconcilerEnabledMock).toHaveBeenCalledTimes(1);
  });

  it("gates auth-secret-fingerprint dynamic import strictly inside NEXT_RUNTIME === 'nodejs' (AST edge-bundle check)", () => {
    const filePath = path.resolve(import.meta.dirname, "../../instrumentation.ts");
    const src = readFileSync(filePath, "utf8");
    const sf = ts.createSourceFile(filePath, src, ts.ScriptTarget.Latest, true);

    const staticImports: string[] = [];
    const helperDynamicImports: ts.CallExpression[] = [];

    function visit(node: ts.Node) {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        staticImports.push(node.moduleSpecifier.text);
      }
      if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments.length === 1 &&
        ts.isStringLiteral(node.arguments[0]) &&
        node.arguments[0].text === "./lib/auth-secret-fingerprint"
      ) {
        helperDynamicImports.push(node);
      }
      ts.forEachChild(node, visit);
    }
    visit(sf);

    expect(staticImports).not.toContain("node:crypto");
    expect(staticImports.some((spec) => spec.includes("auth-secret-fingerprint"))).toBe(false);
    expect(helperDynamicImports).toHaveLength(1);

    // Verify the single dynamic import sits inside the `if (process.env.NEXT_RUNTIME === "nodejs")` branch
    // so Next.js dead-code-eliminates it from the edge instrumentation bundle.
    let current: ts.Node | undefined = helperDynamicImports[0];
    let insideNodeRuntimeThenBranch = false;
    while (current) {
      if (ts.isIfStatement(current)) {
        const condText = current.expression.getText(sf).replace(/\s+/g, "");
        if (
          condText === 'process.env.NEXT_RUNTIME==="nodejs"' &&
          helperDynamicImports[0].pos >= current.thenStatement.pos &&
          helperDynamicImports[0].end <= current.thenStatement.end
        ) {
          insideNodeRuntimeThenBranch = true;
          break;
        }
      }
      current = current.parent;
    }
    expect(insideNodeRuntimeThenBranch).toBe(true);
  });
});
