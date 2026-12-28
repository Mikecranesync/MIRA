import { describe, expect, it } from "vitest";
import {
  CORDOVA_VARIABLES_REL,
  resolveAndroidHome,
  resolveJavaHome,
  runAndroidOfflineTests,
} from "../test-android-offline.mjs";

const MOBILE_ROOT = "/workspace/mira-mobile";
const CORDOVA_PATH = `${MOBILE_ROOT}/${CORDOVA_VARIABLES_REL}`;
const DIST_INDEX = `${MOBILE_ROOT}/dist/index.html`;
const CAP_BIN = `${MOBILE_ROOT}/node_modules/.bin/cap`;
const VITE_BIN = `${MOBILE_ROOT}/node_modules/.bin/vite`;
const GRADLEW = `${MOBILE_ROOT}/android/gradlew`;

describe("test-android-offline clean-checkout bootstrap", () => {
  it("builds dist if absent, creates android assets dir, and runs cap update android before gradlew", () => {
    const calls = [];
    const createdDirs = [];
    let synced = false;
    let builtDist = false;

    const result = runAndroidOfflineTests({
      mobileRoot: MOBILE_ROOT,
      env: { JAVA_HOME: "/jdk-21" },
      existsSync: (p) => {
        if (p === CORDOVA_PATH) return synced;
        if (p === DIST_INDEX) return builtDist;
        return p === CAP_BIN || p === VITE_BIN || p === GRADLEW || p === "/jdk-21";
      },
      mkdirSync: (dir, opts) => {
        createdDirs.push({ dir, recursive: opts?.recursive });
      },
      spawnSync: (cmd, args, opts) => {
        calls.push({ cmd, args, cwd: opts.cwd, javaHome: opts.env?.JAVA_HOME });
        if (cmd === VITE_BIN) builtDist = true;
        if (cmd === CAP_BIN) synced = true;
        return { status: 0, error: null };
      },
    });

    expect(result.ok).toBe(true);
    expect(result.bootstrappedCordova).toBe(true);
    expect(createdDirs).toEqual([
      { dir: `${MOBILE_ROOT}/android/app/src/main/assets`, recursive: true },
    ]);
    expect(calls).toEqual([
      {
        cmd: VITE_BIN,
        args: ["build"],
        cwd: MOBILE_ROOT,
        javaHome: "/jdk-21",
      },
      {
        cmd: CAP_BIN,
        args: ["update", "android"],
        cwd: MOBILE_ROOT,
        javaHome: "/jdk-21",
      },
      {
        cmd: GRADLEW,
        args: ["-p", "android", "testStagingDebugUnitTest", "--offline", "--no-daemon"],
        cwd: MOBILE_ROOT,
        javaHome: "/jdk-21",
      },
    ]);
  });

  it("skips vite build when dist/index.html already exists during cordova bootstrap", () => {
    const calls = [];
    let synced = false;

    const result = runAndroidOfflineTests({
      mobileRoot: MOBILE_ROOT,
      env: { JAVA_HOME: "/jdk-21" },
      existsSync: (p) => {
        if (p === CORDOVA_PATH) return synced;
        return p === DIST_INDEX || p === CAP_BIN || p === GRADLEW || p === "/jdk-21";
      },
      mkdirSync: () => {},
      spawnSync: (cmd, args) => {
        calls.push({ cmd, args });
        if (cmd === CAP_BIN) synced = true;
        return { status: 0, error: null };
      },
    });

    expect(result.ok).toBe(true);
    expect(calls.map((c) => c.cmd)).toEqual([CAP_BIN, GRADLEW]);
  });

  it("skips cap update android when cordova.variables.gradle already exists", () => {
    const calls = [];

    const result = runAndroidOfflineTests({
      mobileRoot: MOBILE_ROOT,
      env: { JAVA_HOME: "/jdk-21" },
      existsSync: (p) => p === CORDOVA_PATH || p === GRADLEW || p === "/jdk-21",
      spawnSync: (cmd, args, opts) => {
        calls.push({ cmd, args, cwd: opts.cwd });
        return { status: 0, error: null };
      },
    });

    expect(result.ok).toBe(true);
    expect(result.bootstrappedCordova).toBe(false);
    expect(calls).toEqual([
      {
        cmd: GRADLEW,
        args: ["-p", "android", "testStagingDebugUnitTest", "--offline", "--no-daemon"],
        cwd: MOBILE_ROOT,
      },
    ]);
  });

  it("fails closed without invoking gradlew when clean checkout has no local cap binary", () => {
    const calls = [];

    const result = runAndroidOfflineTests({
      mobileRoot: MOBILE_ROOT,
      env: { JAVA_HOME: "/jdk-21" },
      existsSync: (p) => p === GRADLEW || p === "/jdk-21",
      spawnSync: (cmd, args) => {
        calls.push({ cmd, args });
        return { status: 0, error: null };
      },
    });

    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.error).toMatch(/cap/i);
    expect(calls).toEqual([]);
  });

  it("propagates cap update android failure and never invokes gradlew", () => {
    const calls = [];

    const result = runAndroidOfflineTests({
      mobileRoot: MOBILE_ROOT,
      env: { JAVA_HOME: "/jdk-21" },
      existsSync: (p) => p === DIST_INDEX || p === CAP_BIN || p === GRADLEW || p === "/jdk-21",
      mkdirSync: () => {},
      spawnSync: (cmd, args) => {
        calls.push({ cmd, args });
        return { status: 2, error: null };
      },
    });

    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(2);
    expect(calls).toHaveLength(1);
    expect(calls[0].cmd).toBe(CAP_BIN);
  });

  it("deduplicates --offline and --no-daemon when custom Gradle tasks include them", () => {
    const calls = [];

    const result = runAndroidOfflineTests({
      mobileRoot: MOBILE_ROOT,
      gradleArgs: ["testProductionDebugUnitTest", "--offline", "--info"],
      env: { JAVA_HOME: "/jdk-21" },
      existsSync: (p) => p === CORDOVA_PATH || p === GRADLEW || p === "/jdk-21",
      spawnSync: (cmd, args) => {
        calls.push({ cmd, args });
        return { status: 0, error: null };
      },
    });

    expect(result.ok).toBe(true);
    expect(calls[0].args).toEqual([
      "-p",
      "android",
      "testProductionDebugUnitTest",
      "--offline",
      "--info",
      "--no-daemon",
    ]);
  });

  it("keeps default testStagingDebugUnitTest task when only Gradle flags are passed", () => {
    const calls = [];

    const result = runAndroidOfflineTests({
      mobileRoot: MOBILE_ROOT,
      gradleArgs: ["--rerun-tasks"],
      env: { JAVA_HOME: "/jdk-21", ANDROID_HOME: "/android-sdk" },
      existsSync: (p) => p === CORDOVA_PATH || p === GRADLEW || p === "/jdk-21" || p === "/android-sdk",
      spawnSync: (cmd, args) => {
        calls.push({ cmd, args });
        return { status: 0, error: null };
      },
    });

    expect(result.ok).toBe(true);
    expect(calls[0].args).toEqual([
      "-p",
      "android",
      "testStagingDebugUnitTest",
      "--rerun-tasks",
      "--offline",
      "--no-daemon",
    ]);
  });

  it("discovers Homebrew OpenJDK 21 when JAVA_HOME is unset", () => {
    const home = resolveJavaHome({
      env: {},
      existsSync: (p) => p === "/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home",
      execFileSync: () => {
        throw new Error("should not shell out when homebrew jdk exists");
      },
    });
    expect(home).toBe("/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home");
  });

  it("discovers macOS default Android SDK path when ANDROID_HOME is unset", () => {
    const sdk = resolveAndroidHome({
      env: { HOME: "/Users/dev" },
      existsSync: (p) => p === "/Users/dev/Library/Android/sdk",
    });
    expect(sdk).toBe("/Users/dev/Library/Android/sdk");
  });

  it("restores tracked capacitor.settings.gradle if cap update rewrites symlinked node_modules paths", () => {
    const files = new Map([
      [`${MOBILE_ROOT}/android/capacitor.settings.gradle`, "ORIGINAL_SETTINGS"],
      [`${MOBILE_ROOT}/android/app/capacitor.build.gradle`, "ORIGINAL_BUILD"],
    ]);
    let synced = false;

    const result = runAndroidOfflineTests({
      mobileRoot: MOBILE_ROOT,
      env: { JAVA_HOME: "/jdk-21", ANDROID_HOME: "/android-sdk" },
      existsSync: (p) => {
        if (p === CORDOVA_PATH) return synced;
        return (
          files.has(p) ||
          p === DIST_INDEX ||
          p === CAP_BIN ||
          p === GRADLEW ||
          p === "/jdk-21" ||
          p === "/android-sdk"
        );
      },
      mkdirSync: () => {},
      readFileSync: (p) => files.get(p),
      writeFileSync: (p, content) => {
        files.set(p, content);
      },
      spawnSync: (cmd) => {
        if (cmd === CAP_BIN) {
          synced = true;
          files.set(`${MOBILE_ROOT}/android/capacitor.settings.gradle`, "SYMLINK_DRIFT");
        }
        return { status: 0, error: null };
      },
    });

    expect(result.ok).toBe(true);
    expect(files.get(`${MOBILE_ROOT}/android/capacitor.settings.gradle`)).toBe("ORIGINAL_SETTINGS");
  });
});
