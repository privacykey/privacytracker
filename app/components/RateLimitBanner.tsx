"use client";

/**
 * Inline rate-limit banner with live countdown and auto-retry.
 * Subscribes to `/api/rate-limit/status`, ticks a 1 Hz countdown
 * driven by the local clock, and fires `onResume` the moment the
 * cooldown elapses so the parent can re-issue its interrupted request.
 *
 * Manual "Retry now" calls DELETE on the status endpoint to zero the
 * cooldown server-side, then fires `onResume`. If Apple is still
 * rate-limiting, the parent's retry will get a fresh 429 and the
 * banner re-appears on the next poll.
 */

import { useTranslations } from "next-intl";
import { useCallback, useEffect, useRef, useState } from "react";
import type { RateLimitCategory } from "@/lib/rate-limit";

interface RateLimitSnapshot {
  active: boolean;
  category: RateLimitCategory;
  reason: string;
  resumeAt: number;
}

interface RateLimitStatusResponse {
  scrape: RateLimitSnapshot;
  search: RateLimitSnapshot;
  serverNow: number;
}

interface Props {
  /** Which Apple endpoint this surface relies on. */
  category: RateLimitCategory;
  /**
   * Called when the local countdown reaches 0 (timer elapsed or
   * "Retry now" clicked). Parent should re-issue whatever request the
   * 429 interrupted. The banner clears its visible state immediately
   * after firing.
   */
  onResume?: () => void;
  /** Polling cadence while cooldown is active. Defaults to 4500 ms. */
  pollIntervalMs?: number;
  /** If true, keep polling even when no cooldown is active. */
  pollWhenIdle?: boolean;
  /** `inline` sits flush in a surface; `floating` adds shadow + margin. */
  variant?: "inline" | "floating";
}

// English fallback map — kept after the JSX swapped to translator
// lookups; it documents what the `rate_limit_banner.<category>_*` keys
// mean and covers the case where a translation key is missing.
const HUMAN_LABEL: Record<RateLimitCategory, { title: string; what: string }> =
  {
    search: {
      title: "Apple search service is throttled",
      what: "Apple has rate-limited iTunes Search lookups from this app. New search results may be missing or stale until this clears.",
    },
    scrape: {
      title: "Apple App Store is throttled",
      what: "Apple is temporarily blocking App Store page reads. Re-syncs and new imports can't fetch fresh privacy labels until this clears.",
    },
  };

type Translator = (
  key: string,
  values?: Record<string, string | number>
) => string;

function formatCountdown(remainingMs: number, t: Translator): string {
  const totalSec = Math.max(0, Math.ceil(remainingMs / 1000));
  if (totalSec < 60) {
    return t("countdown_seconds", { seconds: totalSec });
  }
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return s === 0
    ? t("countdown_minutes", { minutes: m })
    : t("countdown_minutes_seconds", {
        minutes: m,
        seconds: s.toString().padStart(2, "0"),
      });
}

const RATE_LIMIT_DEDUPE_MS = 2000;
let rateLimitCache: { data: RateLimitStatusResponse; at: number } | null = null;
let rateLimitInFlight: Promise<RateLimitStatusResponse | null> | null = null;

function fetchRateLimitStatusShared(
  force = false
): Promise<RateLimitStatusResponse | null> {
  if (
    !force &&
    rateLimitCache &&
    Date.now() - rateLimitCache.at < RATE_LIMIT_DEDUPE_MS
  ) {
    return Promise.resolve(rateLimitCache.data);
  }
  if (!rateLimitInFlight) {
    rateLimitInFlight = fetch("/api/rate-limit/status", { cache: "no-store" })
      .then((res) =>
        res.ok ? (res.json() as Promise<RateLimitStatusResponse>) : null
      )
      .then((data) => {
        if (data) {
          rateLimitCache = { data, at: Date.now() };
        }
        return data;
      })
      .catch(() => null)
      .finally(() => {
        rateLimitInFlight = null;
      });
  }
  return rateLimitInFlight;
}

