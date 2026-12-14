"use client";

import { useEffect, useSyncExternalStore } from "react";
import {
  useDeviceScope,
  withScopeParam,
} from "@/app/components/DeviceScopeProvider";
import {
  type DeviceScope,
  scopeIncludesManualApps,
  trackedAppCount,
} from "./device-scope";

/**
 * The number on the nav's Apps badge, from one source on every page.
 *
 * The badge used to be a prop each page filled from whatever it had to
 * hand: the dashboard passed the triage count (App Store apps only), the
 * apps grid added the custom apps, the review queue passed its own total,
 * and every other page passed nothing. Moving between pages changed the
 * number, and the badge disappeared and came back as each page's loader
 * rendered `<Nav />` first and `<Nav appCount={…} />` once its data
 * landed, which read as a loading glitch.
 *
 * Now the nav asks this store. The count is the grid's headline, "N apps
 * tracked": App Store apps in the device scope, plus custom apps unless
 * the scope leaves out the unattached bucket (`trackedAppCount`). The
 * store is module-level, so it outlives the page: on a client navigation
 * the next page's nav reads the last known value synchronously (no blank
 * frame) and re-reads it in the background. Whether the badge shows at
 * all is the nav's call (`flag.nav.app_count_badge`), not this store's.
 *
 * Writers, newest wins:
 *  - a background read, started when a nav mounts or after
 *    `invalidateNavAppCount()`;
 *  - `primeNavAppCount()`, from a page that has just read the same
 *    number itself (the apps grid, which also follows its own deletes).
 * Every write takes a sequence number, and a read that started before a
 * newer write is dropped when it lands, so a slow response cannot put
 * back a count a delete has already corrected.
 *
 * A scope the store has not read yet shows no badge until its read
 * lands. Showing the previous scope's number there would label one
 * device with another's count, for as long as the read takes or forever
 * if it fails.
 */

/**
 * A read finished this recently is reused instead of repeated. Covers a
 * loader swapping its held nav for the loaded one (a remount) within one
 * navigation; anything that changes the count calls
 * `invalidateNavAppCount()` or `primeNavAppCount()` instead of waiting.
 */
const REUSE_MS = 2000;

/**
 * How long the custom-app count is reused. `/api/manual-apps` returns the
 * whole list and is rate limited (120 a minute, shared with the pages
 * that need it), and custom apps change only through screens that call
 * `invalidateNavAppCount()`, so the nav reads it rarely. Pages that read
 * the list anyway (the dashboard, the apps grid, Custom apps) hand their
 * request over with `shareManualAppsRead`, so on those pages the nav adds
 * no request at all. The App Store total is a cheap, unlimited read and
 * follows `REUSE_MS`.
 */
const MANUAL_REUSE_MS = 5 * 60_000;

const counts = new Map<string, { at: number; count: number }>();
/** Custom apps belong to no device, so one count serves every scope. */
let manual: { at: number; count: number } | null = null;
/** Bumped when the custom-app count is invalidated or primed, so a read
 *  that started earlier is not stored. */
let manualGeneration = 0;
/** Sequence number of the newest write or read started, per scope. */
const latest = new Map<string, number>();
/** Sequence number of the read in flight, per scope. */
const inFlight = new Map<string, number>();
let seq = 0;
/** Bumped by `invalidateNavAppCount`, so mounted navs read again. */
let epoch = 0;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function write(scopeKey: string, count: number) {
  const prev = counts.get(scopeKey);
  counts.set(scopeKey, { at: Date.now(), count });
  if (prev?.count !== count) {
    emit();
  }
}

