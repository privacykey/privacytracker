"use client";

import { useEffect, useState } from "react";
import {
  type FlagKey,
  type FlagValue,
  HARD_DEFAULTS,
} from "./feature-flag-rules";

/**
 * Client-side resolved-flag reader for Rust-core Phase 0.
 *
 * Pages used to call `resolveFlagFromDb()` in their server component and
 * pass the results down as props. Shells can't do that, and the old
 * `useFlag` hook couldn't stand in: it read a resolver context that
 * nothing ever primes on the client, so it always returned
 * HARD_DEFAULTS — every client component gating UI on it ignored focus
 * rules AND user overrides. That hook has been deleted; these hooks are
 * the only client-side flag reader. They read the real resolved values
 * from `GET /api/feature-flags` — the same resolver output, via the
 * `flags[].currentValue` field.
 *
 * The response is the full registry (~42 KB), so it is fetched **once
 * per page load and shared**: the in-flight promise and its result are
 * module-level, so ten components asking for ten different bundles
 * still make one request. The cache deliberately lives for the lifetime
 * of the module (a page load) — flags change through Settings, which
 * navigates, and a stale-by-seconds flag is not worth per-component
 * revalidation.
 *
 * Returns `null` until the values land, so callers can hold rendering
 * rather than paint hard defaults and then flip.
 */

let cache: Map<string, FlagValue> | null = null;
let cacheAt = 0;
/**
 * How long a fetched bundle stays fresh. The cache is module-level, so
 * without an expiry it lives for the whole browser session — and now
 * that the flag-consuming pages are client shells, `router.refresh()`
 * after a settings change re-renders nothing that re-reads flags. The
 * TTL bounds that staleness for every mutation path at once (focus
 * edits, presets, dev menu); the curated toggles additionally clear the
 * cache explicitly for an instant effect. Within one page load every
 * consumer still shares a single fetch.
 */
const CACHE_TTL_MS = 30_000;
let inFlight: Promise<Map<string, FlagValue>> | null = null;
/** True once a load attempt has failed — lets callers distinguish
 *  "resolved off" from "couldn't read" (see RequireFlagGate's failOpen). */
let loadFailed = false;

function loadFlags(): Promise<Map<string, FlagValue>> {
  if (cache && Date.now() - cacheAt < CACHE_TTL_MS) {
    return Promise.resolve(cache);
  }
  if (!inFlight) {
    inFlight = fetch("/api/feature-flags")
      .then((res) =>
        res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))
      )
      .then((json: { flags?: { key: string; currentValue: FlagValue }[] }) => {
        const map = new Map<string, FlagValue>();
        for (const entry of json.flags ?? []) {
          map.set(entry.key, entry.currentValue);
        }
        cache = map;
        cacheAt = Date.now();
        return map;
      })
      .finally(() => {
        inFlight = null;
      });
  }
  return inFlight;
}

/** Testing / navigation escape hatch — drops the module-level cache. */
export function clearFlagBundleCache() {
  cache = null;
  inFlight = null;
  loadFailed = false;
}

/** Whether the shared flag fetch has failed this page load. */
export function useFlagBundleStatus(): { failedToLoad: boolean } {
  const [failedToLoad, setFailed] = useState(loadFailed);
  useEffect(() => {
    let live = true;
    loadFlags()
      .then(() => live && setFailed(false))
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, []);
  return { failedToLoad };
}

/**
 * Resolve a fixed set of flag keys to their RAW values. `null` while
 * loading.
 *
 * Most flags are on/off, so `useFlagBundle` below coerces to boolean —
 * but a few are tri-state. `flag.detail.annotations_sidebar` is
 * `"on" | "off" | "collapsed"` with a HARD_DEFAULT of `"collapsed"`, so
 * `=== "on"` would read it as OFF and silently hide the annotations rail
 * for the default audience. Anything consuming a non-boolean flag must
 * use this instead.
 */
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

export function useFlagValues<K extends string>(
  keys: readonly K[]
): Record<K, FlagValue> | null {
  const cacheKey = keys.join(",");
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
          // Empty map, NOT a map of "off": a tri-state consumer must be
          // able to tell "couldn't read" from "resolved off" and apply
          // its own default (see RequireFlagGate's failOpen).
          setValues({} as Record<K, FlagValue>);
        }
      });
    return () => {
      live = false;
    };
  }, [cacheKey]);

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
          // Fail closed, matching RequireFlagGate: an unreadable flag
          // hides its surface rather than exposing it.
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
  }, [cacheKey]);

  return values;
}

/**
 * Resolve a fixed set of flag keys, seeded with each key's HARD_DEFAULT.
 *
 * Unlike `useFlagValues` this NEVER returns `null` — the first render
 * (and the prerendered HTML, where the module cache is always cold)
 * uses `HARD_DEFAULTS[key]`, and the real resolved values replace them
 * as soon as the shared fetch lands. An unreadable bundle leaves the
 * hard defaults in place.
 *
 * Use this for the many INLINE section gates — `{flagOn && <section/>}`
 * — whose flag defaults `on` and whose rules only ever subtract. Two
 * reasons it beats holding render there:
 *
 *  - No fail-closed cliff. `useFlagBundle` resolves every key to `false`
 *    when the fetch fails, which is right for a gate hiding a surface
 *    that should not exist — but applied to ~40 Settings cards it would
 *    empty the page on a blip. `AppChrome` renders the tree anyway in
 *    that case (its own chrome flags fail OPEN), so what the user
 *    actually gets is a Settings page with every card missing. The hard
 *    default is the safest known value and is exactly what these call
 *    sites rendered before. Pinned by the failure case in
 *    tests/e2e/client-flag-gates.spec.ts.
 *  - No flash on a LATE mount. On a fresh page load nothing paints
 *    early either way — `AppChrome` holds the whole tree until this
 *    bundle settles, because TaskCenterProvider seeds from it at mount.
 *    But the cache has a 30 s TTL and `clearFlagBundleCache()` drops it
 *    outright, so a component mounting after that (a client-side
 *    navigation into Settings, a modal opened later) starts cold with
 *    the chrome already up. Seeding keeps those sections steady.
 *
 * Surfaces whose WRONG state is the visible bug (label hints, tooltips,
 * the social-share modal) must keep holding render via `useFlagBundle`
 * / `useFlagValues` instead: painting them and then taking them away is
 * the regression this migration exists to fix.
 *
 * Values are RAW, so tri-state flags (`flag.devopts.advanced_accordion`
 * is `"on" | "off" | "collapsed"`) read correctly.
 *
 * Like the hooks above, `keys` is expected to be a fixed literal set —
 * the identity of the array is ignored (they are joined into the effect
 * dep) but the CONTENT is read once for the seed, so a key set that
 * changes between renders reads `undefined` for the newly-added key
 * until the effect re-runs. Every call site authors the array inline.
 */
export function useFlagValuesWithDefaults<K extends FlagKey>(
  keys: readonly K[]
): Record<K, FlagValue> {
  const cacheKey = keys.join(",");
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
        // Keep the hard defaults already in state — see the note above.
      });
    return () => {
      live = false;
    };
  }, [cacheKey]);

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
