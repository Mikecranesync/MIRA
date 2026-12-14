// Vitest coverage for POST /api/equipment-notebooks/[id]/nameplate/recognize.
//
// The two invariants under test:
//   1. The photo is PARKED and LINKED before recognition is attempted — a
//      provider outage must never cost the technician the picture.
//   2. Recognition NEVER writes an identity field on the notebook. The
//      nameplate belongs to a component inside the machine, not the machine.
//
// Run: cd mira-hub && npx vitest run "src/app/api/equipment-notebooks"

import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextResponse } from "next/server";

vi.mock("@/lib/session", () => ({ sessionOr401: vi.fn() }));
vi.mock("@/lib/equipment-notebooks", () => ({
  getNotebook: vi.fn(),
  updateNotebook: vi.fn(),
}));
vi.mock("@/lib/workspace-files", () => ({
  parkOrReuseFile: vi.fn(),
  attachFileToTargets: vi.fn(),
}));
vi.mock("@/lib/nameplate", () => ({
  isRecognizerConfigured: vi.fn(),
  defaultRecognizer: vi.fn(),
}));
vi.mock("@/lib/nameplate/detect", () => ({ resolveRecognitionImage: vi.fn() }));

import { POST } from "../recognize/route";
import { sessionOr401 } from "@/lib/session";
import { getNotebook, updateNotebook } from "@/lib/equipment-notebooks";
import { parkOrReuseFile, attachFileToTargets } from "@/lib/workspace-files";
import { isRecognizerConfigured, defaultRecognizer } from "@/lib/nameplate";
import { resolveRecognitionImage } from "@/lib/nameplate/detect";

const NOTEBOOK_ID = "11111111-2222-3333-4444-555555555555";
const NODE_ID = "99999999-8888-7777-6666-555555555555";
const FILE_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const TENANT_ID = "tenant-aaaa-bbbb";

const session = {
  userId: "u_1",
  tenantId: TENANT_ID,
  email: "x@y",
  status: "trial",
  trialExpiresAt: null,
};

const notebook = {
  id: NOTEBOOK_ID,
  displayName: "Line 3 Case Packer",
  manufacturer: "Nobody Inc",
  model: "RIDE-1",
  nodeId: NODE_ID,
} as never;

const makeParams = (id: string) => ({ params: Promise.resolve({ id }) });

function makeReq(
  opts: { field?: string; name?: string; type?: string; bytes?: number; content?: Uint8Array } = {},
) {
  const fd = new FormData();
  const size = opts.bytes ?? 16;
  // Copy into a fresh buffer: a view over a shared ArrayBufferLike is not a
  // BlobPart (same constraint native-pick documents for base64ToBytes).
  const content = new Uint8Array(opts.content ?? new Uint8Array(size));
  fd.append(
    opts.field ?? "image",
    new File([content.buffer], opts.name ?? "plate.jpg", {
      type: opts.type ?? "image/jpeg",
    }),
  );
  return new Request(`https://hub.test/api/equipment-notebooks/${NOTEBOOK_ID}/nameplate/recognize`, {
    method: "POST",
    body: fd,
  }) as never;
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(sessionOr401).mockResolvedValue(session);
  vi.mocked(getNotebook).mockResolvedValue(notebook);
  vi.mocked(parkOrReuseFile).mockResolvedValue({ fileId: FILE_ID, reused: false, uploadId: null });
  vi.mocked(attachFileToTargets).mockResolvedValue({
    ok: true,
    links: [{ linkId: "link-1", targetType: "equipment_notebook", targetId: NOTEBOOK_ID }],
  });
  vi.mocked(isRecognizerConfigured).mockReturnValue(true);
  // Default: detector contributes nothing — the pre-detector behavior. Tests
  // that exercise the crop path override this per-case.
  vi.mocked(resolveRecognitionImage).mockImplementation(async (base64, mimeType) => ({
    base64,
    mimeType,
    imageSource: { kind: "original_photo" as const },
  }));
});

