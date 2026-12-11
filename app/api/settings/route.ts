export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { requestBodyErrorResponse } from "@/lib/request-body";
import {
  AI_PROVIDERS,
  AI_TIMEOUT_MAX_MS,
  AI_TIMEOUT_MIN_MS,
  AI_TIMEOUT_PHASES,
  AI_TIMEOUT_SETTING_KEYS,
  normalizeAiProvider,
} from "../../../lib/ai-config";
import { DEFAULT_COUNTRY, normalizeCountry } from "../../../lib/region";
import {
  getSetting,
  getSettingsMap,
  type SyncSchedule,
  setSettingsTransactional,
} from "../../../lib/scheduler";
import {
  adminTokenRequiredForRequest,
  checkRateLimit,
  rateLimitKeyForRequest,
  readBoundedJson,
  recordAudit,
  requestActorIp,
  requestHasValidAdminToken,
  validateExternalUrl,
} from "../../../lib/security";

const MASKED_SECRET_VALUE = "__SET__";
const WEBHOOK_MASK = "***";

function maskWebhookPathSegment(segment: string): string {
  const first = segment.at(0);
  return first ? `${first}${WEBHOOK_MASK}` : WEBHOOK_MASK;
}

function maskWebhookUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return "";
  }

  try {
    const url = new URL(trimmed);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";

    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length === 0) {
      return `${url.origin}/${WEBHOOK_MASK}`;
    }

    if (
      url.hostname === "hooks.slack.com" &&
      parts[0] === "services" &&
      parts.length >= 4
    ) {
      return `${url.origin}/services/${maskWebhookPathSegment(
        parts[1]
      )}/${maskWebhookPathSegment(parts[2])}/${WEBHOOK_MASK}`;
    }

    const prefix =
      parts[0] && /^[a-z][a-z0-9._-]{0,24}$/i.test(parts[0])
        ? `${parts[0]}/`
        : "";
    return `${url.origin}/${prefix}${WEBHOOK_MASK}`;
  } catch {
    return "configured";
  }
}

function isMaskedWebhookRoundTrip(
  raw: string,
  storedWebhookUrl: string
): boolean {
  if (raw === MASKED_SECRET_VALUE) {
    return true;
  }
  if (!storedWebhookUrl) {
    return false;
  }
  return raw === maskWebhookUrl(storedWebhookUrl) || raw === "configured";
}

const GET_SETTINGS_KEYS = [
  "ai_api_key",
  "app_country",
  "notification_webhook_url",
  "sync_schedule",
  "last_auto_sync",
  "sync_running",
  "ai_provider",
  "ai_base_url",
  "ai_model",
  "ai_summarize_on_import",
  "ai_debug_logging",
  AI_TIMEOUT_SETTING_KEYS.direct,
  AI_TIMEOUT_SETTING_KEYS.chunk,
  AI_TIMEOUT_SETTING_KEYS.merge,
  "policy_diff_alert_days",
  "policy_scrape_throttle_enabled",
  "policy_scrape_throttle_minutes",
  "policy_scrape_disabled",
  "wayback_show_imported",
  "track_accessibility_labels",
  "queue_show_progress_bar",
  "cfgutil_imported_at",
  "notification_webhook_format",
  "notification_webhook_frequency",
  "notification_quiet_hours_start",
  "notification_quiet_hours_end",
  "background_wizard_completed_at",
  "background_wizard_dismissed_at",
] as const;

