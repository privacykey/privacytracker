/**
 * MCP-summary oracle for the Rust core.
 *
 * Runs the REAL route handlers under `app/api/policy/mcp/` — the setting
 * (`GET`/`PUT /api/policy/mcp`), the queue, the instructions, the paged
 * source and the summary submission — each request built as a client
 * sends it: the submission's rate limit, the 409 every route but the first
 * answers while the setting is off, the bounded body read with its 413,
 * the envelope and the strict summary validator, and the store through
 * `persistReadySummary` with its previous-summary rotation and activity
 * row. Nothing here touches the network.
 *
 * Recorded per case: the response as it went over the wire (status,
 * Content-Type, Retry-After and the body text, or a throw Next would
 * answer with a bare 500), every write in order with its transaction
 * markers, and five tables.
 *
 * Randomness and time are pinned as in the summariser's oracle: counted
 * ids and nonces sharing one counter, and a frozen clock.
 */
process.env.TZ = "UTC";

import nodeCrypto from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";

const dir = mkdtempSync(path.join(tmpdir(), "pt-policy-mcp-oracle-"));
process.env.PRIVACYTRACKER_DATA_DIR = dir;
process.env.PRIVACYTRACKER_BIND_HOST = "127.0.0.1";
process.env.PRIVACYTRACKER_TRUST_PROXY = "1";
process.env.NEXT_PHASE = "phase-test";
process.env.NEXT_RUNTIME = "nodejs";
process.env.WORKER_DISABLED = "1";
delete process.env.AUDITOR_ADMIN_TOKEN;
delete process.env.PRIVACYTRACKER_RUNTIME;

const BASE_NOW = Date.UTC(2026, 11, 1, 12);
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
let now = BASE_NOW;
const RealDate = Date;
globalThis.Date = class extends RealDate {
  constructor(...a) {
    super(...(a.length ? a : [now]));
  }
  static now() {
    return now;
  }
  static UTC(...a) {
    return RealDate.UTC(...a);
  }
  static parse(s) {
    return RealDate.parse(s);
  }
};

let idCounter = 0;
const nextId = () =>
  `00000000-0000-4000-8000-${String(++idCounter).padStart(12, "0")}`;
Object.defineProperty(globalThis.crypto, "randomUUID", {
  value: nextId,
  configurable: true,
  writable: true,
});
nodeCrypto.randomUUID = nextId;
const realRandomBytes = nodeCrypto.randomBytes;
nodeCrypto.randomBytes = (size, ...rest) =>
  size === 15
    ? Buffer.from(String(++idCounter).padStart(20, "0"), "base64url")
    : realRandomBytes(size, ...rest);
syncBuiltinESMExports();

const { default: db } = await import("../../lib/db.ts");
let recording = null;
const realPrepare = db.prepare.bind(db);
const realTransaction = db.transaction.bind(db);
db.prepare = (sql) => {
  const stmt = realPrepare(sql);
  const run = stmt.run.bind(stmt);
  stmt.run = (...params) => {
    if (recording) {
      recording.push({ sql, params });
    }
    return run(...params);
  };
  return stmt;
};
db.transaction = (fn) => {
  const tx = realTransaction(fn);
  return (...args) => {
    if (recording) {
      recording.push({ sql: "BEGIN", params: [] });
    }
    try {
      const out = tx(...args);
      if (recording) {
        recording.push({ sql: "COMMIT", params: [] });
      }
      return out;
    } catch (error) {
      if (recording) {
        recording.push({ sql: "ROLLBACK", params: [] });
      }
      throw error;
    }
  };
};

