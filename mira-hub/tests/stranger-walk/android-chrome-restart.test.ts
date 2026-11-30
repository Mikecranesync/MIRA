import { describe, expect, it, vi } from "vitest";
import { androidChromeRestart } from "./android-chrome-restart";

const serial = "tablet-stub";
const endpoint = "http://localhost:9333";
const forward = `${serial} tcp:9333 localabstract:chrome_devtools_remote`;
const result = (stdout = "", status = 0, stderr = "") => ({ stdout, status, stderr });

describe("cold-restarting the selected Android Chrome", () => {
  it("requires the endpoint to be a local ADB forward owned by the walking device", () => {
    const adb = vi.fn(() => result("a-different-phone tcp:9333 localabstract:chrome_devtools_remote"));
    expect(() => androidChromeRestart({ serial, endpoint: "http://remote.test:9333" }, adb)).toThrow(/loopback/);
    expect(() => androidChromeRestart({ serial: "", endpoint }, adb)).toThrow(/ANDROID_SERIAL/);
    const chrome = androidChromeRestart({ serial, endpoint }, adb);
    expect(() => chrome.preflight()).toThrow(/forward/);
    expect(adb).toHaveBeenCalledExactlyOnceWith(["forward", "--list"]);
  });

  it("observes the original Chrome stop and a different process start", async () => {
    const adb = vi.fn()
      .mockReturnValueOnce(result(forward))
      .mockReturnValueOnce(result("3021"))
      .mockReturnValueOnce(result(forward))
      .mockReturnValueOnce(result("3021"))
      .mockReturnValueOnce(result())
      .mockReturnValueOnce(result("", 1))
      .mockReturnValueOnce(result("Status: ok"))
      .mockReturnValueOnce(result("3122"));
    const chrome = androidChromeRestart({ serial, endpoint }, adb);
    expect(chrome.preflight()).toBe("3021");
    await expect(chrome.restart()).resolves.toEqual({ serial, beforePid: "3021", afterPid: "3122" });
    expect(adb.mock.calls.slice(2)).toEqual([
      [["forward", "--list"]],
      [["-s", serial, "shell", "pidof", "com.android.chrome"]],
      [["-s", serial, "shell", "am", "force-stop", "--user", "current", "com.android.chrome"]],
      [["-s", serial, "shell", "pidof", "com.android.chrome"]],
      [["-s", serial, "shell", "am", "start", "-W", "--user", "current", "-n", "com.android.chrome/com.google.android.apps.chrome.Main"]],
      [["-s", serial, "shell", "pidof", "com.android.chrome"]],
    ]);
  });

  it("fails when Android reports a launch but Chrome has the original PID", async () => {
    const adb = vi.fn()
      .mockReturnValueOnce(result(forward))
      .mockReturnValueOnce(result("3021"))
      .mockReturnValueOnce(result())
      .mockReturnValueOnce(result("", 1))
      .mockReturnValueOnce(result("Status: ok"))
      .mockReturnValueOnce(result("3021"));
    await expect(androidChromeRestart({ serial, endpoint }, adb).restart()).rejects.toThrow(/new Chrome PID/);
  });

  it("does not relaunch if ADB disconnects while checking that Chrome stopped", async () => {
    const adb = vi.fn()
      .mockReturnValueOnce(result(forward))
      .mockReturnValueOnce(result("3021"))
      .mockReturnValueOnce(result())
      .mockReturnValueOnce(result("", 1, "device offline"));
    await expect(androidChromeRestart({ serial, endpoint }, adb).restart()).rejects.toThrow(/read Chrome PID/);
    expect(adb).toHaveBeenCalledTimes(4);
  });
});
