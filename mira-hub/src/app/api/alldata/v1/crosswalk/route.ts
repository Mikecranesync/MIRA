import { handlePartnerLookup } from "@/lib/alldata/partner-handler";

export const dynamic = "force-dynamic";

export function GET(request: Request): Promise<Response> {
  return handlePartnerLookup(request, "crosswalk");
}