const STATUS = "/api/policy/mcp";
const QUEUE = "/api/policy/mcp/queue";
const INSTRUCTIONS = "/api/policy/mcp/instructions";
const SOURCE = "/api/policy/mcp/source";
const SUMMARY = "/api/policy/mcp/summary";
const status = await import("../../app/api/policy/mcp/route.ts");
const ROUTES = {
  [`GET ${STATUS}`]: status.GET,
  [`PUT ${STATUS}`]: status.PUT,
  [`GET ${QUEUE}`]: (await import("../../app/api/policy/mcp/queue/route.ts"))
    .GET,
  [`GET ${INSTRUCTIONS}`]: (
    await import("../../app/api/policy/mcp/instructions/route.ts")
  ).GET,
  [`GET ${SOURCE}`]: (await import("../../app/api/policy/mcp/source/route.ts"))
    .GET,
  [`POST ${SUMMARY}`]: (
    await import("../../app/api/policy/mcp/summary/route.ts")
  ).POST,
};

const TABLES = db
  .prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
  )
  .all()
  .map((r) => r.name);
const wipe = () => {
  db.pragma("foreign_keys = OFF");
  for (const name of TABLES) {
    db.exec(`DELETE FROM "${name}"`);
  }
  db.pragma("foreign_keys = ON");
};
const DUMPED = [
  "privacy_policy_analyses",
  "activity_log",
  "app_settings",
  "audit_log",
  "apps",
];
const dump = () =>
  Object.fromEntries(
    DUMPED.map((t) => [
      t,
      db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all(),
    ])
  );

// ── Fixtures ─────────────────────────────────────────────────────────
const APP = "1000000001";
const P = "https://example.com/privacy";
const SHORT = [
  "We collect your name, email address and device identifiers when you create an account.",
  "We share information with service providers who process it on our behalf.",
  "We use cookies and analytics tools to understand how the app is used.",
  "You may request deletion of your personal information at any time.",
].join("\n\n");
const PAGE = 40_000;
// Two pages: the second holds the one unit past the first.
const TWO_PAGES = `${"a".repeat(PAGE)}b`;
// A cut at 40,000 would split the emoji's surrogate pair, so the first
// page ends one unit early and the second starts with the whole pair.
const SPLIT_PAIR = `${"c".repeat(PAGE - 1)}😀${"d".repeat(10)}`;
// Carriage returns are dropped inside the untrusted block, as the prompts
// drop them.
const CRLF = "First line.\r\nSecond line.\r\n\r\nLast line.";

const sha = (t) => nodeCrypto.createHash("sha256").update(t).digest("hex");
const words = (t) => (t ? t.split(/\s+/).filter(Boolean).length : 0);
const sql = (text, ...params) => ({ sql: text, params });
const insert = (table, row) => {
  const cols = Object.keys(row);
  return sql(
    `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
    ...cols.map((c) => row[c])
  );
};
const app = (id = APP, over = {}) =>
  insert("apps", {
    id,
    name: `Policy Fixture ${id.slice(-2)}`,
    url: `https://apps.apple.com/us/app/fixture/id${id}`,
    iconUrl: "",
    developer: "Fixture Developer",
    privacyPolicyUrl: P,
    firstSeen: BASE_NOW - 30 * DAY,
    lastSynced: BASE_NOW - DAY,
    changeCount: 0,
    ...over,
  });
const setting = (key, value) =>
  sql(
    "INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)",
    key,
    value
  );
const ON = setting("policy_mcp_submissions_enabled", "true");
const OFF = setting("policy_mcp_submissions_enabled", "false");
const GUARDIAN = setting("flag.focus.audience", "guardian");
const analysis = (over = {}) => {
  const text = over.source_text ?? SHORT;
  return insert("privacy_policy_analyses", {
    app_id: APP,
    policy_url: P,
    status: "source_ready",
    source_title: "example.com",
    source_content_type: "text/plain; charset=utf-8",
    source_text: text,
    source_word_count: words(text),
    source_origin: "direct",
    source_final_url: P,
    content_hash: text ? sha(text) : null,
    analysis_mode: null,
    summary_json: null,
    previous_summary_json: null,
    previous_summary_at: null,
    model: null,
    error: null,
    updated_at: BASE_NOW - 2 * DAY,
    last_run_log: '[{"phase":"fetch","at":1}]',
    source_fetched_at: BASE_NOW - 2 * DAY,
    run_status: "idle",
    run_started_at: null,
    ...over,
  });
};

