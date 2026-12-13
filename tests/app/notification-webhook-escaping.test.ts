/**
 * App Store app names are chosen by the app's developer, so a chat
 * webhook payload must never let one add a link, a mention or formatting
 * to the message. Each chat format escapes its own markup, Discord turns
 * every mention off, and the generic JSON format carries the text as-is.
 */
import assert from "node:assert/strict";
import test from "node:test";
import db from "../../lib/db";
import {
  escapeDiscordText,
  escapeMarkdownText,
  escapeSlackText,
  maybePostSummaryWebhook,
  postImmediateWebhook,
  summarizeNotificationSummary,
} from "../../lib/notification-webhooks";
import { getSetting, setSetting } from "../../lib/scheduler";
import { resetTestDb } from "../helpers/test-db";

const HOSTILE =
  "Evil <!channel> @everyone @here [Update now](https://x.test) *b* & <@123>";

const originalFetch = global.fetch;
let posted: Record<string, any>[] = [];

test.beforeEach(() => {
  posted = [];
  global.fetch = (async (
    _input: string | URL | Request,
    init?: RequestInit
  ) => {
    posted.push(JSON.parse(String(init?.body)));
    return new Response("ok", { status: 200 });
  }) as typeof fetch;
  setSetting("notification_webhook_url", "https://hooks.example.com/hook");
  setSetting("notification_webhook_frequency", "immediate");
});

test.afterEach(() => {
  global.fetch = originalFetch;
  setSetting("notification_webhook_url", "");
});

async function postAs(format: string) {
  setSetting("notification_webhook_format", format);
  await postImmediateWebhook({
    appName: HOSTILE,
    summary: "2 privacy changes",
    createdAt: 1,
  });
  assert.equal(posted.length, 1, format);
  return posted[0];
}

test("Slack payloads escape &, < and >", async () => {
  const body = await postAs("slack");
  assert.equal(
    body.text,
    "📱 Evil &lt;!channel&gt; @everyone @here [Update now](https://x.test) *b* &amp; &lt;@123&gt;: 2 privacy changes\n2 privacy changes"
  );
});

test("Discord payloads escape Markdown, break @everyone and @here, and allow no mentions", async () => {
  const body = await postAs("discord");
  assert.deepEqual(body.allowed_mentions, { parse: [] });
  assert.equal(
    body.content,
    "📱 Evil \\<!channel\\> @\u200beveryone @\u200bhere \\[Update now\\]\\(https://x.test\\) \\*b\\* \\& \\<@123\\>: 2 privacy changes\n2 privacy changes"
  );
});

test("Teams payloads escape Markdown in the title, summary and text", async () => {
  const body = await postAs("teams");
  const title =
    "📱 Evil \\<!channel\\> @everyone @here \\[Update now\\]\\(https://x.test\\) \\*b\\* \\& \\<@123\\>: 2 privacy changes";
  assert.equal(body.title, title);
  assert.equal(body.summary, title);
  assert.equal(body.text, "2 privacy changes");
});

test("generic payloads carry the app name unchanged", async () => {
  const body = await postAs("generic");
  assert.equal(body.notifications[0].appName, HOSTILE);
});

test("the escape helpers cover every special character", () => {
  assert.equal(escapeSlackText("a&b<c>d"), "a&amp;b&lt;c&gt;d");
  assert.equal(
    escapeMarkdownText("\\`*_~|<>[]()#&-"),
    "\\\\\\`\\*\\_\\~\\|\\<\\>\\[\\]\\(\\)\\#\\&\\-"
  );
  assert.equal(
    escapeDiscordText("@@here @everyone"),
    "@@\u200bhere @\u200beveryone"
  );
  assert.equal(escapeDiscordText("plain text"), "plain text");
});

test("summarizeNotificationSummary formats JSON arrays into readable headlines", () => {
  assert.equal(
    summarizeNotificationSummary(
      JSON.stringify([{ type: "added", description: "Now collects Location" }])
    ),
    "Now collects Location"
  );
  assert.equal(
    summarizeNotificationSummary(
      JSON.stringify([{ type: "added" }, { type: "removed" }])
    ),
    "2 changes"
  );
  assert.equal(summarizeNotificationSummary("[]"), "No details");
  assert.equal(summarizeNotificationSummary("plain text"), "plain text");
});

test("maybePostSummaryWebhook formats JSON summaries, skips stale rows, and keeps cursor on HTTP 500", async () => {
  resetTestDb();
  const now = Date.now();
  db.prepare(
    "INSERT INTO notifications (id, app_id, app_name, change_summary, created_at, read, stale) VALUES (?, '1', 'Maps', ?, ?, 0, 0)"
  ).run(
    "n-live",
    JSON.stringify([{ type: "added", description: "Now collects Location" }]),
    now - 60_000
  );
  db.prepare(
    "INSERT INTO notifications (id, app_id, app_name, change_summary, created_at, read, stale) VALUES (?, '2', 'Old App', ?, ?, 0, 1)"
  ).run(
    "n-stale",
    JSON.stringify([{ type: "added", description: "Should be skipped" }]),
    now - 60_000
  );
  setSetting("notification_webhook_url", "https://hooks.example.com/hook");
  setSetting("notification_webhook_format", "slack");
  setSetting("notification_webhook_frequency", "daily_summary");
  setSetting("notification_webhook_last_sent", "0");

  // First attempt: HTTP 500 should NOT advance the cursor.
  global.fetch = (async () =>
    new Response("server error", { status: 500 })) as typeof fetch;
  assert.equal(await maybePostSummaryWebhook(), 0);
  assert.equal(getSetting("notification_webhook_last_sent", "0"), "0");

  // Second attempt: HTTP 200 succeeds, formats JSON summary, excludes stale row, and advances cursor.
  posted = [];
  global.fetch = (async (
    _input: string | URL | Request,
    init?: RequestInit
  ) => {
    posted.push(JSON.parse(String(init?.body)));
    return new Response("ok", { status: 200 });
  }) as typeof fetch;
  assert.equal(await maybePostSummaryWebhook(), 1);
  assert.equal(posted.length, 1);
  assert.ok(String(posted[0].text).includes("• Maps: Now collects Location"));
  assert.ok(!String(posted[0].text).includes("Should be skipped"));
  assert.notEqual(getSetting("notification_webhook_last_sent", "0"), "0");
});
