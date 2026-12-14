"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import {
  type FlagKey,
  type FlagValue,
  HARD_DEFAULTS,
} from "./feature-flag-defaults";

/**
 * Client-side resolved-flag reader for Rust-core Phase 0.
 *
 * Reads resolved values from `GET /api/feature-flags` once per page load (or
 * TTL window) and shares the cached map and row list across every hook and
 * settings panel on the page. Calling `clearFlagBundleCache()` after a focus
 * or override mutation drops the cache AND notifies mounted hooks so they
 * re-fetch immediately instead of serving stale flags for up to 30 seconds.
 */

export interface FlagApiRow {
  currentValue: FlagValue;
  focusValue: FlagValue;
  hardDefault: FlagValue;
  key: string;
  override: FlagValue | null;
  surface: string;
  wired: boolean;
}

interface LoadedBundle {
  map: Map<string, FlagValue>;
  rows: FlagApiRow[];
}

let cache: Map<string, FlagValue> | null = null;
let rowsCache: FlagApiRow[] | null = null;
let cacheAt = 0;
const CACHE_TTL_MS = 30_000;
let inFlight: Promise<LoadedBundle> | null = null;
/** True once a load attempt has failed — lets callers distinguish
 *  "resolved off" from "couldn't read" (see RequireFlagGate's failOpen). */
let loadFailed = false;
let cacheVersion = 0;
const invalidationListeners = new Set<() => void>();

function subscribeInvalidation(listener: () => void): () => void {
  invalidationListeners.add(listener);
  return () => {
    invalidationListeners.delete(listener);
  };
}

function loadBundle(force = false): Promise<LoadedBundle> {
  if (!force && cache && rowsCache && Date.now() - cacheAt < CACHE_TTL_MS) {
    return Promise.resolve({ map: cache, rows: rowsCache });
  }
  if (force || !inFlight) {
    const requestVersion = cacheVersion;
    const promise = fetch("/api/feature-flags")
      .then((res) =>
        res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))
      )
      .then((json: { flags?: FlagApiRow[] }) => {
        const rows = json.flags ?? [];
        const map = new Map<string, FlagValue>();
        for (const entry of rows) {
          map.set(entry.key, entry.currentValue);
        }
        // Only populate the shared cache if no invalidation occurred while
        // this request was in flight.
        if (requestVersion === cacheVersion) {
          cache = map;
          rowsCache = rows;
          cacheAt = Date.now();
          loadFailed = false;
          lastGood = map;
          for (const listener of snapshotListeners) {
            listener();
          }
        }
        return { map, rows };
      })
      .finally(() => {
        if (inFlight === promise) {
          inFlight = null;
        }
      });
    inFlight = promise;
  }
  return inFlight;
}

function loadFlags(): Promise<Map<string, FlagValue>> {
  return loadBundle(false).then((bundle) => bundle.map);
}

/**
 * The newest successfully fetched map. Unlike `cache` it survives the
 * TTL and `clearFlagBundleCache()`, so a component that must not blink
 * (the nav, on every client navigation) can read it synchronously while
 * a fresh copy loads. Replaced, never cleared, by each successful fetch.
 */
let lastGood: Map<string, FlagValue> | null = null;
const snapshotListeners = new Set<() => void>();

function subscribeSnapshot(listener: () => void) {
  snapshotListeners.add(listener);
  return () => {
    snapshotListeners.delete(listener);
  };
}

function snapshotLoadFailed(error: unknown) {
  loadFailed = true;
  console.warn("[flags] bundle load failed:", error);
}

/**
 * The resolved flags as last fetched, read synchronously, or `null`
 * before the first successful fetch (and in the prerendered HTML).
 *
 * For chrome that renders on every page and must look the same on each:
 * the hooks below all start from `null` or hard defaults on every mount
 * unless the cache is fresh, so a component using them can repaint after
 * a client navigation. On a page load `AppChrome` holds the tree until
 * the bundle settles, so this is already filled whenever a page renders,
 * unless the fetch failed. Mounting starts a re-read when the cache has
 * expired, `clearFlagBundleCache()` starts another, and the new values
 * replace these when they land.
 */
export function useFlagSnapshot(): ReadonlyMap<string, FlagValue> | null {
  const snapshot = useSyncExternalStore(
    subscribeSnapshot,
    () => lastGood,
    () => null
  );
  const [rev, setRev] = useState(0);
  useEffect(() => subscribeInvalidation(() => setRev((r) => r + 1)), []);
  useEffect(() => {
    loadFlags().catch(snapshotLoadFailed);
  }, [rev]);
  return snapshot;
}

/**
 * Load the full `GET /api/feature-flags` rows using the shared in-flight and
 * TTL cache. Pass `{ force: true }` right after writing an override to bypass
 * the cache and refresh the shared store.
 */
export function loadFlagRows(options?: {
  force?: boolean;
}): Promise<FlagApiRow[]> {
  return loadBundle(options?.force === true).then((bundle) => bundle.rows);
}

/**
 * Kick off the shared `/api/feature-flags` fetch early (e.g. alongside locale
 * loading at startup) so `AppChrome` finds it already warm or in flight.
 */
export function preloadFlagBundle(): void {
  if (typeof window === "undefined") {
    return;
  }
  void loadBundle(false).catch(() => {
    // Callers using hooks handle and log fetch failures themselves.
  });
}

/**
 * Drop the module-level cache and notify all mounted flag hooks so they
 * re-fetch immediately. Call this after any focus or override write.
 */
