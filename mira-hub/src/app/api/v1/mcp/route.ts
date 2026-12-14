import {
  handlePartnerMcpMethodNotAllowed,
  handlePartnerMcpRequest,
} from "@/lib/partner-api/hosted-mcp";

export const dynamic = "force-dynamic";

export function POST(request: Request): Promise<Response> {
  return handlePartnerMcpRequest(request);
}

export function GET(): Response {
  return handlePartnerMcpMethodNotAllowed();
}

export function DELETE(): Response {
  return handlePartnerMcpMethodNotAllowed();
}

export function PUT(): Response {
  return handlePartnerMcpMethodNotAllowed();
}

export function PATCH(): Response {
  return handlePartnerMcpMethodNotAllowed();
}
