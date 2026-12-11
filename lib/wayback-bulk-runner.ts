/**
 * Orchestrates a bulk Wayback import across every app, persisting state to
 * SQLite after each app so a server crash mid-run can be resumed on the
 * next startup.
 *
 * Called from two places:
 *   - `POST /api/wayback/import-all` (user-initiated, optionally streaming)
 *   - `instrumentation.ts` startup (auto-resume, always background / buffered)
 *
 * The runner owns both the durable state blob (`wayback_bulk_state`) and
 * the cross-request mutex (`wayback_import_running`):
 *
 *   - Entry: seeds or reuses state, acquires mutex, emits `batch-start`.
 *   - Each app boundary: marks in_progress → runs `importAppHistory` →
 *     marks done/failed, writes per-app activity row, rewrites state blob.
 *   - Clean completion: writes summary activity + audit, clears state +
 *     mutex, emits `summary`.
 *   - Exception escape: state + mutex are intentionally left in place so
 *     the next server startup can resume.
 *
 * Resume granularity is at the app boundary. If we died processing
 * Instagram, the resumed run re-starts Instagram from scratch —
 * `importAppHistory` is safe to re-run because its per-target dedup
 * (`alreadyCovered` + `existing.some(row => row.wayback_snapshot_url === url)`)
 * prevents duplicate snapshot rows, and Save-Page-Now is idempotent on
 * Wayback's side.
 */

import crypto from "node:crypto";
import { recordActivity } from "./activity";
import db from "./db";
import {
  type ImportAppHistoryResult,
  type ImportProgressEvent,
  importAppHistory,
} from "./historical-import";
import { withLiveBulkRun } from "./live-bulk-runs";
import { recordAudit } from "./security";
import { isAbortError, isWaybackUnavailableError } from "./wayback";
import {
  acquireBulkMutex,
  clearBulkState,
  hasPendingWork,
  isBulkMutexHeld,
  type QueueEntry,
  readBulkState,
  releaseBulkMutex,
  summariseState,
  type WaybackBulkState,
  type WaybackBulkTotals,
  writeBulkState,
  zeroTotals,
} from "./wayback-bulk-state";

/** Shape of the rows we pull from `apps` to seed the queue. */
export interface AppRow {
  id: string;
  name: string;
  url: string;
}

/**
 * Writer for streaming NDJSON events. The POST handler passes a real writer
 * backed by a `ReadableStream` controller; buffered callers (the resume
 * path) pass nothing and events are dropped.
 */
export type StreamWriter = (obj: unknown) => void;

export interface RunBulkOptions {
  /** Actor IP for audit-log rows. Null for server-driven resumes. */
  actorIp?: string | null;
  /**
   * What initiated the run. 'manual' = POST from the UI, 'resume' = server
   * restart with leftover state. Drives the activity-log copy and the
   * `bulk-resumed` detail tag.
   */
  initiator: "manual" | "resume";
  /**
   * Pre-loaded state from a previous run. When provided, the runner skips
   * queue initialisation and continues from the leftover queue.
   */
  resumeState?: WaybackBulkState;
  /** Whether the original caller requested `?stream=1`. Informational. */
  streamRequested?: boolean;
  /** NDJSON event sink. Omit for buffered / background runs. */
  streamWriter?: StreamWriter;
  /** User-Agent for audit-log rows. Null for server-driven resumes. */
  userAgent?: string | null;
}

export interface RunBulkResult {
  durationMs: number;
  totals: WaybackBulkTotals;
}

const activeRunAbortControllers = new Map<string, AbortController>();

/**
 * archive.org throttling (429 / 5xx from the index, availability, or replay
 * endpoints, or a connection it refuses outright). The first strike waits
 * out `Retry-After` (bounded) and retries the same app; a second
 * consecutive strike pauses the queue — the state blob keeps every
 * unprocessed app as `pending`, so "Resume queue" later picks up exactly
 * where the archive cut us off. Without this a throttled bulk run used to
 * march through the whole fleet recording silent misses.
 *
 * With no `Retry-After` (always the case for a refused connection) the wait
 * is five minutes: archive.org's blocks have been reported to last about
 * that long, so a shorter retry lands inside the block and only extends it.
 */
const MAX_RATE_LIMIT_RETRIES = 1;
const RATE_LIMIT_MIN_BACKOFF_MS = 1_000;
const RATE_LIMIT_DEFAULT_BACKOFF_MS = 300_000;
const RATE_LIMIT_MAX_BACKOFF_MS = 900_000;

