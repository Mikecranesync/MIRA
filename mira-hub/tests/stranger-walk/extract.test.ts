import { describe, expect, it } from "vitest";
import { viewerTargetOf } from "./extract";

const FILE = "55555555-5555-4555-8555-555555555555";
const target = (src: string | null) => viewerTargetOf({ getAttribute: async () => src });

describe("viewerTargetOf", () => {
  it.each(["", "/hub"])("reads the uploaded-file viewer route under %s", async (base) => {
    await expect(target(`${base}/v3/source/?file=${FILE}&page=19`)).resolves.toEqual({ fileId: FILE, page: "19" });
  });

  it("keeps the old raw-file target for historical walks", async () => {
    await expect(target(`/hub/api/namespace/files/${FILE}/#page=19&zoom=100`)).resolves.toEqual({ fileId: FILE, page: "19" });
  });

  it("records an uploaded file with no usable cited page", async () => {
    await expect(target(`/v3/source/?file=${FILE}&page=19x`)).resolves.toEqual({ fileId: FILE, page: null });
  });

  it.each([
    null,
    `/v3/source/?oem=${FILE}&page=19`,
    `/v3/source/?file=${FILE}&oem=${FILE}&page=19`,
    `/v3/source/?file=not-a-file-id&page=19`,
    `/v3/source/?file=${FILE}&file=${FILE}&page=19`,
    `/unrelated/files/${FILE}/#page=19`,
  ])("does not score %s as an uploaded source", async (src) => {
    await expect(target(src)).resolves.toEqual({ fileId: null, page: null });
  });
});
