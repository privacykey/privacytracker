/**
 * Before the policy-event fix, appendPolicyChangeEntry stored `first` and
 * `error` rows with changes_detected = 1, so a failed rescrape or a first
 * download showed in the review panel as a change to the policy. Opening
 * the database unflags those rows (`UNFLAG_NON_CHANGE_POLICY_ROWS_SQL` in
 * lib/db.ts, step 15c in core/src/db.rs), and so does a backup restore,
 * since an older backup carries the old flags. Pins which rows it touches,
 * that both triggers run it, and that the Rust copy of the SQL is the same.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { exportBackup, restoreBackup } from "../../lib/backup";
import { getUnacknowledgedChanges } from "../../lib/changelog";
import db, { UNFLAG_NON_CHANGE_POLICY_ROWS_SQL } from "../../lib/db";
import { resetTestDb, seedTrackedApp } from "../helpers/test-db";

const APP_ID = "policy-repair-app";

/** An entry exactly as lib/privacy-policy.ts has always written one. */
function policyEntry(event?: string) {
  return {
    type: "policy",
    category: "privacy-policy",
    description: "Privacy policy rescrape failed at example.com.",
    details: ["Blocked URL: host example.com did not resolve"],
    ...(event ? { policy_event: event } : {}),
    ...(event === "first" ? { policy_version_id: "v1" } : {}),
  };
}

const label = {
  type: "added",
  category: "Location",
  description: "Added Location",
};

/** Raw `changes_summary` text and whether the repair leaves it flagged. */
const ROWS: Array<{ id: string; summary: string; flagged: boolean }> = [
  {
    id: "first",
    summary: JSON.stringify([policyEntry("first")]),
    flagged: false,
  },
  {
    id: "error",
    summary: JSON.stringify([policyEntry("error")]),
    flagged: false,
  },
  {
    id: "same",
    summary: JSON.stringify([policyEntry("same")]),
    flagged: false,
  },
  {
    id: "changed",
    summary: JSON.stringify([policyEntry("changed")]),
    flagged: true,
  },
  { id: "no-event", summary: JSON.stringify([policyEntry()]), flagged: true },
  {
    id: "unknown-event",
    summary: JSON.stringify([policyEntry("rescraped")]),
    flagged: true,
  },
  { id: "label", summary: JSON.stringify([label]), flagged: true },
  {
    id: "mixed",
    summary: JSON.stringify([policyEntry("error"), label]),
    flagged: true,
  },
  // Shapes no writer produces. Each is left alone, and none may stop the
  // statement from repairing the rest.
  { id: "scalar-element", summary: '["privacy-policy"]', flagged: true },
  {
    id: "scalar-then-entry",
    summary: JSON.stringify(["privacy-policy", policyEntry("error")]),
    flagged: true,
  },
  {
    id: "top-level-object",
    summary: JSON.stringify(policyEntry("error")),
    flagged: true,
  },
  {
    id: "unclosed-array",
    summary: '[{"category":"privacy-policy"}',
    flagged: true,
  },
  { id: "malformed", summary: '{"category":"privacy-policy",', flagged: true },
];

function insertRows(target: Database.Database, appId: string): void {
  const insert = target.prepare(`
    INSERT INTO privacy_snapshots (id, app_id, scraped_at, snapshot_json, changes_detected, changes_summary)
    VALUES (?, ?, ?, '[]', 1, ?)
  `);
  ROWS.forEach((row, i) => {
    insert.run(`${appId}-${row.id}`, appId, i + 1, row.summary);
  });
}

function assertRepaired(target: Database.Database, appId: string): void {
  const read = target.prepare(
    "SELECT changes_detected FROM privacy_snapshots WHERE id = ?"
  );
  for (const row of ROWS) {
    const got = read.get(`${appId}-${row.id}`) as { changes_detected: number };
    assert.equal(got.changes_detected, row.flagged ? 1 : 0, row.id);
  }
}

test("legacy first/same/error policy rows are unflagged; everything else keeps its flag", () => {
  resetTestDb();
  seedTrackedApp({ id: APP_ID });
  insertRows(db, APP_ID);

  db.exec(UNFLAG_NON_CHANGE_POLICY_ROWS_SQL);
  assertRepaired(db, APP_ID);
  // Idempotent: a second boot changes nothing.
  db.exec(UNFLAG_NON_CHANGE_POLICY_ROWS_SQL);
  assertRepaired(db, APP_ID);

  // The review panel no longer lists the failure or the first download.
  // Its Node reader expects an array, so drop the synthetic shapes first.
  db.prepare("DELETE FROM privacy_snapshots WHERE id IN (?, ?, ?)").run(
    `${APP_ID}-top-level-object`,
    `${APP_ID}-unclosed-array`,
    `${APP_ID}-malformed`
  );
  const events = getUnacknowledgedChanges(APP_ID).events.map((e) => e.id);
  assert.ok(!events.includes(`${APP_ID}-error`));
  assert.ok(!events.includes(`${APP_ID}-first`));
  assert.ok(events.includes(`${APP_ID}-changed`));
  resetTestDb();
});

test("restoring a backup from before the fix does not bring the flags back", () => {
  resetTestDb();
  seedTrackedApp({ id: APP_ID });
  insertRows(db, APP_ID);
  // The live rows were written after this process opened the database, so
  // they still carry the old flags, as an older install's backup would.
  const envelope = exportBackup();

  restoreBackup(envelope);

  assertRepaired(db, APP_ID);
  resetTestDb();
});

const worker = fileURLToPath(
  new URL("../helpers/open-db-worker.ts", import.meta.url)
);

function boot(dir: string): void {
  execFileSync(
    process.execPath,
    ["--conditions=react-server", "--import", "tsx", worker],
    {
      env: {
        ...process.env,
        PRIVACYTRACKER_DATA_DIR: dir,
        NEXT_PHASE: "phase-test",
      },
      timeout: 30_000,
    }
  );
}

test("opening the database runs the repair", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "privacytracker-policy-events-"));
  try {
    boot(dir);
    const file = path.join(dir, "privacy.db");
    const seed = new Database(file);
    seed
      .prepare(
        "INSERT INTO apps (id, name, url, lastSynced) VALUES ('1', 'A', 'https://apps.apple.com/us/app/a/id1', 0)"
      )
      .run();
    insertRows(seed, "1");
    seed.close();

    boot(dir);

    const check = new Database(file, { readonly: true });
    try {
      assertRepaired(check, "1");
    } finally {
      check.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the Rust core runs the same statement", () => {
  const source = readFileSync(
    fileURLToPath(new URL("../../core/src/db.rs", import.meta.url)),
    "utf8"
  );
  const match = source.match(
    /pub\(crate\) const UNFLAG_NON_CHANGE_POLICY_ROWS_SQL: &str = ("(?:[^"\\]|\\.)*");/
  );
  assert.ok(match, "const not found in core/src/db.rs");
  // A Rust string of this plain text escapes exactly as JSON does.
  assert.equal(JSON.parse(match[1]), UNFLAG_NON_CHANGE_POLICY_ROWS_SQL);
});
