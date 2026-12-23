import { withSession } from "@/lib/auth/route-helpers";
import { proxyVoiceRequest, type VoiceRouteContext } from "@/lib/voice-proxy";

export const dynamic = "force-dynamic";

const handler = withSession<VoiceRouteContext>(async (req, session, ctx) => {
  const { path } = await ctx.params;
  return proxyVoiceRequest(req, session, path ?? []);
});

export const GET = handler;
export const POST = handler;
export const PUT = handler;
export const DELETE = handler;
export const PATCH = handler;