const LENS_KEYS = [
  "collection_scope",
  "product_use",
  "ads_marketing",
  "third_party_sharing",
  "tracking_analytics",
  "user_controls",
  "data_retention",
  "children_minors",
];
const RATING_CYCLE = ["favorable", "mixed", "concerning", "unclear"];
const LENSES = LENS_KEYS.map((key, i) => ({
  key,
  rating: RATING_CYCLE[i % 4],
  summary: `The policy describes ${key.replace(/_/g, " ")} in plain terms.`,
}));
const SUMMARY_OK = {
  overview:
    "The app collects account and device data and shares it with service providers.",
  highlights: [
    "Collects name, email and device identifiers.",
    "Shares data with service providers.",
    "Uses cookies and analytics.",
  ],
  lenses: LENSES,
};
const SAFETY = {
  paragraph: "Nothing in the policy is aimed at children.",
  concerns: ["Analytics run by default."],
};
const OLD_SUMMARY = JSON.stringify({
  overview: "An older summary.",
  highlights: ["One.", "Two.", "Three."],
  lenses: LENSES,
});
const submission = (over = {}) => ({
  appId: APP,
  contentHash: sha(SHORT),
  model: "claude-sonnet-5.5",
  summary: SUMMARY_OK,
  ...over,
});
const withSummary = (over) =>
  submission({ summary: { ...SUMMARY_OK, ...over } });

const quiet = ["error", "warn", "info", "log"];
const silence = () => {
  const saved = quiet.map((k) => [k, console[k]]);
  for (const k of quiet) {
    console[k] = () => {};
  }
  return () => {
    for (const [k, fn] of saved) {
      console[k] = fn;
    }
  };
};

const cases = [];
let ipCounter = 0;
async function route(
  name,
  {
    method = "GET",
    path: path_,
    setup = [],
    json: payload,
    raw,
    contentLength,
    repeat = 1,
  }
) {
  wipe();
  now = BASE_NOW;
  idCounter = 0;
  recording = null;
  for (const s of setup) {
    db.prepare(s.sql).run(...s.params);
  }
  ipCounter += 1;
  const headers = {
    "x-forwarded-for": `10.8.${ipCounter}.7`,
    "user-agent": "policy-mcp-oracle/1.0",
    ...(method === "GET" ? {} : { "content-type": "application/json" }),
  };
  if (contentLength !== undefined) {
    headers["content-length"] = String(contentLength);
  }
  const body = payload === undefined ? (raw ?? null) : JSON.stringify(payload);
  const route_ = path_.split("?")[0];
  const handler = ROUTES[`${method} ${route_}`];
  if (!handler) {
    throw new Error(`${name}: no handler for ${method} ${route_}`);
  }
  const stream = [];
  const restore = silence();
  let expected;
  recording = stream;
  try {
    for (let i = 0; i < repeat; i++) {
      const request = new NextRequest(`http://127.0.0.1:3000${path_}`, {
        method,
        headers,
        body,
      });
      try {
        const response = await handler(request);
        expected = {
          status: response.status,
          type: response.headers.get("content-type"),
          retryAfter: response.headers.get("retry-after"),
          body: await response.text(),
        };
      } catch (error) {
        // A throw is Next's generic 500; only the status is contractual.
        expected = {
          status: 500,
          type: null,
          retryAfter: null,
          body: "",
          thrown: String(error?.message ?? error),
        };
      }
    }
  } finally {
    recording = null;
    restore();
  }
  cases.push({
    name,
    method,
    route: route_,
    path: path_,
    now: BASE_NOW,
    setup,
    headers,
    body,
    repeat,
    stream,
    rows: dump(),
    expected,
  });
}

const post = (name, opts) =>
  route(name, { method: "POST", path: SUMMARY, ...opts });
const src = (query) => `${SOURCE}?${new URLSearchParams(query).toString()}`;

