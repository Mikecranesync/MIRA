import type { Metadata } from "next";
import { MediaReviewStudio } from "./MediaReviewStudio";

export const metadata: Metadata = {
  title: "Media Review & Approval Studio | FactoryLM Hub",
  description:
    "Upload walkaround and PM clips, inspect auto-redacted chapters, approve immutable revisions, and verify offline SHA-256 manifest revocation.",
};

export default function MediaReviewPage() {
  return <MediaReviewStudio />;
}
