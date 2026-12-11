"use client";

/**
 * Deduplicates simultaneous GET /api/focus calls fired on the same page
 * mount (e.g. DeviceScopeProvider + HomeLoader / AppsGridLoader /
 * ReviewQueueLoader). Uses a short 5s TTL so mutations or navigations
 * never stay stale while eliminating duplicate mount requests.
 */

const TTL_MS = 2000;
let cached: { data: any; at: number } | null = null;
let inFlight: Promise<any> | null = null;

export function clearFocusCache(): void {
  cached = null;
  inFlight = null;
}

export function fetchFocusShared(): Promise<any> {
  if (cached && Date.now() - cached.at < TTL_MS) {
    return Promise.resolve(cached.data);
  }
  if (!inFlight) {
    inFlight = fetch("/api/focus")
      .then((res) =>
        res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))
      )
      .then((data) => {
        cached = { data, at: Date.now() };
        return data;
      })
      .finally(() => {
        inFlight = null;
      });
  }
  return inFlight;
}
