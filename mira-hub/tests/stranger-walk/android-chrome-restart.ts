import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

const CHROME = "com.android.chrome";
const MAIN_ACTIVITY = `${CHROME}/com.google.android.apps.chrome.Main`;

type Adb = (args: string[]) => { status: number | null; stdout: string; stderr: string };

const adbCommand: Adb = (args) =>
  spawnSync(process.env.ADB ?? "adb", args, { encoding: "utf8", timeout: 20_000 });

/** The tablet lease lets the walk stop Chrome on one device. Validate that CDP points to it. */
export function androidChromeRestart({ serial, endpoint }: { serial: string; endpoint: string }, adb = adbCommand) {
  if (!serial.trim()) throw new Error("Physical CV-101 requires ANDROID_SERIAL for the claimed device");
  const url = new URL(endpoint);
  if (url.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    || !url.port || url.pathname !== "/" || url.username || url.password || url.search || url.hash) {
    throw new Error("Physical CV-101 requires a loopback Chrome CDP port");
  }

  const shell = (...args: string[]) => adb(["-s", serial, "shell", ...args]);

  function chromePid(): string | null {
    const { status, stdout, stderr } = shell("pidof", CHROME);
    const pid = stdout?.trim();
    if (status === 1 && !pid && !stderr?.trim()) return null;
    if (status !== 0 || !pid || !/^[1-9]\d*$/.test(pid)) {
      throw new Error("Cannot read Chrome PID from the claimed Android device");
    }
    return pid;
  }

  function preflight(): string {
    const { status, stdout } = adb(["forward", "--list"]);
    const expected = `${serial} tcp:${url.port} localabstract:chrome_devtools_remote`;
    if (status !== 0 || !stdout?.split(/\r?\n/).some((line) => line.trim().split(/\s+/).join(" ") === expected)) {
      throw new Error("The Chrome CDP forward does not belong to the claimed Android device");
    }
    const pid = chromePid();
    if (!pid) throw new Error("Chrome must already be running on the claimed Android device");
    return pid;
  }

  async function restart() {
    const beforePid = preflight();
    if (shell("am", "force-stop", "--user", "current", CHROME).status !== 0) throw new Error("Android could not stop Chrome");
    const stopBy = Date.now() + 3_000;
    while (chromePid() !== null) {
      if (Date.now() >= stopBy) throw new Error("Chrome stayed running after Android force-stop");
      await delay(100);
    }
    const launched = shell("am", "start", "-W", "--user", "current", "-n", MAIN_ACTIVITY);
    if (launched.status !== 0 || !/^Status: ok\r?$/m.test(launched.stdout)) {
      throw new Error("Android did not confirm Chrome relaunched");
    }
    const afterPid = chromePid();
    if (!afterPid || afterPid === beforePid) throw new Error("Android did not report a new Chrome PID");
    return { serial, beforePid, afterPid };
  }

  return { preflight, restart };
}