export function rateLimitBackoffMs(retryAfterMs: number | null): number {
  const requested = retryAfterMs ?? RATE_LIMIT_DEFAULT_BACKOFF_MS;
  return Math.min(
    RATE_LIMIT_MAX_BACKOFF_MS,
    Math.max(RATE_LIMIT_MIN_BACKOFF_MS, requested)
  );
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("Wayback import cancelled", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Wayback import cancelled", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function requestActiveBulkWaybackCancel(runId?: string | null): boolean {
  if (runId) {
    const controller = activeRunAbortControllers.get(runId);
    if (!controller) {
      return false;
    }
    controller.abort();
    return true;
  }

  let aborted = false;
  for (const controller of activeRunAbortControllers.values()) {
    controller.abort();
    aborted = true;
  }
  return aborted;
}

/**
 * Check whether a new manual run can be started. Returns `{ ok: true }` if
 * no other run is active, otherwise `{ ok: false, reason: 'busy' }` so the
 * POST handler can map to a 409 response.
 */
export function canStartManualRun():
  | { ok: true }
  | { ok: false; reason: "busy" } {
  if (isBulkMutexHeld() || readBulkState() !== null) {
    return { ok: false, reason: "busy" };
  }
  return { ok: true };
}

/**
 * Query all apps eligible for Wayback import and turn them into a fresh
 * pending queue. Used when no resume state exists.
 */
export function buildInitialQueue(): { queue: QueueEntry[]; appCount: number } {
  const apps = db
    .prepare(
      `SELECT id, url, name
         FROM apps
        WHERE url IS NOT NULL AND TRIM(url) != ''
        ORDER BY name COLLATE NOCASE ASC`
    )
    .all() as AppRow[];
  return {
    queue: apps.map<QueueEntry>((app) => ({
      appId: app.id,
      appName: app.name,
      status: "pending",
    })),
    appCount: apps.length,
  };
}

/**
 * Main loop. Preconditions:
 *   - If `resumeState` is present, callers should have already acquired
 *     the mutex (or the runner will do so defensively).
 *   - If absent, the runner creates a fresh state blob.
 *
 * Callers are responsible for any HTTP-level concerns (rate limiting,
 * request parsing). This function only talks to the DB + activity log.
 *
 * Live in this process until it settles, so the boot-time resume check
 * never mistakes it for a run a previous process left behind.
 */
export function runBulkWaybackImport(
  options: RunBulkOptions
): Promise<RunBulkResult> {
  return withLiveBulkRun("wayback", () => runBulkWaybackImportLoop(options));
}

async function runBulkWaybackImportLoop(
  options: RunBulkOptions
): Promise<RunBulkResult> {
  const writer: StreamWriter = options.streamWriter ?? (() => {});

  // Seed (or reuse) state. For a fresh run, we write it immediately so a
  // crash during the first app still leaves enough breadcrumbs to resume.
  let state: WaybackBulkState;
  if (options.resumeState) {
    state = options.resumeState;
    // The blob still names whoever started the run. Record who runs it
    // now, before the first write: 'resume' from the boot-time check,
    // 'manual' from the Resume queue button. The Settings pill, the
    // resume summary and audit action, and TaskCenter's card all read it.
    state.initiator = options.initiator;
    // Mark every `in_progress` back to `pending` — those are apps that
    // were mid-flight when the process died. We'll redo them from scratch,
    // and un-count the attempt, as the throttled-retry path below does:
    // redoing one counts it again.
    for (const entry of state.queue) {
      if (entry.status === "in_progress") {
        entry.status = "pending";
        state.totals.appsAttempted = Math.max(
          0,
          state.totals.appsAttempted - 1
        );
      }
    }
  } else {
    const { queue } = buildInitialQueue();
    state = {
      version: 1, // writeBulkState overrides, but keeps the type happy
      runId: crypto.randomUUID(),
      startedAt: Date.now(),
      initiator: options.initiator,
      updatedAt: Date.now(),
      currentAppId: null,
      status: "running",
      queue,
      totals: zeroTotals(),
      streamRequested: options.streamRequested ?? false,
    };
  }

  // Defensively (re)acquire the mutex. The POST handler will have already
  // taken it, but the resume path doesn't, and a redundant set to 'true'
  // is harmless.
  state.status = "running";
  state.pausedAt = undefined;
  state.pauseCause = undefined;
  state.pauseRequestedAt = undefined;
  state.cancelRequestedAt = undefined;
  acquireBulkMutex();
  writeBulkState(state);
  const abortController = new AbortController();
  activeRunAbortControllers.set(state.runId, abortController);

  const runStartedAt = Date.now();
  let rateLimitRetries = 0;

  writer({
    type: "batch-start",
    total: state.queue.length,
    startedAt: state.startedAt,
    initiator: state.initiator,
    runId: state.runId,
  });

  try {
    for (let i = 0; i < state.queue.length; i++) {
      const entry = state.queue[i];
      // Skip apps already completed in a previous life. `failed` entries
      // from a prior crash are NOT retried automatically — users can
      // kick off a new run to retry.
      if (entry.status === "done" || entry.status === "failed") {
        continue;
      }

      const preAppControl = finishIfControlRequested(
        state,
        writer,
        runStartedAt,
        options
      );
      if (preAppControl) {
        return preAppControl;
      }

      // Mark in-flight + persist before any work so a crash here is visible.
      entry.status = "in_progress";
      entry.startedAt = Date.now();
      entry.finishedAt = undefined;
      entry.error = undefined;
      state.currentAppId = entry.appId;
      state.totals.appsAttempted++;
      writeBulkState(state);

      writer({
        type: "app-start",
        appId: entry.appId,
        name: entry.appName,
        index: i,
        total: state.queue.length,
      });

      const app = lookupAppRow(entry.appId);
      // App may have been deleted between the original queue build and
      // now. Mark failed and move on rather than crashing the whole run.
      if (!app?.url) {
        const missingMsg = "App no longer has a URL — may have been deleted.";
        entry.status = "failed";
        entry.finishedAt = Date.now();
        entry.error = missingMsg;
        state.totals.failed++;
        state.currentAppId = null;
        writeBulkState(state);
        writer({
          type: "app-done",
          appId: entry.appId,
          name: entry.appName,
          index: i,
          total: state.queue.length,
          error: missingMsg,
        });
        continue;
      }

      try {
        const result = await importAppHistory(app, {
          signal: abortController.signal,
          onProgress: (event: ImportProgressEvent) =>
            writer({ type: "target", ...event }),
        });
        rateLimitRetries = 0;
        accumulateTotals(state.totals, result);
        entry.status = "done";
        entry.finishedAt = Date.now();
        entry.imported = result.imported;
        entry.unchanged = result.unchanged;
        entry.skipped = result.skipped;
        entry.failed = result.failed;
        entry.snapshotsRequested = result.snapshotsRequested ?? 0;
        state.currentAppId = null;
        writeBulkState(state);

        recordActivity({
          type: "wayback_import",
          status: pickAppActivityStatus(result),
          appId: app.id,
          appName: app.name,
          summary: buildAppSummary(app.name, result),
          detail: {
            mode: "bulk-app",
            result,
            resumedRun: state.initiator === "resume",
          },
          startedAt: entry.startedAt ?? Date.now(),
        });

        writer({
          type: "app-done",
          appId: entry.appId,
          name: entry.appName,
          index: i,
          total: state.queue.length,
          result,
        });
      } catch (error) {
        if (isAbortError(error)) {
          state.currentAppId = null;
          const cancelled = finishIfControlRequested(
            state,
            writer,
            runStartedAt,
            options
          );
          if (cancelled) {
            return cancelled;
          }
          throw error;
        }
        if (isWaybackUnavailableError(error)) {
          // Nothing is wrong with the app — the archive refused us. Put it
          // back to pending (and un-count the attempt) so a retry or a
          // later resume processes it from scratch.
          entry.status = "pending";
          entry.finishedAt = undefined;
          entry.error = error.message.slice(0, 200);
          state.currentAppId = null;
          state.totals.appsAttempted = Math.max(
            0,
            state.totals.appsAttempted - 1
          );
          writeBulkState(state);

          if (rateLimitRetries < MAX_RATE_LIMIT_RETRIES) {
            rateLimitRetries++;
            const delayMs = rateLimitBackoffMs(error.retryAfterMs);
            writer({
              type: "backoff",
              appId: entry.appId,
              name: entry.appName,
              delayMs,
              reason: error.message,
            });
            recordActivity({
              type: "wayback_import",
              status: "partial",
              appId: app.id,
              appName: app.name,
              summary:
                `archive.org throttled the Wayback import — waiting ${Math.ceil(
                  delayMs / 1000
                )}s before retrying ${app.name}`.slice(0, 200),
              detail: {
                mode: "bulk-backoff",
                delayMs,
                errorMessage: error.message,
                resumedRun: state.initiator === "resume",
              },
              startedAt: entry.startedAt ?? Date.now(),
            });
            try {
              await sleepAbortable(delayMs, abortController.signal);
            } catch (sleepError) {
              if (isAbortError(sleepError)) {
                const cancelled = finishIfControlRequested(
                  state,
                  writer,
                  runStartedAt,
                  options
                );
                if (cancelled) {
                  return cancelled;
                }
              }
              throw sleepError;
            }
            // Re-run this app: the loop's pre-app control check still
            // fires, so a pause/cancel requested during the wait is honoured.
            i -= 1;
            continue;
          }

          return pauseRun(state, writer, runStartedAt, options, {
            cause: "rate_limited",
            message: error.message,
          });
        }
        const message =
          error instanceof Error ? error.message : "import failed";
        entry.status = "failed";
        entry.finishedAt = Date.now();
        entry.error = message.slice(0, 200);
        state.totals.failed++;
        state.currentAppId = null;
        writeBulkState(state);

        recordActivity({
          type: "wayback_import",
          status: "error",
          appId: app.id,
          appName: app.name,
          summary: `Wayback import failed for ${app.name}: ${message}`.slice(
            0,
            200
          ),
          detail: {
            mode: "bulk-app",
            errorMessage: message,
            resumedRun: state.initiator === "resume",
          },
          startedAt: entry.startedAt ?? Date.now(),
        });

        writer({
          type: "app-done",
          appId: entry.appId,
          name: entry.appName,
          index: i,
          total: state.queue.length,
          error: message,
        });
      }

      const postAppControl = finishIfControlRequested(
        state,
        writer,
        runStartedAt,
        options
      );
      if (postAppControl) {
        return postAppControl;
      }
    }

    // Clean completion. Write the summary row, clear state + mutex.
    const durationMs = Date.now() - runStartedAt;
    writer({ type: "summary", totals: state.totals, durationMs });

    recordActivity({
      type: "wayback_import",
      status: state.totals.failed > 0 ? "partial" : "ok",
      summary: buildBulkSummary(
        state.totals,
        state.initiator,
        state.queue.length
      ),
      detail: {
        mode: state.initiator === "resume" ? "bulk-resumed" : "bulk",
        totals: state.totals,
        runId: state.runId,
      },
      startedAt: state.startedAt,
    });
    recordAudit({
      action:
        state.initiator === "resume"
          ? "wayback.import.bulk.resumed.success"
          : "wayback.import.bulk.success",
      actorIp: options.actorIp ?? null,
      userAgent: options.userAgent ?? null,
      success: true,
      detail:
        `apps=${state.queue.length} imported=${state.totals.imported} ` +
        `unchanged=${state.totals.unchanged} skipped=${state.totals.skipped} ` +
        `failed=${state.totals.failed}`,
    });

    clearBulkState();
    releaseBulkMutex();

    return { totals: state.totals, durationMs };
  } catch (error) {
    // Outer catch — this fires if the loop itself crashes (DB I/O error,
    // OOM, etc.), not for per-app failures which are handled inline above.
    // We INTENTIONALLY leave state + mutex in place so `instrumentation.ts`
    // can pick up on the next startup.
    const message =
      error instanceof Error ? error.message : "Bulk import failed";
    writer({ type: "error", error: message });
    recordActivity({
      type: "wayback_import",
      status: "error",
      summary: `Bulk Wayback import aborted: ${message}`.slice(0, 200),
      detail: {
        mode: "bulk",
        errorMessage: message,
        totals: state.totals,
        runId: state.runId,
      },
      startedAt: state.startedAt,
    });
    recordAudit({
      action: "wayback.import.bulk.failed",
      actorIp: options.actorIp ?? null,
      userAgent: options.userAgent ?? null,
      success: false,
      detail: message.slice(0, 200),
    });
    throw error;
  } finally {
    if (activeRunAbortControllers.get(state.runId) === abortController) {
      activeRunAbortControllers.delete(state.runId);
    }
  }
}

function syncControlStatusFromDisk(state: WaybackBulkState): void {
  const row = db
    .prepare(
      `SELECT
         CASE WHEN json_valid(value) THEN json_extract(value, '$.version') END AS version,
         CASE WHEN json_valid(value) THEN json_extract(value, '$.runId') END AS runId,
         CASE WHEN json_valid(value) THEN json_type(value, '$.queue') END AS queueType,
         CASE WHEN json_valid(value) THEN json_extract(value, '$.status') END AS status,
         CASE WHEN json_valid(value) THEN json_extract(value, '$.pauseRequestedAt') END AS pauseRequestedAt,
         CASE WHEN json_valid(value) THEN json_extract(value, '$.cancelRequestedAt') END AS cancelRequestedAt
       FROM app_settings
      WHERE key = 'wayback_bulk_state'`
    )
    .get() as
    | {
        cancelRequestedAt: number | null;
        pauseRequestedAt: number | null;
        queueType: string | null;
        runId: string | null;
        status: string | null;
        version: number | null;
      }
    | undefined;
  if (
    !row ||
    (row.version !== 1 && row.version !== 2) ||
    row.queueType !== "array" ||
    row.runId !== state.runId
  ) {
    return;
  }
  if (row.status === "pause_requested" || row.status === "cancel_requested") {
    state.status = row.status;
    state.pauseRequestedAt = row.pauseRequestedAt ?? undefined;
    state.cancelRequestedAt = row.cancelRequestedAt ?? undefined;
  }
}

function finishIfControlRequested(
  state: WaybackBulkState,
  writer: StreamWriter,
  runStartedAt: number,
  options: RunBulkOptions
): RunBulkResult | null {
  syncControlStatusFromDisk(state);

  if (state.status === "pause_requested") {
    return pauseRun(state, writer, runStartedAt, options, { cause: "user" });
  }

  if (state.status === "cancel_requested") {
    const durationMs = Date.now() - runStartedAt;
    const summary = summariseState(state);
    const message = `Wayback import cancelled — ${summary.remaining} of ${summary.total} app${
      summary.total === 1 ? "" : "s"
    } not processed`;

    writer({
      type: "cancelled",
      totals: state.totals,
      durationMs,
      summary,
    });
    recordActivity({
      type: "wayback_import",
      status: "cancelled",
      summary: message,
      detail: {
        mode: "bulk",
        cancelled: true,
        totals: state.totals,
        runId: state.runId,
        remaining: summary.remaining,
        total: summary.total,
      },
      startedAt: state.startedAt,
    });
    recordAudit({
      action: "wayback.import.bulk.cancelled",
      actorIp: options.actorIp ?? null,
      userAgent: options.userAgent ?? null,
      success: true,
      detail: `remaining=${summary.remaining} total=${summary.total}`,
    });
    clearBulkState();
    releaseBulkMutex();
    return { totals: state.totals, durationMs };
  }

  return null;
}

/**
 * Park the queue at an app boundary. `cause: 'user'` is the Settings
 * "Pause queue" button; `cause: 'rate_limited'` is the runner protecting
 * itself from a throttled archive. Both leave the state blob (with the
 * cause) so Settings can explain why the queue stopped and offer Resume.
 */
function pauseRun(
  state: WaybackBulkState,
  writer: StreamWriter,
  runStartedAt: number,
  options: RunBulkOptions,
  pause: { cause: "user" | "rate_limited"; message?: string }
): RunBulkResult {
  const durationMs = Date.now() - runStartedAt;
  state.status = "paused";
  state.pausedAt = Date.now();
  state.pauseCause = pause.cause;
  state.currentAppId = null;
  writeBulkState(state);
  releaseBulkMutex();

  const summary = summariseState(state);
  const apps = `${summary.remaining} of ${summary.total} app${
    summary.total === 1 ? "" : "s"
  }`;
  const message =
    pause.cause === "rate_limited"
      ? `Wayback import paused — archive.org is rate-limiting requests; ${apps} remaining. Resume from Settings once it clears.`
      : `Wayback import paused — ${apps} remaining`;

  writer({
    type: "paused",
    cause: pause.cause,
    totals: state.totals,
    durationMs,
    summary,
  });
  recordActivity({
    type: "wayback_import",
    status: "cancelled",
    summary: message.slice(0, 200),
    detail: {
      mode: "bulk-paused",
      cause: pause.cause,
      errorMessage: pause.message,
      totals: state.totals,
      runId: state.runId,
    },
    startedAt: state.startedAt,
  });
  recordAudit({
    action: "wayback.import.bulk.paused",
    actorIp: options.actorIp ?? null,
    userAgent: options.userAgent ?? null,
    success: true,
    detail: `cause=${pause.cause} remaining=${summary.remaining} total=${summary.total}`,
  });
  return { totals: state.totals, durationMs };
}

function lookupAppRow(appId: string): AppRow | null {
  const row = db
    .prepare("SELECT id, url, name FROM apps WHERE id = ?")
    .get(appId) as AppRow | undefined;
  if (!row) {
    return null;
  }
  return row;
}

function accumulateTotals(
  totals: WaybackBulkTotals,
  result: ImportAppHistoryResult
): void {
  totals.targetsAttempted += result.attempted;
  totals.imported += result.imported;
  totals.unchanged += result.unchanged;
  totals.skipped += result.skipped;
  totals.failed += result.failed;
  totals.snapshotsRequested += result.snapshotsRequested ?? 0;
  if (result.imported > 0) {
    totals.appsWithImports++;
  }
}

function buildBulkSummary(
  totals: WaybackBulkTotals,
  initiator: "manual" | "resume",
  queueLength: number
): string {
  const parts: string[] = [];
  parts.push(`${totals.imported} imported`);
  if (totals.unchanged) {
    parts.push(`${totals.unchanged} no-op`);
  }
  if (totals.skipped) {
    parts.push(`${totals.skipped} skipped`);
  }
  if (totals.failed) {
    parts.push(`${totals.failed} failed`);
  }
  if (totals.snapshotsRequested) {
    parts.push(
      `${totals.snapshotsRequested} snapshot${
        totals.snapshotsRequested === 1 ? "" : "s"
      } requested`
    );
  }
  const prefix =
    initiator === "resume" ? "Wayback import (resumed)" : "Wayback import";
  return `${prefix} across ${queueLength} apps: ${parts.join(", ")}`.slice(
    0,
    200
  );
}

function pickAppActivityStatus(result: ImportAppHistoryResult) {
  if (result.failed === 0) {
    return "ok" as const;
  }
  const anySuccess = result.imported > 0 || result.unchanged > 0;
  return anySuccess ? ("partial" as const) : ("error" as const);
}

function buildAppSummary(
  appName: string,
  result: ImportAppHistoryResult
): string {
  const parts: string[] = [];
  if (result.imported) {
    parts.push(`${result.imported} imported`);
  }
  if (result.unchanged) {
    parts.push(`${result.unchanged} no-op`);
  }
  if (result.skipped) {
    parts.push(`${result.skipped} skipped`);
  }
  if (result.failed) {
    parts.push(`${result.failed} failed`);
  }
  if (result.snapshotsRequested) {
    parts.push(
      `${result.snapshotsRequested} snapshot${
        result.snapshotsRequested === 1 ? "" : "s"
      } requested`
    );
  }
  const tail = parts.length ? parts.join(", ") : "nothing to do";
  return `Wayback import for ${appName}: ${tail}`.slice(0, 200);
}

/**
 * Public summary of what runBulkWaybackImport will find on disk. Used by
 * the GET handler + instrumentation startup check. Always safe to call
 * from anywhere — no side effects.
 */
export function describeCurrentRun(): {
  running: boolean;
  mutexHeld: boolean;
  status: WaybackBulkState["status"] | "idle" | "stale";
  state: WaybackBulkState | null;
  summary: ReturnType<typeof summariseState> | null;
  currentAppName: string | null;
  stale: boolean;
} {
  const state = readBulkState();
  const mutexHeld = isBulkMutexHeld();
  const summary = state ? summariseState(state) : null;
  const currentAppName = state?.currentAppId
    ? (state.queue.find((e) => e.appId === state.currentAppId)?.appName ?? null)
    : null;
  // "Stale" = mutex is still held but either the state is gone or has no
  // work left. Startup will clear this to unblock future manual runs.
  const stale = mutexHeld && !hasPendingWork(state);
  const status = stale
    ? "stale"
    : (state?.status ?? (mutexHeld ? "running" : "idle"));
  return {
    running: mutexHeld && !stale && status !== "paused",
    mutexHeld,
    status,
    state,
    summary,
    currentAppName,
    stale,
  };
}
