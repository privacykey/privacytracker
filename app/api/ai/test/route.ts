export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { requestBodyErrorResponse } from "@/lib/request-body";
import {
  type AIProvider,
  normalizeAiBaseUrl,
  normalizeAiProvider,
  providerRequiresApiKey,
  resolveDefaultBaseUrl,
} from "../../../../lib/ai-config";
import {
  connectionFailureMessage,
  statusFailureMessage,
  transportErrorText,
} from "../../../../lib/ai-connection-errors";
import { resolveSubmittedApiKey } from "../../../../lib/ai-submitted-key";
import {
  adminTokenRequiredForRequest,
  checkRateLimit,
  rateLimitKeyForRequest,
  readBoundedJson,
  recordAudit,
  requestActorIp,
  requestHasValidAdminToken,
  safeFetch,
  validateExternalUrl,
} from "../../../../lib/security";

// Hard cap on how much of the remote endpoint's response we read. Legit
// /models and /v1/models payloads are a few KB; the cap stops a hostile or
// misconfigured internal target from streaming an unbounded body into memory.
const AI_RESPONSE_MAX_BYTES = 1024 * 1024; // 1 MiB

interface TestBody {
  apiKey?: unknown;
  baseUrl?: unknown;
  provider?: unknown;
}

export async function POST(request: Request) {
  const started = Date.now();

  // Tight rate limit — this endpoint makes outbound fetches, so it's a
  // cheap amplifier if left unthrottled.
  const rate = checkRateLimit({
    key: rateLimitKeyForRequest(request, "ai.test"),
    limit: 10,
    windowMs: 60_000,
  });
  if (!rate.allowed) {
    return NextResponse.json(
      { ok: false, message: "Rate limit exceeded. Try again shortly." },
      { status: 429 }
    );
  }

  // This endpoint makes an outbound fetch to a caller-supplied URL, so on a
  // non-local (LAN/public) host it's an SSRF probe primitive. Require the admin
  // token there — localhost installs without a token configured pass straight
  // through, matching the diagnostics routes.
  if (
    adminTokenRequiredForRequest(request) &&
    !requestHasValidAdminToken(request)
  ) {
    recordAudit({
      action: "ai.test.unauthorised",
      actorIp: requestActorIp(request),
      userAgent: request.headers.get("user-agent"),
      success: false,
    });
    return NextResponse.json(
      { ok: false, message: "Admin token required." },
      { status: 401 }
    );
  }

  let body: TestBody;
  try {
    body = await readBoundedJson<TestBody>(request, 16 * 1024);
  } catch (error) {
    const bodyLimitResponse = requestBodyErrorResponse(error);
    if (bodyLimitResponse) {
      return bodyLimitResponse;
    }

    return NextResponse.json(
      { ok: false, message: "Invalid JSON body." },
      { status: 400 }
    );
  }

  const provider = normalizeAiProvider(body.provider);
  const rawBaseUrl =
    typeof body.baseUrl === "string" ? body.baseUrl.trim() : "";

  if (provider === "disabled") {
    return NextResponse.json({
      ok: false,
      message: "Pick an AI provider before testing the connection.",
    });
  }

  const baseUrl = normalizeAiBaseUrl(
    rawBaseUrl || resolveDefaultBaseUrl(provider),
    provider
  );
  // The stored key only ever goes to the endpoint it was saved for.
  const key = resolveSubmittedApiKey(body.apiKey, provider, baseUrl);
  if (!key.ok) {
    return NextResponse.json(
      { ok: false, message: key.message },
      { status: 400 }
    );
  }
  const apiKey = key.apiKey;

  if (providerRequiresApiKey(provider) && !apiKey) {
    return NextResponse.json({
      ok: false,
      message: "An API key is required to test this provider.",
    });
  }

  // SSRF guard. We permit loopback / RFC-1918 here because the whole point
  // of the `custom` provider is to reach Ollama on localhost or a LAN
  // inference box. Metadata endpoints (IMDS / 169.254.0.0/16 / GCP metadata)
  // stay blocked inside validateExternalUrl even with allowPrivateHosts,
  // which is the only really dangerous SSRF target on a cloud host.
  const verdict = validateExternalUrl(baseUrl, {
    maxLength: 512,
    allowPrivateHosts: true,
  });
  if (!verdict.ok) {
    return NextResponse.json({
      ok: false,
      message:
        verdict.error === "private_host"
          ? "The base URL points at a blocked host (cloud metadata endpoints are always blocked)."
          : `Invalid base URL: ${verdict.detail ?? verdict.error}`,
      latencyMs: Date.now() - started,
    });
  }

  try {
    const result = await testProvider({ provider, baseUrl, apiKey });
    const latencyMs = Date.now() - started;
    return NextResponse.json({ ...result, latencyMs });
  } catch (error) {
    return NextResponse.json({
      ok: false,
      message: connectionFailureMessage(transportErrorText(error), baseUrl),
      latencyMs: Date.now() - started,
    });
  }
}

