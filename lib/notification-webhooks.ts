/**
 * Webhook delivery for notification summaries.
 *
 * Replaces the original "should we add email?" plan with a much
 * simpler primitive: the user pastes a webhook URL (Slack, Discord,
 * Teams, or any generic JSON endpoint), picks a format, and we POST
 * notifications there either immediately or as a daily / weekly
 * batch. No SMTP, no spam concerns, no unsubscribe management.
 *
 * Settings keys touched:
 *   - notification_webhook_url       — the destination ('' = disabled)
 *   - notification_webhook_format    — 'slack' | 'discord' | 'teams' | 'generic'
 *   - notification_webhook_frequency — 'immediate' | 'daily_summary' | 'weekly_summary' | 'off'
 *   - notification_webhook_last_sent — epoch ms of last successful summary post
 *
 * Three call sites today:
 *   1. lib/notifications.ts — `fireWebhookIfConfigured` fires
 *      `postImmediateWebhook` when a new row lands AND frequency is
 *      'immediate': from `createNotification` (policy-text changes, the
 *      dev seed) and after an App Store scrape commits label changes
 *      (lib/scraper.ts).
 *   2. instrumentation.ts — fires `maybePostSummaryWebhook` from the
 *      same 30-min tick that runs the scheduled-sync gate, batching
 *      unread notifications if a day / week has elapsed since the
 *      last summary.
 *   3. app/api/notifications/webhook-test/route.ts — fires
 *      `postWebhookTestPayload` so the wizard's "Test" button can
 *      verify the URL works before the user commits.
 *
 * All POSTs go through `safeFetch` so the same SSRF + size + timeout
 * guards that protect /api/scrape protect us here too.
 */

import { withDatabaseWork } from "./database-work";

import db from "./db";
import { getSetting, setSetting } from "./scheduler";
import { safeFetch } from "./security";

export type WebhookFormat = "slack" | "discord" | "teams" | "generic";
export type WebhookFrequency =
  | "immediate"
  | "daily_summary"
  | "weekly_summary"
  | "off";

const VALID_FORMATS: readonly WebhookFormat[] = [
  "slack",
  "discord",
  "teams",
  "generic",
];
const VALID_FREQUENCIES: readonly WebhookFrequency[] = [
  "immediate",
  "daily_summary",
  "weekly_summary",
  "off",
];

/** One notification row condensed to the fields a webhook payload needs. */
export interface WebhookNotification {
  appName: string | null;
  createdAt: number;
  summary: string;
}

interface WebhookConfig {
  format: WebhookFormat;
  frequency: WebhookFrequency;
  url: string;
}

/**
 * Read the user's current webhook config. Returns null when the URL is
 * empty or the frequency is 'off' — callers should short-circuit on
 * null rather than treating an empty URL as a valid destination.
 */
export function readWebhookConfig(): WebhookConfig | null {
  const url = getSetting("notification_webhook_url", "").trim();
  if (!url) {
    return null;
  }
  const formatRaw = getSetting("notification_webhook_format", "generic");
  const freqRaw = getSetting("notification_webhook_frequency", "immediate");
  const format = (VALID_FORMATS as readonly string[]).includes(formatRaw)
    ? (formatRaw as WebhookFormat)
    : "generic";
  const frequency = (VALID_FREQUENCIES as readonly string[]).includes(freqRaw)
    ? (freqRaw as WebhookFrequency)
    : "immediate";
  if (frequency === "off") {
    return null;
  }
  return { url, format, frequency };
}

/**
 * Slack's three control characters, escaped as Slack's message-formatting
 * guide says to. Without this, text between `<` and `>` in an app name
 * (which the developer chooses) would be read as a link or a mention such
 * as `<!channel>`.
 */
export function escapeSlackText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * The ASCII punctuation Discord's and Teams' Markdown give a meaning to:
 * emphasis, code, spoilers, quotes, headings, lists, masked links
 * (`[text](url)`), mention syntax (`<@id>`) and inline HTML. Each is
 * backslash-escaped, which both render as the plain character.
 */