async function fetchJson(url: string): Promise<any> {
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${url}`);
  }
  return res.json();
}

/** A page's own custom-app read, handed over by `shareManualAppsRead`. */
let sharedManualRead: Promise<number | null> | null = null;
/** The nav's own custom-app read, shared by every scope asking at once. */
let manualInFlight: Promise<number> | null = null;

function manualFresh(): number | undefined {
  return manual && Date.now() - manual.at < MANUAL_REUSE_MS
    ? manual.count
    : undefined;
}

/**
 * Hand the nav a custom-app list read the page is making anyway, so the
 * badge does not cost a second request to a rate-limited endpoint. Call
 * it in the same effect that starts the read. `read` resolves to the
 * `GET /api/manual-apps` body, or rejects or resolves `null` on failure.
 */
export function shareManualAppsRead(read: Promise<unknown>) {
  const mine = manualGeneration;
  const shared = read.then(
    (body) => {
      const apps = (body as { apps?: unknown } | null)?.apps;
      return Array.isArray(apps) ? apps.length : null;
    },
    () => null
  );
  sharedManualRead = shared;
  shared.then((count) => {
    if (count !== null && mine === manualGeneration) {
      manual = { at: Date.now(), count };
    }
    if (sharedManualRead === shared) {
      sharedManualRead = null;
    }
  });
}

async function readManualCount(): Promise<number> {
  const fresh = manualFresh();
  if (fresh !== undefined) {
    return fresh;
  }
  // The nav's effect runs before its page's effects in the same commit
  // (children first, and the nav renders inside the page's loader). Wait
  // one task so a page starting its own read can hand it over first.
  await new Promise((resolve) => setTimeout(resolve, 0));
  const afterWait = manualFresh();
  if (afterWait !== undefined) {
    return afterWait;
  }
  if (sharedManualRead) {
    const count = await sharedManualRead;
    if (count === null) {
      throw new Error("The page's custom app read failed");
    }
    return count;
  }
  if (!manualInFlight) {
    const mine = manualGeneration;
    const request = fetchJson("/api/manual-apps")
      .then((body) => {
        if (!Array.isArray(body?.apps)) {
          throw new Error("Invalid custom app list");
        }
        const count: number = body.apps.length;
        if (mine === manualGeneration) {
          manual = { at: Date.now(), count };
        }
        return count;
      })
      .finally(() => {
        if (manualInFlight === request) {
          manualInFlight = null;
        }
      });
    manualInFlight = request;
  }
  return manualInFlight;
}

async function readCount(
  scopeParam: string | null,
  scope: DeviceScope
): Promise<number> {
  const [page, manualCount] = await Promise.all([
    fetchJson(withScopeParam("/api/apps?limit=1&offset=0", scopeParam)),
    scopeIncludesManualApps(scope) ? readManualCount() : Promise.resolve(0),
  ]);
  if (typeof page?.total !== "number") {
    throw new Error("Invalid app count response");
  }
  return trackedAppCount(page.total, manualCount, scope);
}

function revalidate(
  scopeKey: string,
  scopeParam: string | null,
  scope: DeviceScope
) {
  const current = latest.get(scopeKey);
  // A read already running for the newest state answers this caller too.
  if (current !== undefined && inFlight.get(scopeKey) === current) {
    return;
  }
  const entry = counts.get(scopeKey);
  if (entry && Date.now() - entry.at < REUSE_MS) {
    return;
  }
  seq += 1;
  const mine = seq;
  latest.set(scopeKey, mine);
  inFlight.set(scopeKey, mine);
  readCount(scopeParam, scope)
    .then((count) => {
      if (latest.get(scopeKey) === mine) {
        write(scopeKey, count);
      }
    })
    .catch((error) => {
      // Keep whatever is stored: a stale count beats a badge that
      // vanishes on one failed read.
      console.warn("[nav] app count read failed:", error);
    })
    .finally(() => {
      if (inFlight.get(scopeKey) === mine) {
        inFlight.delete(scopeKey);
      }
    });
}

/**
 * Write a count the caller has just read from the server, so the badge
 * agrees with the page showing it. Supersedes any read still in flight
 * for that scope. `manualCount`, when given, is the full custom-app list
 * length the caller read, which later reads for other scopes reuse.
 */
export function primeNavAppCount(
  scopeKey: string,
  count: number,
  manualCount?: number
) {
  seq += 1;
  latest.set(scopeKey, seq);
  if (manualCount !== undefined) {
    manualGeneration += 1;
    manual = { at: Date.now(), count: manualCount };
  }
  write(scopeKey, count);
}

/**
 * Call after a change that adds or removes apps (an import, a custom app
 * added, removed or restored, an app deleted). Mounted navs read again at
 * once and later mounts do not reuse the old count; reads already in
 * flight are dropped, since they may predate the change. The stored
 * counts stay on screen until the new ones land.
 */
export function invalidateNavAppCount() {
  for (const scopeKey of latest.keys()) {
    seq += 1;
    latest.set(scopeKey, seq);
  }
  for (const [scopeKey, entry] of counts) {
    counts.set(scopeKey, { ...entry, at: 0 });
  }
  manualGeneration += 1;
  manual = null;
  manualInFlight = null;
  sharedManualRead = null;
  epoch += 1;
  emit();
}

/** Forget everything. Reads in flight are dropped when they land. */
export function clearNavAppCount() {
  counts.clear();
  manualGeneration += 1;
  manual = null;
  manualInFlight = null;
  sharedManualRead = null;
  latest.clear();
  inFlight.clear();
  epoch += 1;
  emit();
}

/**
 * The Apps badge count for the active device scope, or `undefined` while
 * it is unknown. With `enabled` false (the badge is switched off, or a
 * story passes its own number) nothing is fetched; a stored count is
 * still returned.
 */
export function useNavAppCount(enabled = true): number | undefined {
  const { ready, scope, scopeKey, scopeParam } = useDeviceScope();
  const count = useSyncExternalStore(
    subscribe,
    () => counts.get(scopeKey)?.count,
    // The prerendered HTML never has a count; hydration starts from the
    // same blank and the client snapshot takes over straight after.
    () => undefined
  );
  const currentEpoch = useSyncExternalStore(
    subscribe,
    () => epoch,
    () => 0
  );
  useEffect(() => {
    // Wait for the stored scope: reading before it lands would count the
    // whole fleet and then switch to the device the user picked.
    if (ready && enabled) {
      revalidate(scopeKey, scopeParam, scope);
    }
    // currentEpoch is a trigger, not an input.
  }, [enabled, ready, scope, scopeKey, scopeParam, currentEpoch]);
  return count;
}
