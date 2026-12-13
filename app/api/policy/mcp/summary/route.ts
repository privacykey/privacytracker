export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import {
  isPolicyMcpEnabled,
  POLICY_MCP_DISABLED,
  POLICY_MCP_SUMMARY_BODY_LIMIT,
  type PolicyMcpResponse,
  policyMcpInvalidRequest,
  submitPolicyMcpSummary,
} from "../../../../../lib/policy-mcp";
import {
  readBoundedJson,
  requestBodyErrorResponse,
} from "../../../../../lib/request-body";
import {
  checkRateLimit,
  rateLimitKeyForRequest,
} from "../../../../../lib/security";

const send = ({ body, status }: PolicyMcpResponse) =>
  NextResponse.json(body, { status });

/**
 * An MCP client's summary of one queued policy: `{ appId, contentHash,
 * model, summary }`. Checked strictly, then stored like a provider's
 * summary with `model = 'mcp:<model>'`.
 */
export async function POST(request: Request): Promise<Response> {
  const rate = checkRateLimit({
    key: rateLimitKeyForRequest(request, "policy.mcp.summary"),
    limit: 60,
    windowMs: 60_000,
  });
  if (!rate.allowed) {
    return NextResponse.json(
      { error: "Rate limit exceeded for MCP summaries. Try again shortly." },
      {
        status: 429,
        headers: { "Retry-After": String(Math.ceil(rate.retryAfterMs / 1000)) },
      }
    );
  }
  if (!isPolicyMcpEnabled()) {
    return send(POLICY_MCP_DISABLED);
  }
  let body: unknown;
  try {
    body = await readBoundedJson(request, POLICY_MCP_SUMMARY_BODY_LIMIT);
  } catch (error) {
    return (
      requestBodyErrorResponse(error) ??
      send(policyMcpInvalidRequest((error as Error).message))
    );
  }
  return send(submitPolicyMcpSummary(body));
}
