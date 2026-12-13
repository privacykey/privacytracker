export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import {
  isPolicyMcpEnabled,
  POLICY_MCP_DISABLED,
  type PolicyMcpResponse,
  readPolicyMcpSource,
} from "../../../../../lib/policy-mcp";

const send = ({ body, status }: PolicyMcpResponse) =>
  NextResponse.json(body, { status });

/**
 * One page of a stored policy's text (`?appId=&contentHash=&page=`),
 * wrapped in an untrusted-data block. A hash the row no longer holds is a
 * 409, so a client never summarises text that has since changed.
 */
export function GET(request: Request): Response {
  if (!isPolicyMcpEnabled()) {
    return send(POLICY_MCP_DISABLED);
  }
  return send(readPolicyMcpSource(new URL(request.url).searchParams));
}
