/**
 * Summaries written by the user's MCP client (`lib/policy-mcp.ts`): the
 * strict validator that runs before the lenient normaliser, the lossless
 * paging of the policy text, and the store, which shares the provider
 * path's write. The byte-for-byte contract with the Rust core lives in
 * `core/tests/fixtures/policy-mcp-cases.json`; these pin the behaviour.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import db from "../../lib/db";
import {
  describePolicyMcp,
  describePolicyMcpInstructions,
  listPolicyMcpQueue,
  POLICY_MCP_PAGE_CHARS,
  policyPageBounds,
  readPolicyMcpSource,
  setPolicyMcpEnabled,
  submitPolicyMcpSummary,
  validatePolicyMcpSummary,
} from "../../lib/policy-mcp";
import { POLICY_LENSES } from "../../lib/policy-summary-meta";
import { getPolicyAnalysis } from "../../lib/privacy-policy";
import { resetTestDb, seedTrackedApp } from "../helpers/test-db";

const APP = "1000000101";
const POLICY_URL = "https://example.com/privacy-mcp-test";
const TEXT =
  "We collect your email address. We share data with processors. You can delete your account.";
const sha = (t: string) => createHash("sha256").update(t).digest("hex");

const LENSES = POLICY_LENSES.map(({ key }) => ({
  key,
  rating: "mixed",
  summary: `The policy covers ${key}.`,
}));
const SUMMARY = {
  overview: "The app collects email addresses and shares data with processors.",
  highlights: [
    "Collects email.",
    "Shares with processors.",
    "Lets you delete.",
  ],
  lenses: LENSES,
};

function seedAnalysis(over: Record<string, unknown> = {}): void {
  const row: Record<string, unknown> = {
    app_id: APP,
    policy_url: POLICY_URL,
    status: "source_ready",
    source_text: TEXT,
    source_word_count: 15,
    source_origin: "direct",
    content_hash: sha(TEXT),
    updated_at: 1000,
    run_status: "idle",
    ...over,
  };
  const cols = Object.keys(row);
  db.prepare(
    `INSERT INTO privacy_policy_analyses (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`
  ).run(...cols.map((c) => row[c]));
}

function setup(over: Record<string, unknown> = {}): void {
  resetTestDb();
  seedTrackedApp({ id: APP, privacyPolicyUrl: POLICY_URL });
  seedAnalysis(over);
  setPolicyMcpEnabled({ enabled: true });
}

test("pages lose nothing and never split a surrogate pair", () => {
  const text = `${"a".repeat(POLICY_MCP_PAGE_CHARS - 1)}😀tail`;
  const bounds = policyPageBounds(text);
  assert.deepEqual(bounds, [
    [0, POLICY_MCP_PAGE_CHARS - 1],
    [POLICY_MCP_PAGE_CHARS - 1, text.length],
  ]);
  assert.equal(bounds.map(([s, e]) => text.slice(s, e)).join(""), text);
  assert.deepEqual(policyPageBounds(""), []);
  assert.equal(policyPageBounds("x".repeat(POLICY_MCP_PAGE_CHARS)).length, 1);
  assert.equal(
    policyPageBounds("x".repeat(POLICY_MCP_PAGE_CHARS + 1)).length,
    2
  );
});

test("the validator refuses what the normaliser would paper over", () => {
  assert.deepEqual(validatePolicyMcpSummary(SUMMARY, false), []);
  assert.deepEqual(validatePolicyMcpSummary(null, false), [
    "summary must be an object",
  ]);
  assert.deepEqual(validatePolicyMcpSummary({}, false), [
    "overview must be a non-empty string",
    "highlights must be an array of 3 to 5 strings",
    "lenses must be an array of 8 objects",
  ]);
  assert.deepEqual(
    validatePolicyMcpSummary({ ...SUMMARY, externalReferences: [] }, false),
    ["summary has an unknown key: externalReferences"]
  );
  assert.deepEqual(
    validatePolicyMcpSummary(
      { ...SUMMARY, lenses: [...LENSES.slice(0, 7), LENSES[0]] },
      false
    ),
    [
      "lenses[7].key repeats collection_scope",
      "lenses is missing children_minors",
    ]
  );
  assert.deepEqual(
    validatePolicyMcpSummary(
      { ...SUMMARY, overview: "😀".repeat(1001) },
      false
    ),
    ["overview must be at most 2000 characters"]
  );
});

test("the safety summary is required for a guardian and refused otherwise", () => {
  const safetySummary = { paragraph: "Fine for teens.", concerns: [] };
  assert.deepEqual(validatePolicyMcpSummary(SUMMARY, true), [
    "safetySummary is required",
  ]);
  assert.deepEqual(
    validatePolicyMcpSummary({ ...SUMMARY, safetySummary }, true),
    []
  );
  assert.deepEqual(
    validatePolicyMcpSummary({ ...SUMMARY, safetySummary }, false),
    ["summary has an unknown key: safetySummary"]
  );
});

test("the validator lists at most twenty problems", () => {
  const lenses = Array.from({ length: 30 }, () => ({ key: "x" }));
  assert.equal(
    validatePolicyMcpSummary({ ...SUMMARY, lenses }, false).length,
    20
  );
});

test("the setting gates the queue and reports what is waiting", () => {
  resetTestDb();
  assert.deepEqual(describePolicyMcp().body, {
    enabled: false,
    waiting: 0,
    instructionsVersion: "1-self",
  });
  setup();
  assert.equal(describePolicyMcp().body.waiting, 1);
  const queue = listPolicyMcpQueue(new URLSearchParams());
  assert.equal(queue.status, 200);
  assert.deepEqual(queue.body.items, [
    {
      appId: APP,
      name: "Fixture App",
      developer: "Fixture Developer",
      policyUrl: POLICY_URL,
      contentHash: sha(TEXT),
      charCount: TEXT.length,
      pageCount: 1,
    },
  ]);
  assert.equal(listPolicyMcpQueue(new URLSearchParams("limit=26")).status, 400);
});

test("the source is a wrapped page, refused for a stale hash", () => {
  setup();
  const page = readPolicyMcpSource(
    new URLSearchParams({ appId: APP, contentHash: sha(TEXT) })
  );
  assert.equal(page.status, 200);
  assert.match(
    String(page.body.text),
    /^<<<BEGIN_UNTRUSTED_POLICY_TEXT:[\w-]{20}>>>\nWe collect/
  );
  const stale = readPolicyMcpSource(
    new URLSearchParams({ appId: APP, contentHash: sha("old") })
  );
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, "stale_content_hash");
});

test("a submission is stored like a provider summary, once", () => {
  setup({
    status: "analysis_error",
    summary_json: JSON.stringify(SUMMARY),
    model: "gpt-5-mini",
    analysis_mode: "chunked",
    updated_at: 500,
  });
  const submission = {
    appId: APP,
    contentHash: sha(TEXT),
    model: "claude-sonnet-5.5",
    summary: { ...SUMMARY, overview: "A newer overview." },
  };
  const first = submitPolicyMcpSummary(submission);
  assert.deepEqual(first, {
    status: 200,
    body: { ok: true, appId: APP, status: "ready", unchanged: false },
  });
  const stored = getPolicyAnalysis(APP);
  assert.equal(stored?.status, "ready");
  assert.equal(stored?.model, "mcp:claude-sonnet-5.5");
  assert.equal(stored?.analysisMode, "direct");
  assert.equal(stored?.summary?.overview, "A newer overview.");
  // The failed run's kept summary becomes the previous one.
  assert.equal(stored?.previousSummary?.overview, SUMMARY.overview);
  assert.equal(stored?.previousSummaryAt, 500);

  const retry = submitPolicyMcpSummary(submission);
  assert.equal(retry.body.unchanged, true);
  const other = submitPolicyMcpSummary({ ...submission, model: "other" });
  assert.equal(other.status, 409);
  assert.equal(other.body.code, "not_awaiting_summary");
  const activity = db
    .prepare(
      "SELECT summary FROM activity_log WHERE type = 'policy_summary' AND app_id = ?"
    )
    .all(APP) as Array<{ summary: string }>;
  assert.deepEqual(activity, [{ summary: "Policy summarised by MCP client" }]);
});

test("a submission is refused while a run is in progress", () => {
  setup({ run_status: "running", run_started_at: 1 });
  const result = submitPolicyMcpSummary({
    appId: APP,
    contentHash: sha(TEXT),
    model: "m",
    summary: SUMMARY,
  });
  assert.equal(result.status, 409);
  assert.equal(result.body.code, "run_in_progress");
});

test("setPolicyMcpEnabled refuses non-boolean inputs without flipping the setting", () => {
  resetTestDb();
  for (const bad of [null, "true", {}, { enabled: "true" }, { enabled: 1 }]) {
    const res = setPolicyMcpEnabled(bad);
    assert.equal(res.status, 400);
    assert.equal(res.body.code, "invalid_request");
  }
  assert.equal(describePolicyMcp().body.enabled, false);
});

test("instructions reflect the active audience and include untrusted-input notice", () => {
  resetTestDb();
  const selfRes = describePolicyMcpInstructions();
  assert.equal(selfRes.status, 200);
  assert.equal(selfRes.body.version, "1-self");
  assert.equal(selfRes.body.audience, "self");
  assert.match(String(selfRes.body.taskPrompt), /SECURITY NOTICE:/);
  assert.doesNotMatch(String(selfRes.body.taskPrompt), /safetySummary/);
  const selfSchema = selfRes.body.schema as { required: string[] };
  assert.deepEqual(selfSchema.required, ["overview", "highlights", "lenses"]);

  db.prepare(
    "INSERT OR REPLACE INTO app_settings (key, value) VALUES ('flag.focus.audience', 'guardian')"
  ).run();
  const guardianRes = describePolicyMcpInstructions();
  assert.equal(guardianRes.status, 200);
  assert.equal(guardianRes.body.version, "1-guardian");
  assert.equal(guardianRes.body.audience, "guardian");
  assert.match(String(guardianRes.body.taskPrompt), /safetySummary/);
  const guardianSchema = guardianRes.body.schema as { required: string[] };
  assert.deepEqual(guardianSchema.required, [
    "overview",
    "highlights",
    "lenses",
    "safetySummary",
  ]);
});

test("queue pageCount agrees with source pages when a surrogate pair shifts an exact multiple", () => {
  const shifted = `${"a".repeat(POLICY_MCP_PAGE_CHARS - 1)}😀${"b".repeat(POLICY_MCP_PAGE_CHARS - 1)}`;
  assert.equal(shifted.length, POLICY_MCP_PAGE_CHARS * 2);
  setup({ source_text: shifted, content_hash: sha(shifted) });
  const queue = listPolicyMcpQueue(new URLSearchParams());
  const items = queue.body.items as Array<{
    charCount: number;
    pageCount: number;
  }>;
  assert.equal(items[0].charCount, shifted.length);
  assert.equal(items[0].pageCount, 3);
  const page3 = readPolicyMcpSource(
    new URLSearchParams({ appId: APP, contentHash: sha(shifted), page: "3" })
  );
  assert.equal(page3.status, 200);
  assert.equal(page3.body.pageCount, 3);
  const page4 = readPolicyMcpSource(
    new URLSearchParams({ appId: APP, contentHash: sha(shifted), page: "4" })
  );
  assert.equal(page4.status, 400);
  assert.equal(page4.body.code, "invalid_request");
});

test("the validator rejects prototype-shaped keys and malformed guardian safety summaries", () => {
  const withProto = JSON.parse(
    JSON.stringify(SUMMARY).replace(/^\{/, '{"__proto__":1,')
  );
  assert.deepEqual(validatePolicyMcpSummary(withProto, false), [
    "summary has an unknown key: __proto__",
  ]);
  const badGuardian = {
    ...SUMMARY,
    safetySummary: {
      paragraph: "   ",
      concerns: ["a", "b", "c", "d", "e", "f"],
      extra: true,
    },
  };
  assert.deepEqual(validatePolicyMcpSummary(badGuardian, true), [
    "safetySummary has an unknown key: extra",
    "safetySummary.paragraph must be a non-empty string",
    "safetySummary.concerns must have at most 5 items",
  ]);
});
