import db from "./db";
import type { DeviceScope } from "./device-scope";
import { scopeSqlClause } from "./device-scope-server";

const DAY = 86_400_000;
export const REVIEW_DAYS = [1, 7, 30] as const;
const get = (key: string): string =>
  (
    db.prepare("SELECT value FROM app_settings WHERE key = ?").get(key) as
      | { value: string }
      | undefined
  )?.value ?? "";
const put = (key: string, value: string) =>
  db
    .prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)")
    .run(key, value);

/** A new collection type, category or data item reopens the decision. Removals
 * alone do not. Policy and accessibility notifications remain independent. */
export function collectionTokens(appId: string): string[] {
  const rows = db
    .prepare(`SELECT t.identifier AS kind, c.identifier AS category, d.title AS item
    FROM privacy_types t LEFT JOIN privacy_categories c ON c.type_id = t.id
    LEFT JOIN privacy_data_types d ON d.category_id = c.id WHERE t.app_id = ?`)
    .all(appId);
  return [
    ...new Set(
      rows.flatMap((row) => {
        const r = row as {
          kind: string;
          category: string | null;
          item: string | null;
        };
        const tokens = [JSON.stringify([r.kind])];
        if (r.category !== null) {
          tokens.push(JSON.stringify([r.kind, r.category]));
        }
        if (r.item !== null) {
          tokens.push(JSON.stringify([r.kind, r.category, r.item]));
        }
        return tokens;
      })
    ),
  ];
}

export function acceptCurrentConcern(appId: string): void {
  put(
    `review.accept.${appId}`,
    JSON.stringify({
      profile: get("privacy_profile"),
      tokens: collectionTokens(appId),
    })
  );
}

/** Undoing a new acceptance must not leave the new concern suppressed. */
export function clearConcernAcceptance(appId: string): void {
  put(`review.accept.${appId}`, "");
}

function acceptedCollections(): Map<string, string[]> {
  const rows = db
    .prepare(`SELECT t.app_id AS appId, t.identifier AS kind, c.identifier AS category, d.title AS item
    FROM privacy_types t LEFT JOIN privacy_categories c ON c.type_id = t.id
    LEFT JOIN privacy_data_types d ON d.category_id = c.id
    WHERE EXISTS (SELECT 1 FROM app_settings s WHERE s.key = 'review.accept.' || t.app_id)`)
    .all() as {
    appId: string;
    kind: string;
    category: string | null;
    item: string | null;
  }[];
  const map = new Map<string, string[]>();
  for (const r of rows) {
    const list = map.get(r.appId) ?? [];
    list.push(JSON.stringify([r.kind]));
    if (r.category !== null) {
      list.push(JSON.stringify([r.kind, r.category]));
    }
    if (r.item !== null) {
      list.push(JSON.stringify([r.kind, r.category, r.item]));
    }
    map.set(r.appId, list);
  }
  return map;
}

export function hasAcceptedConcern(
  appId: string,
  collections?: Map<string, string[]>
): boolean {
  const verdict = db
    .prepare(
      "SELECT verdict FROM app_verdicts WHERE app_id = ? AND source = 'user'"
    )
    .get(appId) as { verdict: string } | undefined;
  if (verdict?.verdict !== "safe") {
    return false;
  }
  try {
    const saved = JSON.parse(get(`review.accept.${appId}`));
    return (
      saved.profile === get("privacy_profile") &&
      Array.isArray(saved.tokens) &&
      (collections
        ? (collections.get(appId) ?? [])
        : collectionTokens(appId)
      ).every((token) => saved.tokens.includes(token))
    );
  } catch {
    return false;
  }
}

export function deferredUntil(appId: string): number | null {
  const n = Number(get(`review.defer.${appId}`));
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}
export function clearDeferral(appId: string): void {
  if (get(`review.defer.${appId}`)) {
    put(`review.defer.${appId}`, "");
  }
}
export function deferDecision(
  appId: string,
  days: number,
  now = Date.now()
): number {
  if (!REVIEW_DAYS.includes(days as 1 | 7 | 30)) {
    throw new Error("deferDays must be 1, 7 or 30");
  }
  if (!db.prepare("SELECT id FROM apps WHERE id = ?").get(appId)) {
    throw new Error("App not found");
  }
  const until = now + days * DAY;
  put(`review.defer.${appId}`, String(until));
  return until;
}

export interface FocusOverviewApp {
  changeCount: number;
  decision: "review" | "kept" | "replace" | "uninstall" | "later" | "due";
  iconUrl: string | null;
  id: string;
  name: string;
  remindAt: number | null;
}
export interface FocusOverviewData {
  apps: FocusOverviewApp[];
  dueCount: number;
  newChanges: number | null;
  pendingChanges: number;
  replacementCount: number;
}

interface ReviewBatchState {
  accepts: Map<string, string>;
  defers: Map<string, number>;
  profile: string;
  userVerdicts: Map<string, string>;
}