export async function GET(request: Request) {
  // Batch all 28 app_settings reads into a single SQLite query.
  const map = getSettingsMap(GET_SETTINGS_KEYS);
  const get = (key: string, def = "") => map.get(key) ?? def;

  // NOTE: ai_api_key is deliberately masked — the settings UI should treat
  // this as "set / not set" rather than a plaintext round-trip. The raw key
  // is still available via the `lib/scheduler` helpers on the server.
  const storedKey = get("ai_api_key", "");
  const storedCountry = get("app_country", "");
  const storedWebhookUrl = get("notification_webhook_url", "");
  return NextResponse.json({
    sync_schedule: get("sync_schedule", "manual"),
    last_auto_sync: get("last_auto_sync", "0"),
    sync_running: get("sync_running", "false"),
    app_country: storedCountry || DEFAULT_COUNTRY,
    app_country_explicit: !!storedCountry,
    ai_provider: normalizeAiProvider(get("ai_provider", "disabled")),
    ai_api_key: storedKey ? "__SET__" : "",
    ai_api_key_set: !!storedKey,
    ai_base_url: get("ai_base_url", ""),
    ai_model: get("ai_model", ""),
    ai_summarize_on_import: get("ai_summarize_on_import", "false"),
    ai_debug_logging: get("ai_debug_logging", "false"),
    ai_timeout_direct_ms: get(AI_TIMEOUT_SETTING_KEYS.direct, ""),
    ai_timeout_chunk_ms: get(AI_TIMEOUT_SETTING_KEYS.chunk, ""),
    ai_timeout_merge_ms: get(AI_TIMEOUT_SETTING_KEYS.merge, ""),
    policy_diff_alert_days: get("policy_diff_alert_days", "90"),
    policy_scrape_throttle_enabled:
      get("policy_scrape_throttle_enabled", "true") !== "false",
    policy_scrape_throttle_minutes: get("policy_scrape_throttle_minutes", "60"),
    policy_scrape_disabled: get("policy_scrape_disabled", "false") === "true",
    wayback_show_imported: get("wayback_show_imported", "true") !== "false",
    track_accessibility_labels:
      get("track_accessibility_labels", "true") !== "false",
    queue_show_progress_bar: get("queue_show_progress_bar", "true") !== "false",
    cfgutil_imported_at: get("cfgutil_imported_at", ""),
    notification_webhook_url: maskWebhookUrl(storedWebhookUrl),
    notification_webhook_url_set: !!storedWebhookUrl,
    notification_webhook_format: get("notification_webhook_format", "generic"),
    notification_webhook_frequency: get(
      "notification_webhook_frequency",
      "immediate"
    ),
    notification_quiet_hours_start: get("notification_quiet_hours_start", ""),
    notification_quiet_hours_end: get("notification_quiet_hours_end", ""),
    background_wizard_completed_at: get("background_wizard_completed_at", ""),
    background_wizard_dismissed_at: get("background_wizard_dismissed_at", ""),
    admin_token_required: adminTokenRequiredForRequest(request),
  });
}

