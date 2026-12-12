import { handlePartnerLookup } from "@/lib/partner-api/partner-handler";

export const dynamic = "force-dynamic";

export function GET(request: Request): Promise<Response> {
  return handlePartnerLookup(request, "crosswalk");
}