async function testProvider({
  provider,
  baseUrl,
  apiKey,
}: {
  provider: Exclude<AIProvider, "disabled">;
  baseUrl: string;
  apiKey: string;
}): Promise<{
  ok: boolean;
  message: string;
  status?: number;
  modelsCount?: number;
}> {
  if (provider === "anthropic") {
    return pingAnthropic({ baseUrl, apiKey });
  }

  // openai + custom both expose an OpenAI-compatible /models endpoint.
  return pingOpenAiCompatible({ provider, baseUrl, apiKey });
}

async function pingOpenAiCompatible({
  provider,
  baseUrl,
  apiKey,
}: {
  provider: "openai" | "custom";
  baseUrl: string;
  apiKey: string;
}): Promise<{
  ok: boolean;
  message: string;
  status?: number;
  modelsCount?: number;
}> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  // safeFetch bounds the response body, re-validates any redirect hop, and —
  // even with allowPrivateHosts on for Ollama/LAN — blocks a hostname that
  // resolves to a cloud-metadata IP. We never echo the remote body back to the
  // caller (that would make this an internal fingerprinting oracle); the
  // outcome is a generic, status-derived message.
  const { response, body } = await safeFetch(`${baseUrl}/models`, {
    allowPrivateHosts: true,
    headers,
    maxBytes: AI_RESPONSE_MAX_BYTES,
    timeoutMs: 10_000,
  });

  if (!response.ok) {
    return {
      ok: false,
      status: response.status,
      message: statusFailureMessage(response.status, provider, baseUrl),
    };
  }

  let modelsCount: number | undefined;
  try {
    const payload = JSON.parse(body.toString("utf8")) as {
      data?: unknown;
      models?: unknown;
    };
    if (Array.isArray(payload?.data)) {
      modelsCount = payload.data.length;
    } else if (Array.isArray(payload?.models)) {
      modelsCount = payload.models.length;
    }
  } catch {
    // Non-JSON response still counts as "reachable".
  }

  return {
    ok: true,
    status: response.status,
    modelsCount,
    message:
      modelsCount === undefined
        ? "Reachable."
        : `Reachable · ${modelsCount} model${modelsCount === 1 ? "" : "s"} listed.`,
  };
}

async function pingAnthropic({
  baseUrl,
  apiKey,
}: {
  baseUrl: string;
  apiKey: string;
}): Promise<{
  ok: boolean;
  message: string;
  status?: number;
  modelsCount?: number;
}> {
  const { response, body } = await safeFetch(
    `${anthropicApiRoot(baseUrl)}/v1/models?limit=1`,
    {
      allowPrivateHosts: true,
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        Accept: "application/json",
      },
      maxBytes: AI_RESPONSE_MAX_BYTES,
      timeoutMs: 10_000,
    }
  );

  if (!response.ok) {
    return {
      ok: false,
      status: response.status,
      message: statusFailureMessage(response.status, "anthropic", baseUrl),
    };
  }

  let modelsCount: number | undefined;
  try {
    const payload = JSON.parse(body.toString("utf8")) as { data?: unknown };
    if (Array.isArray(payload?.data)) {
      modelsCount = payload.data.length;
    }
  } catch {
    /* noop */
  }

  return {
    ok: true,
    status: response.status,
    modelsCount,
    message:
      modelsCount === undefined
        ? "Reachable."
        : `Reachable · ${modelsCount} model${modelsCount === 1 ? "" : "s"} listed.`,
  };
}

// Failure text is status-only (lib/ai-connection-errors.ts): reflecting
// the remote body would turn this endpoint into an internal-service
// fingerprinting / port-scanning oracle.

function anthropicApiRoot(baseUrl: string): string {
  return baseUrl.replace(/\/v1\/?$/i, "").replace(/\/+$/, "");
}