try {
  // ══ The setting ═══════════════════════════════════════════════════
  await route("status: off unless set, with one capture waiting", {
    path: STATUS,
    setup: [app(), analysis()],
  });
  await route("status: on, in guardian mode", {
    path: STATUS,
    setup: [app(), analysis(), ON, GUARDIAN],
  });
  await route("status: a stored 'false' is off", {
    path: STATUS,
    setup: [OFF],
  });
  await route("toggle: turned on", {
    method: "PUT",
    path: STATUS,
    json: { enabled: true },
    setup: [app(), analysis()],
  });
  await route("toggle: turned off", {
    method: "PUT",
    path: STATUS,
    json: { enabled: false },
    setup: [ON],
  });
  await route("toggle: a string is not a boolean", {
    method: "PUT",
    path: STATUS,
    json: { enabled: "true" },
  });
  await route("toggle: a missing flag", {
    method: "PUT",
    path: STATUS,
    json: {},
  });
  await route("toggle: an array body", {
    method: "PUT",
    path: STATUS,
    raw: "[true]",
  });
  await route("toggle: an empty body", { method: "PUT", path: STATUS });
  await route("toggle: an unparseable body", {
    method: "PUT",
    path: STATUS,
    raw: "{nope",
  });
  await route("toggle: whitespace only", {
    method: "PUT",
    path: STATUS,
    raw: "   ",
  });
  await route("toggle: a declared body over the cap", {
    method: "PUT",
    path: STATUS,
    json: { enabled: true },
    contentLength: 1025,
  });
  await route("toggle: a streamed body over the cap", {
    method: "PUT",
    path: STATUS,
    raw: `{"enabled":true,"pad":"${"x".repeat(1024)}"}`,
  });

  // ══ Off: every other route refuses ═══════════════════════════════
  await route("queue: refused while off", {
    path: QUEUE,
    setup: [app(), analysis()],
  });
  await route("instructions: refused while off", {
    path: INSTRUCTIONS,
    setup: [OFF],
  });
  await route("source: refused while off", {
    path: src({ appId: APP, contentHash: sha(SHORT), page: "1" }),
    setup: [app(), analysis()],
  });
  await post("summary: refused while off", {
    setup: [app(), analysis()],
    json: submission(),
  });
  await post("summary: refused while off before its body is read", {
    setup: [app(), analysis()],
    json: submission(),
    contentLength: 70_000,
  });

  // ══ The queue ═════════════════════════════════════════════════════
  const ids = (n) => `10000000${String(n).padStart(2, "0")}`;
  const mixed = [
    ON,
    // Eligible: waiting, after no provider, after a failed run.
    app(ids(11)),
    analysis({ app_id: ids(11), updated_at: BASE_NOW - 3 * DAY }),
    app(ids(12)),
    analysis({
      app_id: ids(12),
      status: "needs_ai_config",
      error:
        "Configure an AI provider in Settings to enable privacy-policy summaries.",
      updated_at: BASE_NOW - 5 * DAY,
    }),
    app(ids(13), { developer: null }),
    analysis({
      app_id: ids(13),
      status: "analysis_error",
      summary_json: OLD_SUMMARY,
      model: "gpt-5-mini",
      analysis_mode: "direct",
      error: "timeout",
      updated_at: BASE_NOW - 3 * DAY,
    }),
    app(ids(14)),
    analysis({ app_id: ids(14), updated_at: BASE_NOW - DAY }),
    // Not eligible: an imported excerpt, a failed fetch, a run in
    // progress, a current summary, the run marker's placeholder, no hash.
    app(ids(21)),
    analysis({ app_id: ids(21), model: "imported" }),
    app(ids(22)),
    analysis({ app_id: ids(22), status: "fetch_error", error: "HTTP 500" }),
    app(ids(23)),
    analysis({
      app_id: ids(23),
      run_status: "running",
      run_started_at: BASE_NOW - MIN,
    }),
    app(ids(24)),
    analysis({
      app_id: ids(24),
      status: "ready",
      summary_json: OLD_SUMMARY,
      model: "gpt-5-mini",
    }),
    app(ids(25)),
    analysis({
      app_id: ids(25),
      status: "pending",
      source_text: null,
      source_word_count: 0,
      content_hash: null,
    }),
    app(ids(26)),
    analysis({ app_id: ids(26), content_hash: "" }),
  ];
  await route("queue: only captures owed a summary, oldest first", {
    path: QUEUE,
    setup: mixed,
  });
  await route("queue: a page from an offset", {
    path: `${QUEUE}?limit=2&offset=1`,
    setup: mixed,
  });
  await route("queue: past the end", {
    path: `${QUEUE}?offset=10`,
    setup: mixed,
  });
  await route("queue: the widest page", {
    path: `${QUEUE}?limit=25`,
    setup: mixed,
  });
  await route("queue: the first of a repeated limit wins", {
    path: `${QUEUE}?limit=1&limit=99`,
    setup: mixed,
  });
  await route("queue: a leading zero is a number", {
    path: `${QUEUE}?limit=03`,
    setup: mixed,
  });
  await route("queue: page counts for two pages", {
    path: QUEUE,
    setup: [ON, app(), analysis({ source_text: TWO_PAGES })],
  });
  await route("queue: page counts at a surrogate pair", {
    path: QUEUE,
    setup: [ON, app(), analysis({ source_text: SPLIT_PAIR })],
  });
  await route("queue: empty", { path: QUEUE, setup: [ON] });
  for (const [what, query] of [
    ["a zero limit", "limit=0"],
    ["a limit over 25", "limit=26"],
    ["a word for a limit", "limit=five"],
    ["an empty limit", "limit="],
    ["a fractional limit", "limit=2.5"],
    ["a negative offset", "offset=-1"],
    ["an offset too long to read", "offset=1234567890"],
    ["a signed limit", "limit=%2B3"],
  ]) {
    await route(`queue: ${what}`, { path: `${QUEUE}?${query}`, setup: [ON] });
  }

  // ══ The instructions ═════════════════════════════════════════════
  await route("instructions: for yourself", {
    path: INSTRUCTIONS,
    setup: [ON],
  });
  await route("instructions: for a guardian", {
    path: INSTRUCTIONS,
    setup: [ON, GUARDIAN],
  });
  await route("instructions: helping someone", {
    path: INSTRUCTIONS,
    setup: [ON, setting("flag.focus.audience", "loved_one")],
  });

  // ══ The source ════════════════════════════════════════════════════
  await route("source: a one-page policy", {
    path: src({ appId: APP, contentHash: sha(SHORT), page: "1" }),
    setup: [ON, app(), analysis()],
  });
  await route("source: the page defaults to the first", {
    path: src({ appId: APP, contentHash: sha(SHORT) }),
    setup: [ON, app(), analysis()],
  });
  await route("source: the first of two pages", {
    path: src({ appId: APP, contentHash: sha(TWO_PAGES), page: "1" }),
    setup: [ON, app(), analysis({ source_text: TWO_PAGES })],
  });
  await route("source: the second of two pages", {
    path: src({ appId: APP, contentHash: sha(TWO_PAGES), page: "2" }),
    setup: [ON, app(), analysis({ source_text: TWO_PAGES })],
  });
  await route("source: a page that would split a surrogate pair ends early", {
    path: src({ appId: APP, contentHash: sha(SPLIT_PAIR), page: "1" }),
    setup: [ON, app(), analysis({ source_text: SPLIT_PAIR })],
  });
  await route("source: the next page starts with the whole pair", {
    path: src({ appId: APP, contentHash: sha(SPLIT_PAIR), page: "2" }),
    setup: [ON, app(), analysis({ source_text: SPLIT_PAIR })],
  });
  await route("source: carriage returns are dropped in the block", {
    path: src({ appId: APP, contentHash: sha(CRLF) }),
    setup: [ON, app(), analysis({ source_text: CRLF })],
  });
  await route("source: an imported excerpt is still readable", {
    path: src({ appId: APP, contentHash: sha(SHORT) }),
    setup: [ON, app(), analysis({ model: "imported" })],
  });
  await route("source: a page past the end", {
    path: src({ appId: APP, contentHash: sha(SHORT), page: "2" }),
    setup: [ON, app(), analysis()],
  });
  await route("source: a hash the row no longer holds", {
    path: src({ appId: APP, contentHash: sha("older text"), page: "1" }),
    setup: [ON, app(), analysis()],
  });
  await route("source: an app with no analysis", {
    path: src({ appId: APP, contentHash: sha(SHORT) }),
    setup: [ON, app()],
  });
  await route("source: an app never tracked", {
    path: src({ appId: "1999999999", contentHash: sha(SHORT) }),
    setup: [ON],
  });
  await route("source: the run marker's placeholder has no text", {
    path: src({ appId: APP, contentHash: sha(SHORT) }),
    setup: [
      ON,
      app(),
      analysis({
        status: "pending",
        source_text: null,
        source_word_count: 0,
        content_hash: null,
      }),
    ],
  });
  for (const [what, query] of [
    ["no app id", { contentHash: sha(SHORT) }],
    ["an app id that is not digits", { appId: "abc", contentHash: sha(SHORT) }],
    ["an app id too long", { appId: "1".repeat(21), contentHash: sha(SHORT) }],
    ["no hash", { appId: APP }],
    ["a hash with symbols", { appId: APP, contentHash: "abc-123" }],
    ["page zero", { appId: APP, contentHash: sha(SHORT), page: "0" }],
    ["a word for a page", { appId: APP, contentHash: sha(SHORT), page: "one" }],
  ]) {
    await route(`source: ${what}`, {
      path: src(query),
      setup: [ON, app(), analysis()],
    });
  }

  // ══ The summary: stored ══════════════════════════════════════════
  await post("summary: stored over a waiting capture", {
    setup: [ON, app(), analysis()],
    json: submission(),
  });
  await post("summary: a failed run's kept summary becomes the previous one", {
    setup: [
      ON,
      app(),
      analysis({
        status: "analysis_error",
        summary_json: OLD_SUMMARY,
        analysis_mode: "chunked",
        model: "gpt-5-mini",
        error: "timeout",
        updated_at: BASE_NOW - 3 * DAY,
      }),
    ],
    json: submission(),
  });
  await post(
    "summary: the summary a fetch moved aside stays the previous one",
    {
      setup: [
        ON,
        app(),
        analysis({
          status: "needs_ai_config",
          previous_summary_json: OLD_SUMMARY,
          previous_summary_at: BASE_NOW - 9 * DAY,
          error: "Waiting for your MCP client to summarise this policy.",
        }),
      ],
      json: submission(),
    }
  );
  await post("summary: a guardian's carries the safety summary", {
    setup: [ON, GUARDIAN, app(), analysis()],
    json: withSummary({ safetySummary: SAFETY }),
  });
  await post("summary: normalised before it is stored", {
    setup: [ON, app(), analysis()],
    json: withSummary({
      overview: `  ${"Long overview sentence. ".repeat(20)}  `,
      highlights: ["Same.", "same.", "Other."],
      lenses: [...LENSES].reverse(),
    }),
  });
  await post("summary: a retry of one that landed changes nothing", {
    setup: [ON, app(), analysis()],
    json: submission(),
    repeat: 2,
  });
  await post("summary: a second client is refused once one landed", {
    setup: [
      ON,
      app(),
      analysis({
        status: "ready",
        summary_json: OLD_SUMMARY,
        model: "mcp:other-model",
      }),
    ],
    json: submission(),
  });

  // ══ The summary: refused by state ════════════════════════════════
  await post("summary: a hash the row no longer holds", {
    setup: [ON, app(), analysis()],
    json: submission({ contentHash: sha("older text") }),
  });
  await post("summary: a run in progress", {
    setup: [
      ON,
      app(),
      analysis({ run_status: "running", run_started_at: BASE_NOW - MIN }),
    ],
    json: submission(),
  });
  for (const [what, over] of [
    [
      "a current provider summary",
      { status: "ready", summary_json: OLD_SUMMARY, model: "gpt-5-mini" },
    ],
    ["a failed fetch", { status: "fetch_error", error: "HTTP 500" }],
    ["an imported excerpt", { model: "imported" }],
    ["text too short to use", { status: "too_short" }],
  ]) {
    await post(`summary: not awaiting one after ${what}`, {
      setup: [ON, app(), analysis(over)],
      json: submission(),
    });
  }
  await post("summary: an app with no analysis", {
    setup: [ON, app()],
    json: submission(),
  });
  await post("summary: an app never tracked", {
    setup: [ON],
    json: submission({ appId: "1999999999" }),
  });

  // ══ The summary: refused envelopes ═══════════════════════════════
  for (const [what, opts] of [
    ["an empty body", {}],
    ["an unparseable body", { raw: "{nope" }],
    ["a null body", { raw: "null" }],
    ["an array body", { raw: "[]" }],
    ["a numeric app id", { json: submission({ appId: 1_000_000_001 }) }],
    ["an app id that is not digits", { json: submission({ appId: "abc" }) }],
    ["no hash", { json: submission({ contentHash: undefined }) }],
    ["a hash with symbols", { json: submission({ contentHash: "a/b" }) }],
    ["an empty model", { json: submission({ model: "" }) }],
    ["a model with a space", { json: submission({ model: "gpt 5" }) }],
    ["a model too long", { json: submission({ model: "m".repeat(81) }) }],
    [
      "a declared body over the cap",
      { json: submission(), contentLength: 65_537 },
    ],
    [
      "a streamed body over the cap",
      { raw: `{"pad":"${"x".repeat(65_536)}"}` },
    ],
  ]) {
    await post(`summary: ${what}`, { setup: [ON, app(), analysis()], ...opts });
  }
  await post("summary: the longest model name", {
    setup: [ON, app(), analysis()],
    json: submission({ model: `${"m".repeat(70)}/a.b_c:d-` }),
  });

  // ══ The summary: refused by the validator ════════════════════════
  const lens = (i, over) =>
    LENSES.map((l, j) => (j === i ? { ...l, ...over } : l));
  for (const [what, summary] of [
    ["no summary", undefined],
    ["a string summary", "Looks fine."],
    ["an array summary", [SUMMARY_OK]],
    ["an empty object", {}],
    ["an unknown key", { ...SUMMARY_OK, externalReferences: [] }],
    [
      "unknown keys in property order",
      { ...SUMMARY_OK, zeta: 1, 7: 1, alpha: 1 },
    ],
    [
      "a safety summary outside guardian mode",
      { ...SUMMARY_OK, safetySummary: SAFETY },
    ],
    ["a blank overview", { ...SUMMARY_OK, overview: "   \n" }],
    ["an overview too long", { ...SUMMARY_OK, overview: "o".repeat(2001) }],
    [
      "an overview of exactly 2000 units",
      { ...SUMMARY_OK, overview: "😀".repeat(1000) },
    ],
    [
      "an overview of 2002 units",
      { ...SUMMARY_OK, overview: "😀".repeat(1001) },
    ],
    ["a numeric overview", { ...SUMMARY_OK, overview: 42 }],
    ["two highlights", { ...SUMMARY_OK, highlights: ["One.", "Two."] }],
    [
      "six highlights",
      { ...SUMMARY_OK, highlights: ["1", "2", "3", "4", "5", "6"] },
    ],
    [
      "a blank highlight",
      { ...SUMMARY_OK, highlights: ["One.", "  ", "Three."] },
    ],
    [
      "a highlight too long",
      { ...SUMMARY_OK, highlights: ["One.", "Two.", "h".repeat(501)] },
    ],
    [
      "a highlight that is not text",
      { ...SUMMARY_OK, highlights: ["One.", null, 3] },
    ],
    [
      "highlights as a string",
      { ...SUMMARY_OK, highlights: "One. Two. Three." },
    ],
    ["seven lenses", { ...SUMMARY_OK, lenses: LENSES.slice(1) }],
    [
      "a repeated lens",
      { ...SUMMARY_OK, lenses: lens(7, { key: "collection_scope" }) },
    ],
    ["an unknown lens", { ...SUMMARY_OK, lenses: lens(2, { key: "ads" }) }],
    [
      "a lens rating outside the scale",
      { ...SUMMARY_OK, lenses: lens(0, { rating: "good" }) },
    ],
    [
      "a lens with an extra field",
      { ...SUMMARY_OK, lenses: lens(1, { evidence: "x" }) },
    ],
    [
      "a lens that is not an object",
      { ...SUMMARY_OK, lenses: [...LENSES.slice(0, 7), "children"] },
    ],
    [
      "a blank lens summary",
      { ...SUMMARY_OK, lenses: lens(3, { summary: "" }) },
    ],
    [
      "a lens summary too long",
      { ...SUMMARY_OK, lenses: lens(4, { summary: "s".repeat(1001) }) },
    ],
    [
      "lenses as an object",
      { ...SUMMARY_OK, lenses: { collection_scope: "fine" } },
    ],
    [
      "more problems than it lists",
      {
        overview: "",
        highlights: [],
        lenses: Array.from({ length: 12 }, () => ({
          key: "x",
          rating: "y",
          summary: "",
        })),
      },
    ],
  ]) {
    await post(`summary: ${what}`, {
      setup: [ON, app(), analysis()],
      json: submission({ summary }),
    });
  }
  for (const [what, safety] of [
    ["no safety summary", undefined],
    ["a safety summary that is a string", "Fine."],
    ["a blank safety paragraph", { ...SAFETY, paragraph: "  " }],
    ["a safety paragraph too long", { ...SAFETY, paragraph: "p".repeat(2001) }],
    ["six concerns", { ...SAFETY, concerns: ["1", "2", "3", "4", "5", "6"] }],
    ["a concern that is not text", { ...SAFETY, concerns: [7] }],
    ["a concern too long", { ...SAFETY, concerns: ["c".repeat(501)] }],
    ["concerns as a string", { ...SAFETY, concerns: "none" }],
    ["no concerns at all", { paragraph: SAFETY.paragraph }],
    ["an extra safety field", { ...SAFETY, score: 3 }],
  ]) {
    await post(`summary: guardian, ${what}`, {
      setup: [ON, GUARDIAN, app(), analysis()],
      json: withSummary({ safetySummary: safety }),
    });
  }
  await post("summary: guardian, no concerns is an empty list", {
    setup: [ON, GUARDIAN, app(), analysis()],
    json: withSummary({ safetySummary: { ...SAFETY, concerns: [] } }),
  });

  // ══ The submission's limit ════════════════════════════════════════
  await post("summary: the sixty-first in a minute is limited", {
    setup: [ON],
    json: {},
    repeat: 61,
  });

  const text = `${JSON.stringify({ cases }, null, 2)}\n`;
  const stray = text
    .match(
      /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/g
    )
    ?.filter((u) => !u.startsWith("00000000-0000-4000-8000-"));
  if (stray?.length) {
    throw new Error(
      `non-deterministic ids leaked into the fixture: ${stray.slice(0, 3).join(", ")}`
    );
  }
  const nonces = [...text.matchAll(/UNTRUSTED_[A-Z_]+:([^>]+)>>>/g)].map(
    (m) => m[1]
  );
  const random = nonces.filter((n) => !/^\d{20}$/.test(n));
  if (random.length) {
    throw new Error(`non-deterministic nonces leaked: ${random.slice(0, 3)}`);
  }
  writeFileSync(
    new URL("../tests/fixtures/policy-mcp-cases.json", import.meta.url),
    text
  );
  const count = (r) => cases.filter((c) => c.route === r).length;
  console.log(
    `Recorded ${cases.length} MCP-summary cases from the real Node routes (${count(SUMMARY)} submissions, ${count(SOURCE)} source reads, ${count(QUEUE)} queue reads); no network.`
  );
} finally {
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