export function clearFlagBundleCache() {
  cache = null;
  rowsCache = null;
  cacheAt = 0;
  inFlight = null;
  loadFailed = false;
  cacheVersion += 1;
  for (const listener of invalidationListeners) {
    listener();
  }
}

/** Whether the shared flag fetch has failed this page load. */
export function useFlagBundleStatus(): { failedToLoad: boolean } {
  const [failedToLoad, setFailed] = useState(loadFailed);
  const [rev, setRev] = useState(0);
  useEffect(() => subscribeInvalidation(() => setRev((r) => r + 1)), []);
  useEffect(() => {
    let live = true;
    loadFlags()
      .then(() => live && setFailed(false))
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [rev]);
  return { failedToLoad };
}

function readFreshCache(): Map<string, FlagValue> | null {
  if (
    typeof window !== "undefined" &&
    cache &&
    Date.now() - cacheAt < CACHE_TTL_MS
  ) {
    return cache;
  }
  return null;
}

/**
 * Resolve a fixed set of flag keys to their RAW values. `null` while loading.
 */
export function useFlagValues<K extends string>(
  keys: readonly K[]
): Record<K, FlagValue> | null {
  const cacheKey = keys.join(",");
  const [rev, setRev] = useState(0);
  const [values, setValues] = useState<Record<K, FlagValue> | null>(() => {
    const fresh = readFreshCache();
    if (!fresh) {
      return null;
    }
    const out = {} as Record<K, FlagValue>;
    for (const key of keys) {
      const value = fresh.get(key);
      if (value !== undefined) {
        out[key] = value;
      }
    }
    return out;
  });

  useEffect(() => subscribeInvalidation(() => setRev((r) => r + 1)), []);

  useEffect(() => {
    let live = true;
    loadFlags()
      .then((map) => {
        if (!live) {
          return;
        }
        const out = {} as Record<K, FlagValue>;
        for (const key of cacheKey.split(",") as K[]) {
          const value = map.get(key);
          if (value !== undefined) {
            out[key] = value;
          }
        }
        setValues(out);
      })
      .catch((error) => {
        loadFailed = true;
        console.warn("[flags] bundle load failed:", error);
        if (live) {
          setValues({} as Record<K, FlagValue>);
        }
      });
    return () => {
      live = false;
    };
  }, [cacheKey, rev]);

  return values;
}

/**
 * Resolve a fixed set of flag keys to booleans (`value === "on"`).
 * `null` while loading.
 */
export function useFlagBundle<K extends string>(
  keys: readonly K[]
): Record<K, boolean> | null {
  const cacheKey = keys.join(",");
  const [rev, setRev] = useState(0);
  const [values, setValues] = useState<Record<K, boolean> | null>(() => {
    const fresh = readFreshCache();
    if (!fresh) {
      return null;
    }
    const out = {} as Record<K, boolean>;
    for (const key of keys) {
      out[key] = fresh.get(key) === "on";
    }
    return out;
  });

  useEffect(() => subscribeInvalidation(() => setRev((r) => r + 1)), []);

  useEffect(() => {
    let live = true;
    loadFlags()
      .then((map) => {
        if (!live) {
          return;
        }
        const out = {} as Record<K, boolean>;
        for (const key of cacheKey.split(",") as K[]) {
          out[key] = map.get(key) === "on";
        }
        setValues(out);
      })
      .catch((error) => {
        loadFailed = true;
        console.warn("[flags] bundle load failed:", error);
        if (live) {
          const out = {} as Record<K, boolean>;
          for (const key of cacheKey.split(",") as K[]) {
            out[key] = false;
          }
          setValues(out);
        }
      });
    return () => {
      live = false;
    };
  }, [cacheKey, rev]);

  return values;
}

/**
 * Resolve a fixed set of flag keys, seeded with each key's HARD_DEFAULT.
 * Never returns `null` — see file header for fail-open vs fail-closed rules.
 */
export function useFlagValuesWithDefaults<K extends FlagKey>(
  keys: readonly K[]
): Record<K, FlagValue> {
  const cacheKey = keys.join(",");
  const [rev, setRev] = useState(0);
  const [values, setValues] = useState<Record<K, FlagValue>>(() => {
    const out = hardDefaultsFor(keys);
    const fresh = readFreshCache();
    if (fresh) {
      for (const key of keys) {
        const value = fresh.get(key);
        if (value !== undefined) {
          out[key] = value;
        }
      }
    }
    return out;
  });

  useEffect(() => subscribeInvalidation(() => setRev((r) => r + 1)), []);

  useEffect(() => {
    let live = true;
    const wanted = cacheKey.split(",") as K[];
    loadFlags()
      .then((map) => {
        if (!live) {
          return;
        }
        const out = hardDefaultsFor(wanted);
        for (const key of wanted) {
          const value = map.get(key);
          if (value !== undefined) {
            out[key] = value;
          }
        }
        setValues(out);
      })
      .catch((error) => {
        loadFailed = true;
        console.warn("[flags] bundle load failed:", error);
      });
    return () => {
      live = false;
    };
  }, [cacheKey, rev]);

  return values;
}

function hardDefaultsFor<K extends FlagKey>(
  keys: readonly K[]
): Record<K, FlagValue> {
  const out = {} as Record<K, FlagValue>;
  for (const key of keys) {
    out[key] = HARD_DEFAULTS[key];
  }
  return out;
}

/** Single-flag convenience over the same shared fetch. */
export function useResolvedFlag(key: FlagKey): boolean | null {
  const bundle = useFlagBundle([key as string]);
  return bundle ? bundle[key as string] : null;
}