const MARKDOWN_SPECIAL = /[\\`*_~|<>[\]()#&-]/g;

/** Text shown literally by a Markdown renderer. */
export function escapeMarkdownText(text: string): string {
  return text.replace(MARKDOWN_SPECIAL, "\\$&");
}

/**
 * Discord text: Markdown escaped, and `@everyone` / `@here` broken with a
 * zero-width space so they read as text. The payload also sets
 * `allowed_mentions: { parse: [] }`, so no mention in it can ping anyone.
 */
export function escapeDiscordText(text: string): string {
  return escapeMarkdownText(text).replace(/@(everyone|here)/g, "@\u200b$1");
}

/**
 * Build the platform-specific JSON body for a payload. Slack and
 * Discord both accept a simple `{ text: '...' }` shape, Teams uses
 * MessageCard, generic ships the raw notification list under `data`.
 *
 * Titles and lines carry App Store app names, which the app's developer
 * chooses, so every chat format escapes its own markup: a name can never
 * add a link, a mention or formatting to the message. Generic is JSON
 * for an automation and carries the text unchanged.
 */
function buildPayload(
  format: WebhookFormat,
  title: string,
  lines: readonly string[],
  notifications: readonly WebhookNotification[]
): Record<string, unknown> {
  const text = `${title}\n${lines.join("\n")}`;
  switch (format) {
    case "slack":
      // Slack supports `text` for a basic post; the wizard surfaces a
      // tooltip recommending users paste their channel-specific
      // Incoming Webhook URL rather than a workflow-builder one (the
      // latter requires a schema we'd have to second-guess).
      return { text: escapeSlackText(text) };
    case "discord": {
      // Discord caps `content` at 2000 chars. We slice defensively —
      // anything longer rarely reads well in a chat anyway. The cut is
      // made after escaping, so the escapes cannot push it over the cap.
      const content = escapeDiscordText(text);
      return {
        content: content.length > 1900 ? `${content.slice(0, 1900)}…` : content,
        allowed_mentions: { parse: [] },
      };
    }
    case "teams":
      // Microsoft Teams uses the legacy MessageCard format for
      // Incoming Webhooks. The connector accepts an Adaptive Card via
      // the newer `attachments` shape too, but MessageCard works
      // across Teams + Outlook + Workflow connectors with one payload.
      // Its text fields render Markdown (and some HTML), so each one is
      // escaped.
      return {
        "@type": "MessageCard",
        "@context": "https://schema.org/extensions",
        summary: escapeMarkdownText(title),
        themeColor: "0a84ff",
        title: escapeMarkdownText(title),
        text: escapeMarkdownText(lines.join("\n\n")),
      };
    case "generic":
      // Generic POST — opaque JSON. Includes both the rendered text
      // and the structured rows so a downstream automation can pick
      // the shape it wants.
      return {
        title,
        text,
        notifications: notifications.map((n) => ({
          appName: n.appName,
          summary: n.summary,
          createdAt: n.createdAt,
        })),
      };
  }
}

/**
 * Extract a single human-readable headline from a stored `change_summary`
 * column (which is normally a JSON-encoded `ChangeEntry[]`). Falls back to
 * the raw string when the column isn't a JSON array (e.g. legacy or test
 * rows).
 */
export function summarizeNotificationSummary(raw: string): string {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return raw;
    }
    for (const item of parsed) {
      if (
        item &&
        typeof item === "object" &&
        typeof (item as { description?: unknown }).description === "string"
      ) {
        const desc = (item as { description: string }).description.trim();
        if (desc.length > 0) {
          return desc;
        }
      }
    }
    if (parsed.length === 0) {
      return "No details";
    }
    return `${parsed.length} change${parsed.length === 1 ? "" : "s"}`;
  } catch {
    return raw;
  }
}

/**
 * POST a single immediate notification to the configured webhook.
 * No-op when no webhook is configured or frequency != 'immediate'.
 * Failures are swallowed (logged) — webhook failures must not break
 * the in-app notification write path.
 */
export async function postImmediateWebhook(
  notification: WebhookNotification
): Promise<void> {
  const cfg = readWebhookConfig();
  if (cfg?.frequency !== "immediate") {
    return;
  }
  const title = notification.appName
    ? `📱 ${notification.appName}: ${notification.summary}`
    : `📱 ${notification.summary}`;
  try {
    const result = await postWebhook(
      cfg,
      title,
      [notification.summary],
      [notification]
    );
    if (!result.ok) {
      console.warn(
        "[webhook] immediate POST refused:",
        result.detail ?? `HTTP ${result.status}`
      );
    }
  } catch (err) {
    console.warn("[webhook] immediate POST failed:", err);
  }
}

/**
 * POST a batched summary if enough time has elapsed since the last
 * one. Designed to be called from the existing 30-min scheduler tick
 * — the function self-rate-limits via `notification_webhook_last_sent`
 * so calling it every tick is safe.
 *
 * Returns the number of notifications sent (0 = nothing happened).
 */
export async function maybePostSummaryWebhook(): Promise<number> {
  return withDatabaseWork(postSummaryWhileActive);
}

async function postSummaryWhileActive(): Promise<number> {
  const cfg = readWebhookConfig();
  if (!cfg) {
    return 0;
  }
  if (cfg.frequency !== "daily_summary" && cfg.frequency !== "weekly_summary") {
    return 0;
  }

  const intervalMs =
    cfg.frequency === "daily_summary"
      ? 24 * 60 * 60 * 1000
      : 7 * 24 * 60 * 60 * 1000;
  const now = Date.now();
  const lastSent =
    Number(getSetting("notification_webhook_last_sent", "0")) || 0;
  if (now - lastSent < intervalMs) {
    return 0;
  }

  const since = lastSent > 0 ? lastSent : now - intervalMs;
  const rows = db
    .prepare(
      `SELECT app_name, change_summary, created_at
       FROM notifications
       WHERE created_at >= ? AND COALESCE(stale, 0) = 0
       ORDER BY created_at DESC
       LIMIT 50`
    )
    .all(since) as Array<{
    app_name: string | null;
    change_summary: string;
    created_at: number;
  }>;
  if (rows.length === 0) {
    // Nothing to report — bump the cursor so we don't query the same
    // empty window again every tick.
    setSetting("notification_webhook_last_sent", String(now));
    return 0;
  }

  const notifications: WebhookNotification[] = rows.map((r) => ({
    appName: r.app_name,
    summary: summarizeNotificationSummary(r.change_summary),
    createdAt: r.created_at,
  }));
  const title =
    cfg.frequency === "daily_summary"
      ? `🌙 Daily privacytracker summary — ${rows.length} update${rows.length === 1 ? "" : "s"}`
      : `📅 Weekly privacytracker summary — ${rows.length} update${rows.length === 1 ? "" : "s"}`;
  const lines = notifications.map((n) =>
    n.appName ? `• ${n.appName}: ${n.summary}` : `• ${n.summary}`
  );
  try {
    const result = await postWebhook(cfg, title, lines, notifications);
    if (!result.ok) {
      console.warn(
        "[webhook] summary POST refused:",
        result.detail ?? `HTTP ${result.status}`
      );
      // Don't bump the cursor — next tick will retry the same window.
      return 0;
    }
    setSetting("notification_webhook_last_sent", String(now));
    return rows.length;
  } catch (err) {
    console.warn("[webhook] summary POST failed:", err);
    // Don't bump the cursor — next tick will retry the same window.
    return 0;
  }
}

/**
 * POST a one-off "test" payload, used by the wizard's Test button
 * before the user commits the webhook config. Bypasses the
 * frequency / config-read shortcut so the user can test with the
 * URL they're typing without saving first.
 */
export async function postWebhookTestPayload(
  url: string,
  format: WebhookFormat
): Promise<{ ok: boolean; status: number; detail?: string }> {
  const cfg: WebhookConfig = { url, format, frequency: "immediate" };
  const title = "✅ Webhook test from privacytracker";
  const lines = [
    "This is a test message — your webhook is wired up correctly.",
    "You'll start seeing notification summaries here per your chosen frequency.",
  ];
  try {
    const result = await postWebhook(cfg, title, lines, []);
    return { ok: result.ok, status: result.status, detail: result.detail };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Core POST. Routed through `safeFetch` so the destination URL gets the same
 * SSRF protection as every other outbound fetch: syntactic validation (no
 * file://, no private/loopback IPs, no cloud-metadata hosts) PLUS a
 * resolve-time check that the hostname doesn't *resolve* to a private/metadata
 * IP — closing the DNS-rebinding gap a purely syntactic check can't see. The
 * response read is bounded too. We don't pass `allowPrivateHosts`: a webhook
 * has no business reaching an internal service.
 *
 * `POST` + `redirect: 'manual'` means the body is delivered exactly once and
 * never replayed to a redirect target. 10s timeout — webhooks should respond
 * near-instantly; if Slack/Discord etc. take longer the user has bigger
 * problems than waiting for our POST to time out.
 */
async function postWebhook(
  cfg: WebhookConfig,
  title: string,
  lines: readonly string[],
  notifications: readonly WebhookNotification[]
): Promise<{ ok: boolean; status: number; detail?: string }> {
  const body = JSON.stringify(
    buildPayload(cfg.format, title, lines, notifications)
  );
  const { response } = await safeFetch(cfg.url, {
    method: "POST",
    body,
    headers: { "Content-Type": "application/json" },
    redirect: "manual",
    maxBytes: 64 * 1024,
    maxUrlLength: 512,
    timeoutMs: 10_000,
  });
  return {
    ok: response.ok,
    status: response.status,
    detail: response.ok ? undefined : `HTTP ${response.status}`,
  };
}
