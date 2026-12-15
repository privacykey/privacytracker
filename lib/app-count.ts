/**
 * Reads how many apps the install holds, from the `{ total }` envelope of
 * `/api/apps?limit=1`.
 *
 * Overlapping callers share one request. The slot clears when the request
 * settles, so a retry after a failure always reaches the server.
 *
 * The nav's badge does not read this: it counts the device scope being
 * viewed, plus custom apps, through `lib/use-nav-app-count.ts`.
 */
let inFlight: Promise<number> | null = null;

export function readAppCount(): Promise<number> {
  if (inFlight) {
    return inFlight;
  }
  const read = fetch("/api/apps?limit=1")
    .then((res) =>
      res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))
    )
    .then(({ total }: { total: number }) => {
      if (typeof total !== "number") {
        throw new Error("Invalid apps count");
      }
      return total;
    })
    .finally(() => {
      inFlight = null;
    });
  inFlight = read;
  return read;
}