describe("auth + tenancy", () => {
  it("propagates a 401", async () => {
    vi.mocked(sessionOr401).mockResolvedValue(
      NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    );
    const res = await POST(makeReq(), makeParams(NOTEBOOK_ID));
    expect(res.status).toBe(401);
  });

  it("404s a notebook that belongs to another tenant, without parking anything", async () => {
    vi.mocked(getNotebook).mockResolvedValue(null);
    const res = await POST(makeReq(), makeParams(NOTEBOOK_ID));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "notebook_not_found" });
    expect(parkOrReuseFile).not.toHaveBeenCalled();
  });

  it("404s a malformed notebook id without touching the database", async () => {
    const res = await POST(makeReq(), makeParams("not-a-uuid"));
    expect(res.status).toBe(404);
    expect(getNotebook).not.toHaveBeenCalled();
  });
});

describe("input validation", () => {
  it("400s when no image field is present", async () => {
    const res = await POST(makeReq({ field: "photo" }), makeParams(NOTEBOOK_ID));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("image_required");
  });

  it("415s a non-image upload", async () => {
    const res = await POST(
      makeReq({ name: "manual.pdf", type: "application/pdf" }),
      makeParams(NOTEBOOK_ID),
    );
    expect(res.status).toBe(415);
    expect(parkOrReuseFile).not.toHaveBeenCalled();
  });

  it("415s an SVG — it is scriptable, not a camera photo", async () => {
    const res = await POST(
      makeReq({ name: "plate.svg", type: "image/svg+xml" }),
      makeParams(NOTEBOOK_ID),
    );
    expect(res.status).toBe(415);
  });

  it("413s an image over 8 MB", async () => {
    const res = await POST(makeReq({ bytes: 8 * 1024 * 1024 + 1 }), makeParams(NOTEBOOK_ID));
    expect(res.status).toBe(413);
    expect(parkOrReuseFile).not.toHaveBeenCalled();
  });
});

describe("the photo survives every recognition outcome", () => {
  it("parks + links BEFORE the recognizer-not-configured 503", async () => {
    vi.mocked(isRecognizerConfigured).mockReturnValue(false);
    const res = await POST(makeReq(), makeParams(NOTEBOOK_ID));
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error).toBe("recognizer_not_configured");
    expect(body.fileId).toBe(FILE_ID);
    expect(parkOrReuseFile).toHaveBeenCalledTimes(1);
    expect(attachFileToTargets).toHaveBeenCalledTimes(1);
    // Ordering proof, not just "both happened".
    const parkOrder = vi.mocked(parkOrReuseFile).mock.invocationCallOrder[0];
    const gateOrder = vi.mocked(isRecognizerConfigured).mock.invocationCallOrder[0];
    expect(parkOrder).toBeLessThan(gateOrder);
  });

  it("never presents a fabricated certification mark as observed", async () => {
    // Verbatim from the real Oriental Motor run: the plate carries UL/CE/UK CA
    // and NO RoHS, but the recognizer listed `RoHS` among the lines it claims to
    // have read — a hallucination that corroborates itself in rawText. The
    // response must not let a client render that as something seen on the plate.
    vi.mocked(defaultRecognizer).mockReturnValue({
      name: "together-vision",
      recognize: vi.fn().mockResolvedValue({
        manufacturer: "Orientalmotor",
        model: "DGM200R-AZAC",
        catalogNumber: null,
        equipmentType: "Rotary Actuator",
        confidence: 0.95,
        // The real plate prints "MODEL" above the model string — the anchor
        // the identity promotion gate requires (rawText order per real OCR).
        rawText: ["MODEL", "DGM200R-AZAC", "Orientalmotor", "12A", "UL", "CE", "RoHS"],
      }),
    });

    const res = await POST(makeReq(), makeParams(NOTEBOOK_ID));
    expect(res.status).toBe(200);
    const body = await res.json();

    const marks = body.evidence.filter((f: { field: string }) => f.field === "certification");
    expect(marks.length).toBeGreaterThan(0);
    // No mark may be `observed` off a single vision pass.
    expect(marks.every((m: { status: string }) => m.status !== "observed")).toBe(true);
    expect(body.review.promotable).not.toContain("certification");

    // Identity still flows through untouched — the gate is targeted, not blunt.
    const model = body.evidence.find((f: { field: string }) => f.field === "model");
    expect(model.status).toBe("observed");
    expect(body.review.promotable).toContain("model");

    // The catalog number the recognizer missed is a candidate, never "read".
    const cat = body.evidence.find((f: { field: string }) => f.field === "catalogNumber");
    expect(cat.status).toBe("candidate");
    expect(cat.rawText).toBeNull();
  });

  it("parks + links BEFORE a provider failure, and still reports the fileId on 502", async () => {
    const recognize = vi.fn().mockRejectedValue(new Error("recognizer_provider_error_404?key=abc"));
    vi.mocked(defaultRecognizer).mockReturnValue({ name: "together-vision", recognize });
    const res = await POST(makeReq(), makeParams(NOTEBOOK_ID));
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.fileId).toBe(FILE_ID);
    expect(body.attachment).toEqual({ linkId: "link-1", notebookId: NOTEBOOK_ID });
    // Credential scrub: the ?key= fragment never reaches the client.
    expect(body.error).not.toContain("abc");
    const parkOrder = vi.mocked(parkOrReuseFile).mock.invocationCallOrder[0];
    expect(parkOrder).toBeLessThan(recognize.mock.invocationCallOrder[0]);
  });
});