export default function RateLimitBanner({
  category,
  onResume,
  variant = "inline",
  pollIntervalMs = 4500,
  pollWhenIdle = false,
}: Props) {
  const t = useTranslations("rate_limit_banner");
  // null until first fetch — render nothing so we don't flash an empty banner.
  const [snapshot, setSnapshot] = useState<RateLimitSnapshot | null>(null);
  // Local-clock countdown, recomputed every second from snapshot.resumeAt.
  const [remainingMs, setRemainingMs] = useState(0);
  const [showDetails, setShowDetails] = useState(false);
  const [retrying, setRetrying] = useState(false);

  // Latch so we don't fire onResume twice per countdown.
  const resumedRef = useRef(false);

  const fetchStatus = useCallback(
    async (force = false) => {
      const data = await fetchRateLimitStatusShared(force);
      if (!data) {
        return;
      }
      const next = data[category];
      setSnapshot(next);
      if (next.active) {
        // Re-arm the resume latch when a fresh 429 lands during a countdown.
        resumedRef.current = false;
      }
    },
    [category]
  );

  // Initial fetch + interval (paused while hidden). Polling only runs while a
  // cooldown is active unless `pollWhenIdle` is true.
  useEffect(() => {
    void fetchStatus();
    const isActive = snapshot?.active ?? false;
    if (!(isActive || pollWhenIdle)) {
      return;
    }
    const id = setInterval(() => {
      if (!document.hidden) {
        void fetchStatus(true);
      }
    }, pollIntervalMs);
    const onVisibility = () => {
      if (!document.hidden) {
        void fetchStatus(true);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisibility);
    };
    // snapshot.active retriggers this effect to start/stop the interval.
  }, [fetchStatus, snapshot?.active, pollIntervalMs, pollWhenIdle]);

  // Local 1 Hz countdown tick driven by snapshot.resumeAt.
  useEffect(() => {
    if (!snapshot?.active) {
      return;
    }
    const compute = () => {
      const ms = Math.max(0, snapshot.resumeAt - Date.now());
      setRemainingMs(ms);
      if (ms === 0 && !resumedRef.current) {
        resumedRef.current = true;
        // Hide the banner so the parent has a clean stage for retry.
        setSnapshot((prev) =>
          prev ? { ...prev, active: false, resumeAt: 0, reason: "" } : prev
        );
        if (onResume) {
          // Defer one tick so React commits the hide before the parent retries.
          setTimeout(() => {
            onResume();
          }, 0);
        }
      }
    };
    compute();
    const id = setInterval(compute, 1000);
    return () => {
      clearInterval(id);
    };
  }, [snapshot?.active, snapshot?.resumeAt, onResume]);

  const handleManualRetry = useCallback(async () => {
    if (retrying) {
      return;
    }
    setRetrying(true);
    try {
      const res = await fetch("/api/rate-limit/status", {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ category }),
      });
      if (res.ok) {
        rateLimitCache = null;
        // Optimistically hide the banner; next poll confirms.
        resumedRef.current = true;
        setSnapshot((prev) =>
          prev ? { ...prev, active: false, resumeAt: 0, reason: "" } : prev
        );
        if (onResume) {
          onResume();
        }
      }
    } catch {
      // Swallow — UI stays mounted, user can click again.
    } finally {
      setRetrying(false);
    }
  }, [category, onResume, retrying]);

  if (!snapshot?.active) {
    return null;
  }

  // Localise title + body per category. The English fallback
  // (`HUMAN_LABEL`) covers the case where a new category lands without
  // a matching translation key.
  const meta = (() => {
    try {
      return {
        title: t(`${category}_title`),
        what: t(`${category}_what`),
      };
    } catch {
      return HUMAN_LABEL[category];
    }
  })();
  const className = `rate-limit-banner rate-limit-banner--${variant}`;

  return (
    <div
      aria-live="polite"
      className={className}
      data-rate-category={category}
      role="status"
    >
      <div className="rate-limit-banner-row">
        <span aria-hidden="true" className="rate-limit-banner-icon">
          ⏳
        </span>
        <div className="rate-limit-banner-text">
          <div className="rate-limit-banner-title">{meta.title}</div>
          <div className="rate-limit-banner-sub">
            {meta.what}{" "}
            <span className="rate-limit-banner-countdown">
              {t.rich("auto_retry", {
                countdown: formatCountdown(remainingMs, t),
                strong: (chunks) => <strong>{chunks}</strong>,
              })}
            </span>
          </div>
        </div>
        <div className="rate-limit-banner-actions">
          <button
            className="btn btn-secondary btn-sm"
            disabled={retrying}
            onClick={() => void handleManualRetry()}
            type="button"
          >
            {retrying ? t("retrying") : t("retry_now")}
          </button>
        </div>
      </div>
      {snapshot.reason && (
        <div className="rate-limit-banner-details">
          <button
            aria-expanded={showDetails}
            className="link-button-inline"
            onClick={() => setShowDetails((d) => !d)}
            type="button"
          >
            {showDetails ? t("hide_details") : t("show_details")}
          </button>
          {showDetails && (
            <div className="rate-limit-banner-reason">
              <p>
                {t("reason_body", {
                  scope:
                    category === "search"
                      ? t("reason_scope_search")
                      : t("reason_scope_scrape"),
                })}
              </p>
              <p className="rate-limit-banner-reason-meta">
                <code>{snapshot.reason}</code>
              </p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