export async function POST(request: Request) {
  const actorIp = requestActorIp(request);
  const userAgent = request.headers.get("user-agent");

  const rate = checkRateLimit({
    key: rateLimitKeyForRequest(request, "settings.write"),
    limit: 30,
    windowMs: 60_000,
  });
  if (!rate.allowed) {
    return NextResponse.json({ error: "Rate limit exceeded" }, { status: 429 });
  }

  if (
    adminTokenRequiredForRequest(request) &&
    !requestHasValidAdminToken(request)
  ) {
    recordAudit({
      action: "settings.write.unauthorised",
      actorIp,
      userAgent,
      success: false,
    });
    return NextResponse.json(
      { error: "Admin token required" },
      { status: 401 }
    );
  }

  let body: Record<string, unknown>;
  try {
    body = await readBoundedJson<Record<string, unknown>>(request, 16 * 1024);
  } catch (error) {
    const bodyLimitResponse = requestBodyErrorResponse(error);
    if (bodyLimitResponse) {
      return bodyLimitResponse;
    }

    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Invalid body" },
      { status: 400 }
    );
  }

  const VALID: SyncSchedule[] = ["manual", "daily", "weekly"];
  // Validate every field before writing anything, then commit all settings
  // atomically in one SQLite transaction so a late validation failure never
  // leaves partial updates behind.
  const pendingWrites: [string, string][] = [];
  const queueWrite = (key: string, value: string) => {
    pendingWrites.push([key, value]);
  };

  if (body.sync_schedule !== undefined) {
    if (!VALID.includes(body.sync_schedule as SyncSchedule)) {
      return NextResponse.json({ error: "Invalid schedule" }, { status: 400 });
    }
    queueWrite("sync_schedule", body.sync_schedule as string);
  }

  if (body.app_country !== undefined) {
    queueWrite("app_country", normalizeCountry(body.app_country));
  }

  if (body.ai_provider !== undefined) {
    if (
      !AI_PROVIDERS.includes(body.ai_provider as (typeof AI_PROVIDERS)[number])
    ) {
      return NextResponse.json(
        { error: "Invalid AI provider" },
        { status: 400 }
      );
    }
    const provider = normalizeAiProvider(body.ai_provider);
    const previousProvider = normalizeAiProvider(
      getSetting("ai_provider", "disabled")
    );
    queueWrite("ai_provider", provider);
    if (provider !== previousProvider) {
      queueWrite("ai_api_key", "");
    }
  }

  if (body.ai_api_key !== undefined) {
    const raw = String(body.ai_api_key ?? "");
    if (raw !== MASKED_SECRET_VALUE) {
      if (raw.length > 512) {
        return NextResponse.json(
          { error: "API key too long" },
          { status: 400 }
        );
      }
      queueWrite("ai_api_key", raw.trim());
    }
  }

  if (body.ai_base_url !== undefined) {
    const raw = String(body.ai_base_url ?? "").trim();
    if (raw === "") {
      queueWrite("ai_base_url", "");
    } else {
      const verdict = validateExternalUrl(raw, {
        maxLength: 512,
        allowPrivateHosts: true,
      });
      if (!verdict.ok) {
        return NextResponse.json(
          { error: `Invalid ai_base_url: ${verdict.detail ?? verdict.error}` },
          { status: 400 }
        );
      }
      queueWrite("ai_base_url", verdict.url!.toString());
    }
  }

  if (body.ai_model !== undefined) {
    const raw = String(body.ai_model ?? "").trim();
    if (raw.length > 200) {
      return NextResponse.json({ error: "ai_model too long" }, { status: 400 });
    }
    queueWrite("ai_model", raw);
  }

  if (body.ai_summarize_on_import !== undefined) {
    queueWrite(
      "ai_summarize_on_import",
      body.ai_summarize_on_import ? "true" : "false"
    );
  }

  if (body.ai_debug_logging !== undefined) {
    queueWrite("ai_debug_logging", body.ai_debug_logging ? "true" : "false");
  }

  for (const phase of AI_TIMEOUT_PHASES) {
    const key = `ai_timeout_${phase}_ms`;
    if (body[key] === undefined) {
      continue;
    }
    const raw = body[key];
    if (raw === "" || raw === null) {
      queueWrite(AI_TIMEOUT_SETTING_KEYS[phase], "");
      continue;
    }
    const parsed = Number(raw);
    if (
      !Number.isFinite(parsed) ||
      parsed < AI_TIMEOUT_MIN_MS ||
      parsed > AI_TIMEOUT_MAX_MS
    ) {
      return NextResponse.json(
        {
          error: `${key} must be between ${AI_TIMEOUT_MIN_MS} and ${AI_TIMEOUT_MAX_MS} ms`,
        },
        { status: 400 }
      );
    }
    queueWrite(AI_TIMEOUT_SETTING_KEYS[phase], String(Math.floor(parsed)));
  }

  if (body.policy_diff_alert_days !== undefined) {
    const raw = Number(body.policy_diff_alert_days);
    if (!Number.isFinite(raw) || raw < 0 || raw > 3650) {
      return NextResponse.json(
        { error: "policy_diff_alert_days must be 0–3650" },
        { status: 400 }
      );
    }
    queueWrite("policy_diff_alert_days", String(Math.floor(raw)));
  }

  if (body.policy_scrape_throttle_enabled !== undefined) {
    queueWrite(
      "policy_scrape_throttle_enabled",
      body.policy_scrape_throttle_enabled ? "true" : "false"
    );
  }

  if (body.policy_scrape_disabled !== undefined) {
    queueWrite(
      "policy_scrape_disabled",
      body.policy_scrape_disabled ? "true" : "false"
    );
  }

  if (body.wayback_show_imported !== undefined) {
    queueWrite(
      "wayback_show_imported",
      body.wayback_show_imported ? "true" : "false"
    );
  }

  if (body.track_accessibility_labels !== undefined) {
    queueWrite(
      "track_accessibility_labels",
      body.track_accessibility_labels ? "true" : "false"
    );
  }

  if (body.queue_show_progress_bar !== undefined) {
    queueWrite(
      "queue_show_progress_bar",
      body.queue_show_progress_bar ? "true" : "false"
    );
  }

  if (body.cfgutil_imported_at !== undefined) {
    const raw = body.cfgutil_imported_at;
    if (raw === "" || raw === null) {
      queueWrite("cfgutil_imported_at", "");
    } else {
      const parsed = Number(raw);
      if (
        !Number.isFinite(parsed) ||
        parsed < 0 ||
        parsed > Date.now() + 60_000
      ) {
        return NextResponse.json(
          {
            error:
              "cfgutil_imported_at must be a recent epoch ms timestamp or empty",
          },
          { status: 400 }
        );
      }
      queueWrite("cfgutil_imported_at", String(Math.floor(parsed)));
    }
  }

  if (body.policy_scrape_throttle_minutes !== undefined) {
    const raw = Number(body.policy_scrape_throttle_minutes);
    if (!Number.isFinite(raw) || raw < 0 || raw > 10_080) {
      return NextResponse.json(
        { error: "policy_scrape_throttle_minutes must be 0–10080" },
        { status: 400 }
      );
    }
    queueWrite("policy_scrape_throttle_minutes", String(Math.floor(raw)));
  }

  if (body.notification_webhook_url !== undefined) {
    const raw = String(body.notification_webhook_url ?? "").trim();
    const storedWebhookUrl = getSetting("notification_webhook_url", "");
    if (isMaskedWebhookRoundTrip(raw, storedWebhookUrl)) {
      // Preserve real URL server-side.
    } else if (raw === "") {
      queueWrite("notification_webhook_url", "");
    } else {
      const verdict = validateExternalUrl(raw, { maxLength: 512 });
      if (!verdict.ok) {
        return NextResponse.json(
          {
            error: `Invalid notification_webhook_url: ${verdict.detail ?? verdict.error}`,
          },
          { status: 400 }
        );
      }
      queueWrite("notification_webhook_url", verdict.url!.toString());
    }
  }

  if (body.notification_webhook_format !== undefined) {
    const VALID_FORMATS = ["slack", "discord", "teams", "generic"] as const;
    const raw = String(
      body.notification_webhook_format ?? "generic"
    ) as (typeof VALID_FORMATS)[number];
    if (!(VALID_FORMATS as readonly string[]).includes(raw)) {
      return NextResponse.json(
        {
          error: `notification_webhook_format must be one of: ${VALID_FORMATS.join(", ")}`,
        },
        { status: 400 }
      );
    }
    queueWrite("notification_webhook_format", raw);
  }

  if (body.notification_webhook_frequency !== undefined) {
    const VALID_FREQS = [
      "immediate",
      "daily_summary",
      "weekly_summary",
      "off",
    ] as const;
    const raw = String(
      body.notification_webhook_frequency ?? "immediate"
    ) as (typeof VALID_FREQS)[number];
    if (!(VALID_FREQS as readonly string[]).includes(raw)) {
      return NextResponse.json(
        {
          error: `notification_webhook_frequency must be one of: ${VALID_FREQS.join(", ")}`,
        },
        { status: 400 }
      );
    }
    queueWrite("notification_webhook_frequency", raw);
  }

  if (body.notification_quiet_hours_start !== undefined) {
    const raw = String(body.notification_quiet_hours_start ?? "").trim();
    if (raw !== "" && !/^([01]\d|2[0-3]):[0-5]\d$/.test(raw)) {
      return NextResponse.json(
        { error: "notification_quiet_hours_start must be HH:MM or empty" },
        { status: 400 }
      );
    }
    queueWrite("notification_quiet_hours_start", raw);
  }

  if (body.notification_quiet_hours_end !== undefined) {
    const raw = String(body.notification_quiet_hours_end ?? "").trim();
    if (raw !== "" && !/^([01]\d|2[0-3]):[0-5]\d$/.test(raw)) {
      return NextResponse.json(
        { error: "notification_quiet_hours_end must be HH:MM or empty" },
        { status: 400 }
      );
    }
    queueWrite("notification_quiet_hours_end", raw);
  }

  if (body.background_wizard_completed_at !== undefined) {
    const raw = body.background_wizard_completed_at;
    if (raw === "" || raw === null) {
      queueWrite("background_wizard_completed_at", "");
    } else {
      const parsed = Number(raw);
      if (!Number.isFinite(parsed) || parsed < 0) {
        return NextResponse.json(
          {
            error:
              "background_wizard_completed_at must be an epoch ms timestamp or empty",
          },
          { status: 400 }
        );
      }
      queueWrite("background_wizard_completed_at", String(Math.floor(parsed)));
    }
  }

  if (body.background_wizard_dismissed_at !== undefined) {
    const raw = body.background_wizard_dismissed_at;
    if (raw === "" || raw === null) {
      queueWrite("background_wizard_dismissed_at", "");
    } else {
      const parsed = Number(raw);
      if (!Number.isFinite(parsed) || parsed < 0) {
        return NextResponse.json(
          {
            error:
              "background_wizard_dismissed_at must be an epoch ms timestamp or empty",
          },
          { status: 400 }
        );
      }
      queueWrite("background_wizard_dismissed_at", String(Math.floor(parsed)));
    }
  }

  setSettingsTransactional(pendingWrites);

  recordAudit({
    action: "settings.write.success",
    actorIp,
    userAgent,
    success: true,
    detail: Object.keys(body).join(","),
  });

  return NextResponse.json({ success: true });
}