describe("success", () => {
  it.each([
    ["GS11N-20P2", "GS11N", true],
    ["GS11N-20P25", "GS11N", false],
    ["GS11N‑20P2", "GS11N‑20P2", true],
    ["GS11N-20P2‑5", "GS11N-20P2‑5", false],
    ["GS11N-20P2—5", "GS11N-20P2", false],
  ])("uses the complete model %s from the OCR line", async (model, providerModel, matches) => {
    vi.mocked(defaultRecognizer).mockReturnValue({
      name: "together-vision",
      recognize: vi.fn().mockResolvedValue({
        manufacturer: "AutomationDirect.com",
        model: providerModel,
        rawText: [`MODEL: ${model}`],
      }),
    } as never);

    const result = await (await POST(makeReq(), makeParams(NOTEBOOK_ID))).json();
    expect(result.candidate.model).toBe(model);
    if (matches) {
      expect(result.manualSuggestion).toEqual({
        title: "DURApulse GS10 Drive User Manual, Rev C",
        sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
    } else {
      expect(result.manualSuggestion).toBeNull();
    }
    expect(attachFileToTargets).toHaveBeenCalledTimes(1);
  });

  it.each([
    { field: "model", label: "MODEL" },
    { field: "catalogNumber", label: "CAT" },
  ])("preserves a longer provider $field when the labeled line contains only its prefix", async ({ field, label }) => {
    const longer = "GS11N-20P2‑5";
    vi.mocked(defaultRecognizer).mockReturnValue({
      name: "together-vision",
      recognize: vi.fn().mockResolvedValue({
        manufacturer: "AutomationDirect.com",
        [field]: longer,
        rawText: [`${label}: GS11N-20P2`],
      }),
    });

    const result = await (await POST(makeReq(), makeParams(NOTEBOOK_ID))).json();
    expect(result.candidate[field]).toBe(longer);
    expect(result.manualSuggestion).toBeNull();
  });

  it("withholds the manual when a labeled catalog number extends the reviewed model", async () => {
    const catalogNumber = "GS11N-20P2‑5";
    vi.mocked(defaultRecognizer).mockReturnValue({
      name: "together-vision",
      recognize: vi.fn().mockResolvedValue({
        manufacturer: "AutomationDirect.com",
        model: "GS11N-20P2",
        catalogNumber: "GS11N-20P2",
        rawText: ["MODEL: GS11N-20P2", `P/N: ${catalogNumber}`],
      }),
    });

    const result = await (await POST(makeReq(), makeParams(NOTEBOOK_ID))).json();
    expect(result.candidate.catalogNumber).toBe(catalogNumber);
    expect(result.manualSuggestion).toBeNull();
  });

  it("F2: withholds the reviewed manual when provider and anchored OCR readings materially disagree (O vs 0)", async () => {
    vi.mocked(defaultRecognizer).mockReturnValue({
      name: "together-vision",
      recognize: vi.fn().mockResolvedValue({
        manufacturer: "AutomationDirect.com",
        model: "GS11N-2OP2\u20115",
        rawText: ["MODEL: GS11N\u201120P2 \u20115"],
      }),
    });

    const result = await (await POST(makeReq(), makeParams(NOTEBOOK_ID))).json();
    expect(result.manualSuggestion).toBeNull();
    expect(result.candidate.model).toBe("GS11N\u201120P2 \u20115");
    expect(result.conflictingReadings).toEqual([
      { field: "model", anchored: "GS11N\u201120P2 \u20115", provider: "GS11N-2OP2\u20115" },
    ]);
  });

  const UNICODE_DASH_CASES = [
    { name: "U+002D HYPHEN-MINUS", sep: "\u002D" },
    { name: "U+058A ARMENIAN HYPHEN", sep: "\u058A" },
    { name: "U+05BE HEBREW PUNCTUATION MAQAF", sep: "\u05BE" },
    { name: "U+1400 CANADIAN SYLLABICS HYPHEN", sep: "\u1400" },
    { name: "U+1806 MONGOLIAN TODO SOFT HYPHEN", sep: "\u1806" },
    { name: "U+2010 HYPHEN", sep: "\u2010" },
    { name: "U+2011 NON-BREAKING HYPHEN", sep: "\u2011" },
    { name: "U+2012 FIGURE DASH", sep: "\u2012" },
    { name: "U+2013 EN DASH", sep: "\u2013" },
    { name: "U+2014 EM DASH", sep: "\u2014" },
    { name: "U+2015 HORIZONTAL BAR", sep: "\u2015" },
    { name: "U+2212 MINUS SIGN", sep: "\u2212" },
    { name: "U+2043 HYPHEN BULLET", sep: "\u2043" },
    { name: "U+2E17 DOUBLE OBLIQUE HYPHEN", sep: "\u2E17" },
    { name: "U+2E1A HYPHEN WITH DIAERESIS", sep: "\u2E1A" },
    { name: "U+2E3A TWO-EM DASH", sep: "\u2E3A" },
    { name: "U+2E3B THREE-EM DASH", sep: "\u2E3B" },
    { name: "U+2E40 DOUBLE HYPHEN", sep: "\u2E40" },
    { name: "U+301C WAVE DASH", sep: "\u301C" },
    { name: "U+3030 WAVY DASH", sep: "\u3030" },
    { name: "U+30A0 KATAKANA-HIRAGANA DOUBLE HYPHEN", sep: "\u30A0" },
    { name: "U+FE31 VERTICAL EM DASH", sep: "\uFE31" },
    { name: "U+FE32 VERTICAL EN DASH", sep: "\uFE32" },
    { name: "U+FE58 SMALL EM DASH", sep: "\uFE58" },
    { name: "U+FE63 SMALL HYPHEN-MINUS", sep: "\uFE63" },
    { name: "U+FF0D FULLWIDTH HYPHEN-MINUS", sep: "\uFF0D" },
    { name: "U+10EAD YEZIDI HYPHENATION MARK", sep: "\u{10EAD}" },
  ].flatMap(({ name, sep }) => [
    { label: `${name} (space before)`, raw: `MODEL: GS11N-20P2 ${sep}5 S/N: 998877`, expected: `GS11N-20P2 ${sep}5` },
    { label: `${name} (space after)`, raw: `MODEL: GS11N-20P2${sep} 5 S/N: 998877`, expected: `GS11N-20P2${sep} 5` },
    { label: `${name} (spaces both sides)`, raw: `MODEL: GS11N-20P2 ${sep} 5 S/N: 998877`, expected: `GS11N-20P2 ${sep} 5` },
  ]);

  it.each(UNICODE_DASH_CASES)(
    "F5 class: preserves spaced Unicode dash suffix ($label) and withholds the reviewed manual",
    async ({ raw, expected }) => {
      vi.mocked(defaultRecognizer).mockReturnValue({
        name: "together-vision",
        recognize: vi.fn().mockResolvedValue({
          manufacturer: "AutomationDirect.com",
          model: "GS11N-20P2",
          rawText: [raw],
        }),
      });

      const result = await (await POST(makeReq(), makeParams(NOTEBOOK_ID))).json();
      expect(result.candidate.model).toBe(expected);
      expect(result.manualSuggestion).toBeNull();
      expect(result.conflictingReadings).toBeUndefined();
    },
  );

  it.each([
    { label: "adjacent U+FF0D", rawText: ["MODEL", "GS11N-20P2 \uFF0D5"], expected: "GS11N-20P2 \uFF0D5" },
    { label: "adjacent U+FE63", rawText: ["MODEL", "GS11N-20P2 \uFE635"], expected: "GS11N-20P2 \uFE635" },
    { label: "adjacent U+2043", rawText: ["MODEL", "GS11N-20P2 \u2043 5"], expected: "GS11N-20P2 \u2043 5" },
    {
      label: "F11 wrapped fullwidth suffix on next line",
      rawText: ["MODEL: GS11N-20P2", "\uFF0D5", "S/N: 998877"],
      expected: "GS11N-20P2 \uFF0D5",
    },
    {
      label: "F11 wrapped ASCII suffix on next line",
      rawText: ["MODEL: GS11N-20P2", "-5", "S/N: 998877"],
      expected: "GS11N-20P2 -5",
    },
    {
      label: "F11 wrapped after trailing dash",
      rawText: ["MODEL: GS11N-20P2-", "5", "S/N: 998877"],
      expected: "GS11N-20P2- 5",
    },
    {
      label: "F11 two-line anchor plus wrapped suffix",
      rawText: ["MODEL NO:", "GS11N-20P2", "\uFF0D5", "S/N: 998877"],
      expected: "GS11N-20P2 \uFF0D5",
    },
    {
      label: "F13 wrapped suffix followed by voltage rating",
      rawText: ["MODEL: GS11N-20P2", "\uFF0D5 230V"],
      expected: "GS11N-20P2 \uFF0D5",
    },
  ])(
    "F5/F11: preserves spaced or wrapped Unicode dash suffix ($label) and withholds the reviewed manual",
    async ({ rawText, expected }) => {
      vi.mocked(defaultRecognizer).mockReturnValue({
        name: "together-vision",
        recognize: vi.fn().mockResolvedValue({
          manufacturer: "AutomationDirect.com",
          model: "GS11N-20P2",
          rawText,
        }),
      });

      const result = await (await POST(makeReq(), makeParams(NOTEBOOK_ID))).json();
      expect(result.candidate.model).toBe(expected);
      expect(result.manualSuggestion).toBeNull();
    },
  );

  it.each([
    { label: "F13 control: exact model followed by a voltage rating", rawText: ["MODEL: GS11N-20P2", "230V"] },
    { label: "F11 control: exact model followed only by serial label", rawText: ["MODEL: GS11N-20P2", "S/N: 998877"] },
    { label: "R6 F14: comma with no space before the serial label", rawText: ["MODEL: GS11N-20P2,S/N: 998877"] },
    { label: "R6 F14: semicolon with no space before the serial label", rawText: ["MODEL: GS11N-20P2;SN 998877"] },
    { label: "R6 F14 control: comma and space before the serial label", rawText: ["MODEL: GS11N-20P2, S/N: 998877"] },
    { label: "F12: MODEL NO: qualifier", rawText: ["MODEL NO: GS11N-20P2", "S/N: 998877"] },
    { label: "F12: MODEL NO. qualifier", rawText: ["MODEL NO. GS11N-20P2", "S/N: 998877"] },
    { label: "F12: MODEL NUMBER: qualifier", rawText: ["MODEL NUMBER: GS11N-20P2", "S/N: 998877"] },
    { label: "F12: two-line MODEL NO: label", rawText: ["MODEL NO:", "GS11N-20P2", "S/N: 998877"] },
    { label: "F12: two-line MODEL NUMBER: label", rawText: ["MODEL NUMBER:", "GS11N-20P2", "S/N: 998877"] },
  ])("$label offers the reviewed manual with no false conflict", async ({ rawText }) => {
    vi.mocked(defaultRecognizer).mockReturnValue({
      name: "together-vision",
      recognize: vi.fn().mockResolvedValue({
        manufacturer: "AutomationDirect.com",
        model: "GS11N-20P2",
        rawText,
      }),
    });

    const result = await (await POST(makeReq(), makeParams(NOTEBOOK_ID))).json();
    expect(result.candidate.model).toBe("GS11N-20P2");
    expect(result.conflictingReadings).toBeUndefined();
    expect(result.manualSuggestion).toEqual({
      title: "DURApulse GS10 Drive User Manual, Rev C",
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
  });

  it("F2 control: still offers the reviewed manual for equivalent hyphen spellings of the exact model", async () => {
    vi.mocked(defaultRecognizer).mockReturnValue({
      name: "together-vision",
      recognize: vi.fn().mockResolvedValue({
        manufacturer: "AutomationDirect.com",
        model: "GS11N-20P2",
        rawText: ["MODEL: GS11N\u201120P2"],
      }),
    });

    const result = await (await POST(makeReq(), makeParams(NOTEBOOK_ID))).json();
    expect(result.conflictingReadings).toBeUndefined();
    expect(result.manualSuggestion).toEqual({
      title: "DURApulse GS10 Drive User Manual, Rev C",
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
  });

  it("returns the candidate, raw observation, and the notebook attachment", async () => {
    const candidate = {
      manufacturer: "Allen-Bradley",
      model: "525",
      catalogNumber: "25B-D010N104",
      confidence: 0.82,
      rawText: ["ALLEN-BRADLEY", "POWERFLEX 525"],
    };
    vi.mocked(defaultRecognizer).mockReturnValue({
      name: "together-vision",
      recognize: vi.fn().mockResolvedValue(candidate),
    });

    const res = await POST(makeReq(), makeParams(NOTEBOOK_ID));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.fileId).toBe(FILE_ID);
    expect(body.candidate).toMatchObject({ manufacturer: "Allen-Bradley", model: "525" });
    expect(body.confidence).toBe(0.82);
    expect(body.rawObservation).toMatchObject({
      provider: "together-vision",
      rawText: ["ALLEN-BRADLEY", "POWERFLEX 525"],
    });
    expect(body.attachment).toEqual({ linkId: "link-1", notebookId: NOTEBOOK_ID });
  });

  it("attaches the photo to the notebook with role 'photo'", async () => {
    vi.mocked(defaultRecognizer).mockReturnValue({
      name: "fixture",
      recognize: vi.fn().mockResolvedValue({ manufacturer: "X" }),
    });
    await POST(makeReq(), makeParams(NOTEBOOK_ID));
    expect(attachFileToTargets).toHaveBeenCalledWith(
      TENANT_ID,
      FILE_ID,
      [expect.objectContaining({ targetType: "equipment_notebook", targetId: NOTEBOOK_ID, role: "photo" })],
      expect.anything(),
    );
  });

  it("NEVER writes an identity field on the parent notebook (component, not ride)", async () => {
    vi.mocked(defaultRecognizer).mockReturnValue({
      name: "fixture",
      recognize: vi.fn().mockResolvedValue({ manufacturer: "Allen-Bradley", model: "525" }),
    });
    await POST(makeReq(), makeParams(NOTEBOOK_ID));
    expect(updateNotebook).not.toHaveBeenCalled();
  });
});

describe("detector crop wiring", () => {
  const CROP_B64 = Buffer.from("union-crop-jpeg").toString("base64");
  const DETECTOR = {
    model: "PP-OCRv5_mobile_det",
    regionCount: 13,
    cropBbox: { left: 241, top: 1144, width: 2173, height: 1334 },
    imageWidth: 3000,
    imageHeight: 4000,
    cropRotationDeg: 90,
    ms: 2310,
  };
  const CANDIDATE = {
    manufacturer: "Orientalmotor",
    model: "DGM200R-AZAC",
    catalogNumber: "AZM911AC-D",
    confidence: 0.95,
    rawText: ["MODEL DGM200R-AZAC", "Orientalmotor", "Motor P/N AZM911AC-D", "1.27A"],
  };

  function armCrop() {
    vi.mocked(resolveRecognitionImage).mockResolvedValue({
      base64: CROP_B64,
      mimeType: "image/jpeg",
      imageSource: { kind: "auto_detected_crop" as const, detector: DETECTOR },
    });
  }

  it("recognizer reads the CROP bytes and the response carries crop provenance", async () => {
    armCrop();
    const recognize = vi.fn().mockResolvedValue(CANDIDATE);
    vi.mocked(defaultRecognizer).mockReturnValue({ name: "together-vision", recognize });

    const res = await POST(makeReq(), makeParams(NOTEBOOK_ID));
    expect(res.status).toBe(200);
    expect(recognize).toHaveBeenCalledWith(CROP_B64, "image/jpeg");
    const body = await res.json();
    expect(body.rawObservation.imageSource).toEqual({ kind: "auto_detected_crop", detector: DETECTOR });
  });

  it("the ORIGINAL photo is parked as evidence even when the crop is read", async () => {
    armCrop();
    vi.mocked(defaultRecognizer).mockReturnValue({
      name: "together-vision",
      recognize: vi.fn().mockResolvedValue(CANDIDATE),
    });
    await POST(makeReq(), makeParams(NOTEBOOK_ID));
    // parkOrReuseFile received the untouched upload buffer (16 raw bytes from
    // makeReq), not the crop.
    const parked = vi.mocked(parkOrReuseFile).mock.calls[0][0];
    expect(parked.sizeBytes).toBe(16);
    expect(parked.buffer.equals(Buffer.from(CROP_B64, "base64"))).toBe(false);
  });

  it("detector failure falls back: recognizer reads the original, provenance says original_photo", async () => {
    // Default beforeEach mock IS the fallback contract (resolveRecognitionImage
    // never rejects; it resolves to the original on every failure).
    const recognize = vi.fn().mockResolvedValue(CANDIDATE);
    vi.mocked(defaultRecognizer).mockReturnValue({ name: "together-vision", recognize });
    const res = await POST(makeReq(), makeParams(NOTEBOOK_ID));
    expect(res.status).toBe(200);
    const [b64, mimeArg] = recognize.mock.calls[0];
    expect(Buffer.from(b64, "base64").length).toBe(16); // the original upload
    expect(mimeArg).toBe("image/jpeg");
    expect((await res.json()).rawObservation.imageSource).toEqual({ kind: "original_photo" });
  });

  it("crop-recognition failure retries on the ORIGINAL and reports original_photo provenance", async () => {
    // internet-100: two dense plates whose CROP overflowed the provider while
    // the whole frame parsed fine. Detection may only ever ADD information —
    // a crop that breaks recognition must not cost the photo.
    armCrop();
    const recognize = vi
      .fn()
      .mockRejectedValueOnce(new SyntaxError("Unexpected EOF"))
      .mockResolvedValueOnce(CANDIDATE);
    vi.mocked(defaultRecognizer).mockReturnValue({ name: "together-vision", recognize });
    const res = await POST(makeReq(), makeParams(NOTEBOOK_ID));
    expect(res.status).toBe(200);
    expect(recognize).toHaveBeenCalledTimes(2);
    // Second call read the original upload bytes, not the crop.
    expect(Buffer.from(recognize.mock.calls[1][0], "base64").length).toBe(16);
    expect((await res.json()).rawObservation.imageSource).toEqual({ kind: "original_photo" });
  });

  it("detection NEVER corroborates recognition — evidence is byte-identical crop vs original", async () => {
    // The crop and the reading are one observation chain, not two independent
    // sources. If wiring the detector in changed any fact's status, source, or
    // corroboration list, geometry would be acting as testimony.
    vi.mocked(defaultRecognizer).mockReturnValue({
      name: "together-vision",
      recognize: vi.fn().mockResolvedValue(CANDIDATE),
    });
    const originalRun = await (await POST(makeReq(), makeParams(NOTEBOOK_ID))).json();

    armCrop();
    const cropRun = await (await POST(makeReq(), makeParams(NOTEBOOK_ID))).json();

    expect(cropRun.evidence).toEqual(originalRun.evidence);
    expect(cropRun.review).toEqual(originalRun.review);
    for (const fact of cropRun.evidence) {
      expect(["image", "image_inferred"]).toContain(fact.source);
      expect(fact.corroboration).toEqual([]);
    }
  });
});

describe("picker-mislabeled images (EVID-2: the bytes decide, not the declared MIME)", () => {
  // A real JPEG as Android's picker delivers it: correct bytes, wrong label.
  const JPEG_MAGIC = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

  it("accepts a JPEG declared application/octet-stream, and parks it under its TRUE mime", async () => {
    vi.mocked(defaultRecognizer).mockReturnValue({
      name: "together-vision",
      recognize: vi.fn().mockResolvedValue({
        manufacturer: "Automation Direct",
        model: "GS10",
        catalogNumber: null,
        equipmentType: "VFD",
        confidence: 0.9,
        rawText: ["MODEL", "GS10", "Automation Direct"],
      }),
    } as never);

    const res = await POST(
      makeReq({ type: "application/octet-stream", name: "nameplate.jpg", content: JPEG_MAGIC }),
      makeParams(NOTEBOOK_ID),
    );

    expect(res.status).toBe(200);
    // The effective (sniffed) mime is what gets parked — never octet-stream.
    expect(vi.mocked(parkOrReuseFile).mock.calls[0][0]).toMatchObject({ mimeType: "image/jpeg" });
  });

  it("still 415s bytes that are not an image, whatever the filename claims", async () => {
    const notAnImage = new TextEncoder().encode("#!/bin/sh\necho pwned");
    const res = await POST(
      makeReq({ type: "application/octet-stream", name: "plate.jpg", content: notAnImage }),
      makeParams(NOTEBOOK_ID),
    );
    expect(res.status).toBe(415);
    expect((await res.json()).error).toBe("unsupported_image_type");
  });
});
