export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import {
  describePolicyMcpInstructions,
  isPolicyMcpEnabled,
  POLICY_MCP_DISABLED,
  type PolicyMcpResponse,
} from "../../../../../lib/policy-mcp";

const send = ({ body, status }: PolicyMcpResponse) =>
  NextResponse.json(body, { status });

/**
 * What an MCP client needs to write a summary: the system prompt the
 * providers get, the direct-summary task without the app and the policy,
 * and the schema for the active audience.
 */
export function GET(): Response {
  if (!isPolicyMcpEnabled()) {
    return send(POLICY_MCP_DISABLED);
  }
  return send(describePolicyMcpInstructions());
}
