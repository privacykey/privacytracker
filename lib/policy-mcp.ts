/**
 * Policy summaries written by the user's MCP client (`/api/policy/mcp/*`).
 *
 * A user with a chat subscription but no API key lets their MCP client's
 * model write the summary: privacytracker keeps fetching the policy text,
 * the client pulls the queue of captures owed a summary, reads each text in
 * pages, writes the summary JSON itself and posts it back. The submission
 * is validated strictly (`validatePolicyMcpSummary`, before the lenient
 * `normalizePolicySummary`) and stored like a provider's summary through
 * `persistReadySummary`, with `model = 'mcp:<client model>'`.
 *
 * Not an AI provider: a separate setting (`POLICY_MCP_SETTING_KEY`, off
 * unless set) that can sit beside any provider, because the routes only
 * offer captures that are owed a summary. Mirrored by
 * `core/src/server/policy_mcp.rs`; `core/tests/fixtures/policy-mcp-cases.json`
 * (recorded by `core/scripts/extract-policy-mcp-cases.mjs`) holds the two
 * to the same bytes.
 */
import { recordActivity } from "./activity";
import db from "./db";
import { getActiveFocus } from "./feature-flag-storage";
import {
  canSummariseStoredPolicy,
  POLICY_LENSES,
  POLICY_MCP_MODEL_PREFIX,
  POLICY_MCP_SETTING_KEY,
  POLICY_RATINGS,
} from "./policy-summary-meta";
import {
  buildPolicySummaryTaskPrompt,
  finalSummarySchema,
  getPolicyAnalysisRow,
  normalizePolicySummary,
  POLICY_SYSTEM_PROMPT,
  type PolicyAnalysisRow,
  persistReadySummary,
  wrapUntrustedPolicyText,
} from "./privacy-policy";
import { getSetting, setSetting } from "./scheduler";

/** UTF-16 code units in one page of policy text. */
export const POLICY_MCP_PAGE_CHARS = 40_000;
/** Bumped whenever the task prompt or the schema changes. */
export const POLICY_MCP_INSTRUCTIONS_REVISION = "1";
export const POLICY_MCP_SUMMARY_BODY_LIMIT = 64 * 1024;
export const POLICY_MCP_TOGGLE_BODY_LIMIT = 1024;
export const POLICY_MCP_QUEUE_DEFAULT_LIMIT = 5;
export const POLICY_MCP_QUEUE_MAX_LIMIT = 25;
/** The most validator errors one answer lists. */
const MAX_SUMMARY_ERRORS = 20;

const OVERVIEW_MAX = 2000;
const HIGHLIGHT_MAX = 500;
const LENS_SUMMARY_MAX = 1000;
const SAFETY_PARAGRAPH_MAX = 2000;
const SAFETY_CONCERN_MAX = 500;

const APP_ID_PATTERN = /^\d{1,20}$/;
const CONTENT_HASH_PATTERN = /^[A-Za-z0-9]{1,128}$/;
const MODEL_PATTERN = /^[A-Za-z0-9._:/-]{1,80}$/;

/** A route's answer, for the route file to send as JSON. */
export interface PolicyMcpResponse {
  body: Record<string, unknown>;
  status: number;
}

const ok = (body: Record<string, unknown>): PolicyMcpResponse => ({
  status: 200,
  body,
});
const refuse = (
  status: number,
  code: string,
  error: string
): PolicyMcpResponse => ({ status, body: { error, code } });

export const POLICY_MCP_DISABLED: PolicyMcpResponse = refuse(
  409,
  "mcp_submissions_disabled",
  "Summarising with an MCP client is turned off. Turn it on in Settings → AI summaries."
);

/** The 400 a malformed request answers. */
export function policyMcpInvalidRequest(error: string): PolicyMcpResponse {
  return refuse(400, "invalid_request", error);
}

export function isPolicyMcpEnabled(): boolean {
  return getSetting(POLICY_MCP_SETTING_KEY, "false") === "true";
}

/** `getActiveFocus().audience`, as stored: `self` when unset. */
function activeAudience(): string {
  return getActiveFocus().audience;
}

function instructionsVersion(audience: string): string {
  return `${POLICY_MCP_INSTRUCTIONS_REVISION}-${audience}`;
}

/**
 * The captures owed a summary: those `canSummariseStoredPolicy` accepts
 * unforced (a clean capture waiting for a summary, or whose last summary
 * run found no provider or failed; never an imported excerpt), with text
 * and a hash, and no run in progress.
 */
const ELIGIBLE_WHERE = `a.status IN ('source_ready', 'needs_ai_config', 'analysis_error')
     AND (a.model IS NULL OR a.model != 'imported')
     AND a.source_text IS NOT NULL AND a.source_text != ''
     AND a.content_hash IS NOT NULL AND a.content_hash != ''
     AND (a.run_status IS NULL OR a.run_status != 'running')`;

