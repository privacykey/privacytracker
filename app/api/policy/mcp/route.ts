export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import {
  describePolicyMcp,
  POLICY_MCP_TOGGLE_BODY_LIMIT,
  type PolicyMcpResponse,
  policyMcpInvalidRequest,
  setPolicyMcpEnabled,
} from "../../../../lib/policy-mcp";
import {
  readBoundedJson,
  requestBodyErrorResponse,
} from "../../../../lib/request-body";

const send = ({ body, status }: PolicyMcpResponse) =>
  NextResponse.json(body, { status });

/**
 * Whether the user's MCP client may write policy summaries, how many
 * captures are waiting for one, and the version of the instructions it
 * should follow. Answers whether or not the setting is on; Settings → AI
 * summaries turns it on and off with PUT `{ enabled }`.
 */
export function GET(): Response {
  return send(describePolicyMcp());
}

export async function PUT(request: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await readBoundedJson(request, POLICY_MCP_TOGGLE_BODY_LIMIT);
  } catch (error) {
    return (
      requestBodyErrorResponse(error) ??
      send(policyMcpInvalidRequest((error as Error).message))
    );
  }
  return send(setPolicyMcpEnabled(body));
}
