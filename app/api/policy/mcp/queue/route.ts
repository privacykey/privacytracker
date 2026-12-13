export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import {
  isPolicyMcpEnabled,
  listPolicyMcpQueue,
  POLICY_MCP_DISABLED,
  type PolicyMcpResponse,
} from "../../../../../lib/policy-mcp";

const send = ({ body, status }: PolicyMcpResponse) =>
  NextResponse.json(body, { status });

/**
 * The captures owed a summary, oldest first, `?limit=` (1–25, default 5)
 * at a time from `?offset=`. Each item names the page count the source
 * route will serve; no text is sent here.
 */
export function GET(request: Request): Response {
  if (!isPolicyMcpEnabled()) {
    return send(POLICY_MCP_DISABLED);
  }
  return send(listPolicyMcpQueue(new URL(request.url).searchParams));
}