function countWaiting(): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n
         FROM privacy_policy_analyses a
         JOIN apps p ON p.id = a.app_id
        WHERE ${ELIGIBLE_WHERE}`
    )
    .get() as { n: number };
  return row.n;
}

/** `GET /api/policy/mcp`. */
export function describePolicyMcp(): PolicyMcpResponse {
  return ok({
    enabled: isPolicyMcpEnabled(),
    waiting: countWaiting(),
    instructionsVersion: instructionsVersion(activeAudience()),
  });
}

/** `PUT /api/policy/mcp`, after its body read. */
export function setPolicyMcpEnabled(body: unknown): PolicyMcpResponse {
  const enabled = isPlainObject(body) ? own(body, "enabled") : undefined;
  if (typeof enabled !== "boolean") {
    return policyMcpInvalidRequest("enabled must be true or false");
  }
  setSetting(POLICY_MCP_SETTING_KEY, enabled ? "true" : "false");
  return describePolicyMcp();
}

/**
 * Where each page of `text` starts, and its end: 40,000-unit slices that
 * lose nothing, each ending one unit early where a cut would split a
 * surrogate pair.
 */
export function policyPageBounds(text: string): [number, number][] {
  const bounds: [number, number][] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + POLICY_MCP_PAGE_CHARS, text.length);
    if (end < text.length) {
      const last = text.charCodeAt(end - 1);
      if (last >= 0xd8_00 && last <= 0xdb_ff) {
        end -= 1;
      }
    }
    bounds.push([start, end]);
    start = end;
  }
  return bounds;
}

/**
 * `?name=` as an integer from `min` to `max`: the fallback when absent,
 * null when present but not one.
 */
function intParam(
  params: URLSearchParams,
  name: string,
  fallback: number,
  min: number,
  max: number
): number | null {
  const raw = params.get(name);
  if (raw === null) {
    return fallback;
  }
  if (!/^\d{1,9}$/.test(raw)) {
    return null;
  }
  const value = Number(raw);
  return value >= min && value <= max ? value : null;
}

/** `GET /api/policy/mcp/queue`, once the setting is on. */
export function listPolicyMcpQueue(params: URLSearchParams): PolicyMcpResponse {
  const limit = intParam(
    params,
    "limit",
    POLICY_MCP_QUEUE_DEFAULT_LIMIT,
    1,
    POLICY_MCP_QUEUE_MAX_LIMIT
  );
  if (limit === null) {
    return policyMcpInvalidRequest(
      `limit must be a whole number from 1 to ${POLICY_MCP_QUEUE_MAX_LIMIT}`
    );
  }
  const offset = intParam(params, "offset", 0, 0, 999_999_999);
  if (offset === null) {
    return policyMcpInvalidRequest("offset must be a whole number from 0");
  }
  const rows = db
    .prepare(
      `SELECT a.app_id AS appId, p.name AS name, p.developer AS developer,
              a.policy_url AS policyUrl, a.content_hash AS contentHash,
              a.source_text AS sourceText
         FROM privacy_policy_analyses a
         JOIN apps p ON p.id = a.app_id
        WHERE ${ELIGIBLE_WHERE}
        ORDER BY a.updated_at ASC, a.app_id ASC
        LIMIT ? OFFSET ?`
    )
    .all(limit, offset) as Array<{
    appId: string;
    contentHash: string;
    developer: string | null;
    name: string;
    policyUrl: string;
    sourceText: string;
  }>;
  const items = rows.map((row) => ({
    appId: row.appId,
    name: row.name,
    developer: row.developer ?? null,
    policyUrl: row.policyUrl,
    contentHash: row.contentHash,
    charCount: row.sourceText.length,
    pageCount: policyPageBounds(row.sourceText).length,
  }));
  return ok({ items, total: countWaiting(), limit, offset });
}

/** `GET /api/policy/mcp/instructions`, once the setting is on. */
export function describePolicyMcpInstructions(): PolicyMcpResponse {
  const audience = activeAudience();
  const prompt = audience as "self" | "loved_one" | "guardian";
  return ok({
    version: instructionsVersion(audience),
    audience,
    systemPrompt: POLICY_SYSTEM_PROMPT,
    taskPrompt: buildPolicySummaryTaskPrompt(prompt),
    schema: finalSummarySchema(prompt),
  });
}

/** `GET /api/policy/mcp/source`, once the setting is on. */
export function readPolicyMcpSource(
  params: URLSearchParams
): PolicyMcpResponse {
  const appId = params.get("appId") ?? "";
  if (!APP_ID_PATTERN.test(appId)) {
    return policyMcpInvalidRequest("appId must be a numeric App Store id");
  }
  const contentHash = params.get("contentHash") ?? "";
  if (!CONTENT_HASH_PATTERN.test(contentHash)) {
    return policyMcpInvalidRequest(
      "contentHash must be the hash the queue listed"
    );
  }
  const page = intParam(params, "page", 1, 1, 999_999_999);
  if (page === null) {
    return policyMcpInvalidRequest("page must be a whole number from 1");
  }
  const row = getPolicyAnalysisRow(appId);
  const text = row?.source_text ?? "";
  if (!(row && text)) {
    return refuse(404, "not_found", "No stored policy text for this app");
  }
  if (row.content_hash !== contentHash) {
    return staleContentHash();
  }
  const bounds = policyPageBounds(text);
  if (page > bounds.length) {
    return policyMcpInvalidRequest(
      `page must be from 1 to ${bounds.length} for this policy`
    );
  }
  const [start, end] = bounds[page - 1];
  return ok({
    appId,
    contentHash,
    page,
    pageCount: bounds.length,
    charCount: text.length,
    text: wrapUntrustedPolicyText(text.slice(start, end)),
  });
}

function staleContentHash(): PolicyMcpResponse {
  return refuse(
    409,
    "stale_content_hash",
    "The policy text changed since the queue listed it. Fetch the queue again."
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** An own property only, so nothing is read off the prototype. */
function own(value: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(value, key) ? value[key] : undefined;
}

/** A non-empty string once trimmed, at most `max` units long. */
function checkText(
  errors: string[],
  value: unknown,
  path: string,
  max: number
): void {
  if (typeof value !== "string" || value.trim() === "") {
    errors.push(`${path} must be a non-empty string`);
  } else if (value.trim().length > max) {
    errors.push(`${path} must be at most ${max} characters`);
  }
}

function checkKeys(
  errors: string[],
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      errors.push(`${path} has an unknown key: ${key}`);
    }
  }
}

const LENS_KEYS: readonly string[] = POLICY_LENSES.map((lens) => lens.key);
const RATINGS: readonly string[] = POLICY_RATINGS;

/**
 * The strict check an MCP client's summary must pass before it is
 * normalised: `normalizePolicySummary` never refuses, and would turn `{}`
 * into eight "unclear" lenses. Every problem found, in a fixed order, at
 * most twenty; empty when the summary is acceptable. `guardian` requires
 * the safety summary and allows it; any other audience refuses it.
 */
export function validatePolicyMcpSummary(
  input: unknown,
  guardian: boolean
): string[] {
  if (!isPlainObject(input)) {
    return ["summary must be an object"];
  }
  const errors: string[] = [];
  checkKeys(
    errors,
    input,
    guardian
      ? ["overview", "highlights", "lenses", "safetySummary"]
      : ["overview", "highlights", "lenses"],
    "summary"
  );

  checkText(errors, own(input, "overview"), "overview", OVERVIEW_MAX);

  const highlights = own(input, "highlights");
  if (Array.isArray(highlights)) {
    if (highlights.length < 3 || highlights.length > 5) {
      errors.push("highlights must have 3 to 5 items");
    }
    highlights.forEach((item, index) => {
      checkText(errors, item, `highlights[${index}]`, HIGHLIGHT_MAX);
    });
  } else {
    errors.push("highlights must be an array of 3 to 5 strings");
  }

  const lenses = own(input, "lenses");
  if (Array.isArray(lenses)) {
    if (lenses.length !== LENS_KEYS.length) {
      errors.push(`lenses must have exactly ${LENS_KEYS.length} items`);
    }
    const seen = new Set<string>();
    lenses.forEach((lens, index) => {
      const path = `lenses[${index}]`;
      if (!isPlainObject(lens)) {
        errors.push(`${path} must be an object`);
        return;
      }
      checkKeys(errors, lens, ["key", "rating", "summary"], path);
      const key = own(lens, "key");
      if (typeof key !== "string" || !LENS_KEYS.includes(key)) {
        errors.push(`${path}.key must be one of: ${LENS_KEYS.join(", ")}`);
      } else if (seen.has(key)) {
        errors.push(`${path}.key repeats ${key}`);
      } else {
        seen.add(key);
      }
      const rating = own(lens, "rating");
      if (typeof rating !== "string" || !RATINGS.includes(rating)) {
        errors.push(`${path}.rating must be one of: ${RATINGS.join(", ")}`);
      }
      checkText(
        errors,
        own(lens, "summary"),
        `${path}.summary`,
        LENS_SUMMARY_MAX
      );
    });
    for (const key of LENS_KEYS) {
      if (!seen.has(key)) {
        errors.push(`lenses is missing ${key}`);
      }
    }
  } else {
    errors.push(`lenses must be an array of ${LENS_KEYS.length} objects`);
  }

  if (guardian) {
    const safety = own(input, "safetySummary");
    if (safety === undefined) {
      errors.push("safetySummary is required");
    } else if (isPlainObject(safety)) {
      checkKeys(errors, safety, ["paragraph", "concerns"], "safetySummary");
      checkText(
        errors,
        own(safety, "paragraph"),
        "safetySummary.paragraph",
        SAFETY_PARAGRAPH_MAX
      );
      const concerns = own(safety, "concerns");
      if (Array.isArray(concerns)) {
        if (concerns.length > 5) {
          errors.push("safetySummary.concerns must have at most 5 items");
        }
        concerns.forEach((item, index) => {
          checkText(
            errors,
            item,
            `safetySummary.concerns[${index}]`,
            SAFETY_CONCERN_MAX
          );
        });
      } else {
        errors.push(
          "safetySummary.concerns must be an array of up to 5 strings"
        );
      }
    } else {
      errors.push("safetySummary must be an object");
    }
  }
  return errors.slice(0, MAX_SUMMARY_ERRORS);
}

/** Owed a summary: what the queue lists, but for a run in progress. */
function awaitingSummary(row: PolicyAnalysisRow): boolean {
  return (
    Boolean(row.content_hash) &&
    canSummariseStoredPolicy({
      force: false,
      hasSourceText: Boolean(row.source_text),
      model: row.model,
      status: row.status,
    })
  );
}

/** `POST /api/policy/mcp/summary`, once the setting is on and the body read. */
export function submitPolicyMcpSummary(body: unknown): PolicyMcpResponse {
  if (!isPlainObject(body)) {
    return policyMcpInvalidRequest("The request body must be a JSON object");
  }
  const appId = own(body, "appId");
  if (typeof appId !== "string" || !APP_ID_PATTERN.test(appId)) {
    return policyMcpInvalidRequest("appId must be a numeric App Store id");
  }
  const contentHash = own(body, "contentHash");
  if (
    typeof contentHash !== "string" ||
    !CONTENT_HASH_PATTERN.test(contentHash)
  ) {
    return policyMcpInvalidRequest(
      "contentHash must be the hash the queue listed"
    );
  }
  const model = own(body, "model");
  if (typeof model !== "string" || !MODEL_PATTERN.test(model)) {
    return policyMcpInvalidRequest(
      "model must be 1 to 80 letters, digits or . _ : / -"
    );
  }
  const summary = own(body, "summary");
  const errors = validatePolicyMcpSummary(
    summary,
    activeAudience() === "guardian"
  );
  if (errors.length > 0) {
    return {
      status: 400,
      body: {
        error: "The summary does not match the schema.",
        code: "invalid_summary",
        errors,
      },
    };
  }

  const summaryJson = JSON.stringify(normalizePolicySummary(summary));
  const storedModel = `${POLICY_MCP_MODEL_PREFIX}${model}`;
  // The hash check, the eligibility check and the write see one state.
  return db.transaction((): PolicyMcpResponse => {
    const app = db.prepare("SELECT name FROM apps WHERE id = ?").get(appId) as
      | { name: string }
      | undefined;
    const row = getPolicyAnalysisRow(appId);
    if (!(app && row)) {
      return refuse(404, "not_found", "No stored policy for this app");
    }
    if (row.content_hash !== contentHash) {
      return staleContentHash();
    }
    // A retry of a submission that already landed changes nothing.
    if (
      row.status === "ready" &&
      row.model === storedModel &&
      row.summary_json === summaryJson
    ) {
      return ok({ ok: true, appId, status: "ready", unchanged: true });
    }
    if (row.run_status === "running") {
      return refuse(
        409,
        "run_in_progress",
        "privacytracker is working on this policy. Try again shortly."
      );
    }
    if (!awaitingSummary(row)) {
      return refuse(
        409,
        "not_awaiting_summary",
        "This policy is not waiting for a summary."
      );
    }
    const now = Date.now();
    persistReadySummary(row, {
      policyUrl: row.policy_url,
      mode: "direct",
      summaryJson,
      model: storedModel,
      updatedAt: now,
      lastRunLogJson: JSON.stringify([
        {
          phase: "mcp-summary",
          at: now,
          note: `Summary submitted by your MCP client (${model}).`,
        },
      ]),
    });
    recordActivity({
      type: "policy_summary",
      status: "ok",
      appId,
      appName: app.name,
      summary: "Policy summarised by MCP client",
      detail: {
        phase: "mcp",
        resultStatus: "ready",
        policyUrl: row.policy_url,
        model: storedModel,
      },
      startedAt: now,
    });
    return ok({ ok: true, appId, status: "ready", unchanged: false });
  })();
}