function loadReviewBatch(): ReviewBatchState {
  let profile = "";
  const accepts = new Map<string, string>();
  const defers = new Map<string, number>();
  const settingsRows = db
    .prepare(
      `SELECT key, value FROM app_settings
       WHERE key = 'privacy_profile'
          OR (key >= 'review.accept.' AND key < 'review.accept/')
          OR (key >= 'review.defer.' AND key < 'review.defer/')`
    )
    .all() as { key: string; value: string }[];
  for (const row of settingsRows) {
    if (row.key === "privacy_profile") {
      profile = row.value;
    } else if (row.key.startsWith("review.accept.")) {
      if (row.value) {
        accepts.set(row.key.slice("review.accept.".length), row.value);
      }
    } else if (row.key.startsWith("review.defer.")) {
      const n = Number(row.value);
      if (Number.isSafeInteger(n) && n > 0) {
        defers.set(row.key.slice("review.defer.".length), n);
      }
    }
  }
  const userVerdicts = new Map<string, string>();
  const verdictRows = db
    .prepare("SELECT app_id, verdict FROM app_verdicts WHERE source = 'user'")
    .all() as { app_id: string; verdict: string }[];
  for (const r of verdictRows) {
    userVerdicts.set(r.app_id, r.verdict);
  }
  return { profile, accepts, defers, userVerdicts };
}

function isAcceptedBatched(
  appId: string,
  batch: ReviewBatchState,
  collections: Map<string, string[]>
): boolean {
  if (batch.userVerdicts.get(appId) !== "safe") {
    return false;
  }
  const raw = batch.accepts.get(appId);
  if (!raw) {
    return false;
  }
  try {
    const saved = JSON.parse(raw);
    if (saved.profile !== batch.profile || !Array.isArray(saved.tokens)) {
      return false;
    }
    const baseline = new Set(saved.tokens);
    return (collections.get(appId) ?? []).every((token) => baseline.has(token));
  } catch {
    return false;
  }
}

export function getReviewDecisions(
  scope?: DeviceScope,
  now = Date.now()
): {
  acceptedAppIds: string[];
  deferredAppIds: string[];
  reopenedAppIds: string[];
} {
  const fragment = scope ? scopeSqlClause(scope, "a") : null;
  const apps = db
    .prepare(
      `SELECT a.id FROM apps a ${fragment ? `WHERE ${fragment.clause}` : ""} ORDER BY a.id`
    )
    .all(...(fragment?.params ?? [])) as { id: string }[];
  const result = {
    acceptedAppIds: [] as string[],
    deferredAppIds: [] as string[],
    reopenedAppIds: [] as string[],
  };
  const batch = loadReviewBatch();
  const collections =
    batch.accepts.size > 0
      ? acceptedCollections()
      : new Map<string, string[]>();
  for (const { id } of apps) {
    const accepted = isAcceptedBatched(id, batch, collections);
    const until = batch.defers.get(id) ?? null;
    if (accepted) {
      result.acceptedAppIds.push(id);
    }
    if (until && until > now) {
      result.deferredAppIds.push(id);
    }
    if (
      (until && until <= now) ||
      (batch.accepts.has(id) &&
        !accepted &&
        batch.userVerdicts.get(id) === "safe")
    ) {
      result.reopenedAppIds.push(id);
    }
  }
  return result;
}

export function getFocusOverview(
  scope?: DeviceScope,
  since?: number,
  now = Date.now()
): FocusOverviewData {
  const fragment = scope ? scopeSqlClause(scope, "a") : null;
  const rows = db
    .prepare(
      `SELECT a.id, a.name, a.iconUrl, a.changeCount
       FROM apps a ${fragment ? `WHERE ${fragment.clause}` : ""} ORDER BY a.name, a.id`
    )
    .all(...(fragment?.params ?? [])) as Array<{
    id: string;
    name: string;
    iconUrl: string | null;
    changeCount: number;
  }>;
  let dueCount = 0;
  let replacementCount = 0;
  let pendingChanges = 0;
  const batch = loadReviewBatch();
  const collections =
    batch.accepts.size > 0
      ? acceptedCollections()
      : new Map<string, string[]>();
  const apps: FocusOverviewApp[] = rows.map((row) => {
    if (row.changeCount > 0) {
      pendingChanges++;
    }
    const remindAt = batch.defers.get(row.id) ?? null;
    if (remindAt && remindAt <= now) {
      dueCount++;
    }
    const verdict = batch.userVerdicts.get(row.id) ?? null;
    if (verdict === "replace") {
      replacementCount++;
    }
    const decision = remindAt
      ? remindAt <= now
        ? "due"
        : "later"
      : verdict === "safe" && isAcceptedBatched(row.id, batch, collections)
        ? "kept"
        : verdict === "replace" || verdict === "uninstall"
          ? verdict
          : "review";
    return {
      id: row.id,
      name: row.name,
      iconUrl: row.iconUrl,
      changeCount: row.changeCount,
      decision,
      remindAt,
    };
  });
  const priority = (a: FocusOverviewApp) =>
    a.remindAt && a.remindAt <= now
      ? 0
      : a.decision === "replace"
        ? 1
        : a.changeCount > 0
          ? 2
          : 3;
  apps.sort((a, b) => priority(a) - priority(b));
  let newChanges: number | null = null;
  if (since !== undefined) {
    const row = db
      .prepare(
        `SELECT COUNT(DISTINCT ps.app_id) AS c
         FROM privacy_snapshots ps
         JOIN apps a ON a.id = ps.app_id
         WHERE ps.changes_detected = 1
           AND COALESCE(ps.source, 'live') = 'live'
           AND ps.scraped_at > ?${fragment ? ` AND ${fragment.clause}` : ""}`
      )
      .get(since, ...(fragment?.params ?? [])) as { c: number } | undefined;
    newChanges = row?.c ?? 0;
  }
  return {
    apps: apps.slice(0, 8),
    pendingChanges,
    newChanges,
    dueCount,
    replacementCount,
  };
}
