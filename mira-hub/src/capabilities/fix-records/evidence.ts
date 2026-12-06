// Wire types shared by the fixes API, Hub, and native client.
export type FixVerificationStatus = "unverified" | "pending_verification" | "verified";

export type FixCitedPage = {
  fileId: string;
  page: number;
  docId?: string | null;
  filename?: string | null;
  printedLabel?: string | null;
  openedAt?: string | null;
  provenance: "page_opened";
};

export type FixEvidence = {
  citedPages: FixCitedPage[];
  photoFileIds: string[];
};

export type FixDraftCorrection = {
  field: string;
  draftValue: string;
  approvedValue: string;
};
