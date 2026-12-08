// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { canPickNatively, capturePhoto, pickPhoto } = vi.hoisted(() => ({
  canPickNatively: vi.fn(),
  capturePhoto: vi.fn(),
  pickPhoto: vi.fn(),
}));

vi.mock("../../../lib/native-pick", () => ({
  canPickNatively,
  capturePhoto,
  pickPhoto,
}));

import { NativeLookPicker } from "../NativeLookPicker";

beforeEach(() => {
  canPickNatively.mockReset().mockReturnValue(true);
  capturePhoto.mockReset();
  pickPhoto.mockReset();
});

afterEach(cleanup);

describe("B13 F2 — canonical NativeLookPicker adapter", () => {
  it("drives distinct native Camera and Photo library pickers and recovers cleanly after cancellation", async () => {
    const onPhoto = vi.fn();
    capturePhoto.mockResolvedValueOnce(null);
    const libraryFile = new File(["library"], "panel.jpg", { type: "image/jpeg" });
    const cameraFile = new File(["camera"], "look.jpg", { type: "image/jpeg" });
    pickPhoto.mockResolvedValueOnce(libraryFile);
    capturePhoto.mockResolvedValueOnce(cameraFile);

    render(<NativeLookPicker onPhoto={onPhoto} />);

    fireEvent.click(screen.getByRole("button", { name: "Camera" }));
    await waitFor(() => expect(capturePhoto).toHaveBeenCalledWith("look.jpg"));
    expect(pickPhoto).not.toHaveBeenCalled();
    expect(onPhoto).not.toHaveBeenCalled();

    const libraryBtn = screen.getByRole("button", { name: "Photo library" }) as HTMLButtonElement;
    await waitFor(() => expect(libraryBtn.disabled).toBe(false));
    fireEvent.click(libraryBtn);
    await waitFor(() => expect(onPhoto).toHaveBeenCalledWith(libraryFile));
    expect(pickPhoto).toHaveBeenCalledWith("look.jpg");

    fireEvent.click(screen.getByRole("button", { name: "Camera" }));
    await waitFor(() => expect(onPhoto).toHaveBeenCalledWith(cameraFile));
    expect(onPhoto).toHaveBeenCalledTimes(2);
  });

  it("renders nothing on non-native web surfaces", () => {
    canPickNatively.mockReturnValue(false);
    const { container } = render(<NativeLookPicker onPhoto={() => {}} />);
    expect(container.innerHTML).toBe("");
  });

  it("keeps the frozen SensorSheet LookPanel free of Camera / Photo library picker actions", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const source = readFileSync(resolve(here, "../../../screens/SensorSheet.tsx"), "utf8");
    expect(source).not.toContain("Photo library");
    expect(source).not.toContain("openNativePicker");
  });
});
