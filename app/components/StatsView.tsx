"use client";

import Image from "next/image";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { bareVersion } from "../../lib/app-version";
import {
  describeNotificationKind,
  NOTIFICATION_GROUP_ICONS,
  type NotificationKind,
  notificationKindGroup,
} from "../../lib/notification-prefs";
import { CATEGORY_META } from "../../lib/privacy-meta";
import type { PrivacyProfile } from "../../lib/privacy-profile";
import {
  formatRelativeTime,
  type RelativeTranslator,
  STATS_RELATIVE_TIERS,
} from "../../lib/relative-time";
import type { StatsData } from "../../lib/stats";
import type { MatrixData } from "../../lib/stats-views-shared";
import AccessibilityFigureGlyph from "./AccessibilityFigureGlyph";
import CompareAppsView from "./CompareAppsView";
import PrivacyHeatmap from "./charts/PrivacyHeatmap";
import PrivacyRadar, { type PrivacyRadarStatus } from "./charts/PrivacyRadar";
import PrivacySankey from "./charts/PrivacySankey";
import PrivacyTimeline from "./charts/PrivacyTimeline";
import SmallMultiples from "./charts/SmallMultiples";
import InfoTooltip from "./InfoTooltip";
import { Icon } from "./icons/Icon";
import ScopeExportNote from "./ScopeExportNote";
import Toast from "./Toast";

function timeAgo(t: RelativeTranslator, ts: number): string {
  return formatRelativeTime(t, ts, STATS_RELATIVE_TIERS);
}

// Synthetic app_ids mirrored from lib/notifications.ts. Recent Changes pulls
// straight from the `notifications` table, so rows raised against these
// pseudo-apps must be routed to the matching Settings section instead of
// `/apps/<synthetic-id>` (which 404s). Kept in sync by the same contract
// that NotificationBell uses — if a new synthetic id is added upstream,
// both renderers have to learn about it.
const AI_TIMEOUT_NOTIFICATION_APP_ID = "__ai_timeout__";
const MANUAL_APPS_NOTIFICATION_APP_ID = "__manual_apps__";
const IMPORT_COMPLETION_NOTIFICATION_APP_ID = "__import__";
const WAYBACK_RESUME_NOTIFICATION_APP_ID = "__wayback_resume__";
const SYNC_RESUME_NOTIFICATION_APP_ID = "__sync_resume__";
const POLICY_RESUME_NOTIFICATION_APP_ID = "__policy_resume__";

/**
 * Resolve the href + display headline for a recent-change row. Mirrors the
 * routing table in NotificationBell so the two surfaces stay consistent:
 * click a row in the bell and click the same row in "View all" should land
 * the user in the same place. Returns the original app_name as the headline
 * for real-app rows so nothing changes for the common case.
 */
/**
 * Pure router for recent-change rows. Maps a notification's
 * `change_summary[0].type` (and a handful of synthetic app ids) to
 * the deep-link path + visible headline. The caller supplies a
 * `tHeadlines` translator so this stays pure (no React hook calls)
 * while still localising the headline against the active locale.
 */
function resolveRecentChangeDestination(
  n: {
    app_id: string;
    app_name: string;
    change_summary: { type?: string; status?: "ok" | "partial" | "error" }[];
  },
  tHeadlines: (key: string) => string
): { href: string; headline: string } {
  const firstType = n.change_summary[0]?.type;
  if (
    n.app_id === AI_TIMEOUT_NOTIFICATION_APP_ID ||
    firstType === "ai_timeout"
  ) {
    return {
      href: "/dashboard/settings/admin#ai-timeouts",
      headline: tHeadlines("ai_timeout"),
    };
  }
  if (
    n.app_id === MANUAL_APPS_NOTIFICATION_APP_ID ||
    firstType === "manual_apps_prompt"
  ) {
    return {
      href: "/dashboard/settings/import-history?filter=unmatched",
      headline: tHeadlines("unmatched_apps"),
    };
  }
  if (
    n.app_id === IMPORT_COMPLETION_NOTIFICATION_APP_ID ||
    firstType === "import_completed"
  ) {
    const status = n.change_summary[0]?.status;
    return {
      href:
        status === "ok"
          ? "/dashboard/settings/import-history"
          : "/dashboard/settings/import-history?filter=problems",
      headline:
        status === "ok"
          ? tHeadlines("import_finished")
          : status === "partial"
            ? tHeadlines("import_partially_finished")
            : tHeadlines("import_needs_attention"),
    };
  }
  if (
    n.app_id === WAYBACK_RESUME_NOTIFICATION_APP_ID ||
    firstType === "wayback_resumed" ||
    firstType === "wayback_stale_cleared"
  ) {
    return {
      href: "/dashboard/settings/admin#wayback-import",
      headline:
        firstType === "wayback_stale_cleared"
          ? tHeadlines("wayback_lock_cleared")
          : tHeadlines("wayback_resumed"),
    };
  }
  if (
    n.app_id === SYNC_RESUME_NOTIFICATION_APP_ID ||
    firstType === "sync_resumed" ||
    firstType === "sync_stale_cleared"
  ) {
    return {
      href: "/dashboard/settings/sync#sync-status",
      headline:
        firstType === "sync_stale_cleared"
          ? tHeadlines("sync_lock_cleared")
          : tHeadlines("sync_resumed"),
    };
  }
  if (
    n.app_id === POLICY_RESUME_NOTIFICATION_APP_ID ||
    firstType === "policy_resumed" ||
    firstType === "policy_stale_cleared"
  ) {
    return {
      href: "/dashboard/settings/policies#privacy-policies-bulk",
      headline:
        firstType === "policy_stale_cleared"
          ? tHeadlines("policy_lock_cleared")
          : tHeadlines("policy_resumed"),
    };
  }
  return { href: `/apps/${n.app_id}`, headline: n.app_name };
}

export interface StatsFlagState {
  offProfileCard: boolean;
  recentChangesFilter: boolean;
  vizAccessibilityBars: boolean;
  vizCategoryBars: boolean;
  vizCompare: boolean;
  vizHeatmap: boolean;
  vizRadar: boolean;
  vizSankey: boolean;
  vizSmallMultiples: boolean;
  vizTimeline: boolean;
}

export default function StatsView({
  stats,
  trackAccessibility = true,
  flags,
  onRefresh,
}: {
  stats: StatsData;
  /**
   * Server-hydrated mirror of the `track_accessibility_labels` setting.
   * When false, the accessibility summary card and feature-coverage chart
   * are hidden entirely so users who've opted out of the feature don't see
   * a dangling zero stat or an empty panel.
   */
  trackAccessibility?: boolean;
  /** Round 3 wave G — flag.stats.* values resolved server-side. */
  flags?: StatsFlagState;
  /** Soft-refresh callback from StatsLoader after re-syncing a stale app. */
  onRefresh?: () => void;
}) {
  // i18n — page title + the eleven panel headings. The dense per-panel
  // chart labels and tooltips remain English in v1; tracked under the
  // broader sweep.
  const tStats = useTranslations("stats");
  const tPanels = useTranslations("stats.panels");
  const tSubs = useTranslations("stats.subs");
  const tFilter = useTranslations("stats.filter");
  // Recent-change row headlines share the bell's `notifications.headlines.*`
  // namespace so a copy edit ripples to both surfaces.
  const tNotifHeadlines = useTranslations("notifications.headlines");
  const tNotifSublines = useTranslations("notifications.sublines");
  const tNotifKinds = useTranslations("notifications.kinds");

  // All-on defaults so legacy callers without a flags prop render the same
  // pre-flag stats page.
  const f: StatsFlagState = {
    vizHeatmap: flags?.vizHeatmap ?? true,
    vizTimeline: flags?.vizTimeline ?? true,
    vizCompare: flags?.vizCompare ?? true,
    vizSmallMultiples: flags?.vizSmallMultiples ?? true,
    vizSankey: flags?.vizSankey ?? true,
    vizRadar: flags?.vizRadar ?? true,
    vizCategoryBars: flags?.vizCategoryBars ?? true,
    vizAccessibilityBars: flags?.vizAccessibilityBars ?? true,
    recentChangesFilter: flags?.recentChangesFilter ?? true,
    offProfileCard: flags?.offProfileCard ?? true,
  };

  const [reSyncing, setReSyncing] = useState<string | null>(null);
  const [toast, setToast] = useState("");
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Shared chart data fetched once at the StatsView level so Heatmap,
  // SmallMultiples, Sankey, and Radar don't each fire duplicate multi-MB
  // /api/stats/matrix, /api/privacy-profile, and /api/apps requests.
  const needsMatrix =
    f.vizHeatmap ||
    f.vizSmallMultiples ||
    f.vizSankey ||
    f.vizRadar ||
    f.vizCompare;
  const needsProfile = f.vizHeatmap || f.vizSmallMultiples || f.vizCompare;
  const [sharedMatrix, setSharedMatrix] = useState<MatrixData | null>(null);
  const [sharedProfile, setSharedProfile] = useState<
    PrivacyProfile | null | undefined
  >(needsProfile ? undefined : null);

  useEffect(() => {
    if (!needsMatrix) {
      return;
    }
    let live = true;
    fetch("/api/stats/matrix")
      .then((r) => (r.ok ? r.json() : null))
      .then((d: MatrixData | null) => {
        if (live && d) {
          setSharedMatrix(d);
        }
      })
      .catch(() => {
        /* child charts show their own empty/error fallback */
      });
    return () => {
      live = false;
    };
  }, [needsMatrix]);

  useEffect(() => {
    if (!needsProfile) {
      return;
    }
    let live = true;
    fetch("/api/privacy-profile")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (live) {
          setSharedProfile(d?.profile ?? null);
        }
      })
      .catch(() => {
        if (live) {
          setSharedProfile(null);
        }
      });
    return () => {
      live = false;
    };
  }, [needsProfile]);

  useEffect(
    () => () => {
      if (toastTimerRef.current) {
        clearTimeout(toastTimerRef.current);
      }
    },
    []
  );
  // null = radar hasn't reported yet (still loading); true = keep panel;
  // false = no app has a policy summary, hide the whole panel chrome so
  // the Stats page doesn't end on a heading with no content.
  const [radarHasAnyPolicy, setRadarHasAnyPolicy] = useState<boolean | null>(
    null
  );
  // Single-select filter on the Recent Changes feed, keyed by what a row
  // is about (the same `describeNotificationKind` the bell's pills use):
  //
  //   'all'           → every recent change row.
  //   'privacy'       → privacy-label, privacy-policy and privacy-profile
  //                     rows: what an app declares or does differently.
  //   'accessibility' → rows whose every entry is an accessibility label.
  //   'app_updates'   → App Store version updates, which on their own say
  //                     nothing about privacy.
  //   'activity'      → this install's own work: imports, resumed jobs,
  //                     parser and AI warnings.
  //
  // Single-select because a row has exactly one kind; "both on" would
  // never match anything.
  type RecentChangesFilter =
    | "all"
    | "privacy"
    | "accessibility"
    | "app_updates"
    | "activity";
  const [recentChangesFilter, setRecentChangesFilter] =
    useState<RecentChangesFilter>("all");

  const recentKinds = useMemo(
    () =>
      new Map<string, NotificationKind>(
        stats.recentChanges.map((n) => [
          n.id,
          describeNotificationKind(n.change_summary),
        ])
      ),
    [stats.recentChanges]
  );
  const filterOf = useCallback(
    (kind: NotificationKind): Exclude<RecentChangesFilter, "all"> =>
      kind === "accessibility" ? "accessibility" : notificationKindGroup(kind),
    []
  );
  const recentFilterCounts = useMemo(() => {
    const counts: Record<Exclude<RecentChangesFilter, "all">, number> = {
      privacy: 0,
      accessibility: 0,
      app_updates: 0,
      activity: 0,
    };
    for (const kind of recentKinds.values()) {
      counts[filterOf(kind)] += 1;
    }
    return counts;
  }, [recentKinds, filterOf]);

  const visibleChanges = useMemo(() => {
    if (recentChangesFilter === "all") {
      return stats.recentChanges;
    }
    return stats.recentChanges.filter((n) => {
      const kind = recentKinds.get(n.id);
      return kind !== undefined && filterOf(kind) === recentChangesFilter;
    });
  }, [stats.recentChanges, recentChangesFilter, recentKinds, filterOf]);
  const hiddenChangesCount = stats.recentChanges.length - visibleChanges.length;

  const handleRadarStatus = useCallback((status: PrivacyRadarStatus) => {
    setRadarHasAnyPolicy(status.hasAnyPolicy);
  }, []);

  const showToast = (msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) {
      clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = setTimeout(() => setToast(""), 3000);
  };

  const reSyncApp = async (url: string, name: string, id: string) => {
    setReSyncing(id);
    try {
      await fetch("/api/scrape", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ urls: [url], resync: true }),
      });
      showToast(tStats("toast_synced", { name }));
      if (onRefresh) {
        onRefresh();
      } else {
        setTimeout(() => window.location.reload(), 1000);
      }
    } catch (error) {
      console.error(`[stats] Re-sync failed for ${name} (${url}):`, error);
      showToast(tStats("toast_sync_failed"));
    }
    setReSyncing(null);
  };

  const maxCategoryCount = stats.categoryFrequency[0]?.appCount ?? 1;

  // Accessibility headline stat — shown as "X% accessible" with the
  // evaluated denominator on the secondary line. Gated on the feature
  // toggle AND on the denominator being non-zero, so a brand-new library
  // where no app has been re-scraped under the accessibility-aware scraper
  // yet doesn't show a meaningless 0/0.
  const showAccessibilityCard =
    trackAccessibility && stats.appsEvaluatedForAccessibility > 0;
  const accessibilityPct = showAccessibilityCard
    ? Math.round(
        (stats.appsWithAccessibilityLabels /
          stats.appsEvaluatedForAccessibility) *
          100
      )
    : 0;
  // The accessibility chart scales bars against the evaluated denominator,
  // not the top feature's count, so a feature supported by 3 / 10 apps
  // reads as 30% — matching the "out of N apps" label rather than "out of
  // the most-supported feature". `1` guards against divide-by-zero in the
  // (already-suppressed) empty case.
  const accessibilityDenominator =
    stats.appsEvaluatedForAccessibility > 0
      ? stats.appsEvaluatedForAccessibility
      : 1;
  // Show the accessibility panel whenever the feature is on. Even when no
  // app claims any feature yet, the panel renders the canonical list at 0
  // bars so the user can see what Apple exposes.
  const showAccessibilityPanel = trackAccessibility;

  const summaryCards = [
    {
      label: tStats("tile_apps_label"),
      value: stats.totalApps,
      sub: tStats("tile_apps_sub"),
      color: "var(--text)",
    },
    {
      label: tStats("tile_categories_label"),
      value: stats.totalCategories,
      sub: tStats("tile_categories_sub", {
        count: stats.totalUniqueCategories,
      }),
      color: "var(--text)",
    },
    {
      label: tStats("tile_changes_label"),
      value: stats.appsWithChanges,
      sub: tStats("tile_changes_sub"),
      color: stats.appsWithChanges > 0 ? "var(--orange)" : "var(--text)",
    },
    {
      label: tStats("tile_resync_label"),
      value: stats.staleApps,
      sub: tStats("tile_resync_sub"),
      color: stats.staleApps > 0 ? "var(--orange)" : "var(--text)",
    },
    // Privacy-profile mismatch card: only shown when a profile is active, so
    // users without one don't see a permanently-zero "Off Profile" stat.
    // Wave I: also gated by `flag.stats.off_profile_card` so users can hide
    // the card without disabling the underlying profile feature.
    ...(f.offProfileCard && stats.profileActive
      ? [
          {
            label: tStats("tile_off_profile_label"),
            value: stats.appsNotMatchingProfile,
            sub:
              stats.appsNotMatchingProfile === 0
                ? "all apps match your profile"
                : "exceed your privacy preferences",
            color:
              stats.appsNotMatchingProfile > 0 ? "var(--red)" : "var(--text)",
          },
        ]
      : []),
    // Accessibility card: only when the toggle is on and we actually have
    // ≥1 evaluated app. "Accessible" here means Apple has published at
    // least one accessibility feature for the app — it's a floor, not a
    // ceiling, as Apple itself warns in the disclaimer on the detail page.
    ...(showAccessibilityCard
      ? [
          {
            label: tStats("tile_a11y_label"),
            value: `${accessibilityPct}%`,
            sub: `${stats.appsWithAccessibilityLabels} of ${stats.appsEvaluatedForAccessibility} evaluated`,
            color: "var(--text)",
          },
        ]
      : []),
  ];

  return (
    <div className="page-container">
      <div className="page-header">
        <div>
          <h1 className="page-title">{tStats("page_title")}</h1>
          <p className="page-subtitle">
            {stats.totalSyncs} total sync{stats.totalSyncs === 1 ? "" : "s"}{" "}
            recorded
          </p>
        </div>

        {/* Export dropdown — wraps so the nowrap buttons stack instead of
            widening the page at narrow viewports / large text scale. */}
        <div
          style={{
            position: "relative",
            display: "flex",
            flexWrap: "wrap",
            gap: 10,
          }}
        >
          <a
            className="btn btn-secondary"
            download
            href="/api/export?format=csv"
          >
            <Icon name="download" size={14} />
            {tStats("export_csv")}
          </a>
          <a
            className="btn btn-secondary"
            download
            href="/api/export?format=json"
          >
            <Icon name="download" size={14} />
            {tStats("export_json")}
          </a>
          {/* This page's figures follow the device scope; these
              downloads do not. Say so, rather than letting "3 Apps
              Tracked" sit above a file containing ten. */}
          <ScopeExportNote />
        </div>
      </div>

      {/* Summary cards */}
      <div className="stat-cards">
        {summaryCards.map((c) => (
          <div className="stat-card" key={c.label}>
            <div
              className={`stat-card-value${c.value === 0 ? " is-zero" : ""}`}
              style={{ color: c.value === 0 ? undefined : c.color }}
            >
              {c.value}
            </div>
            <div className="stat-card-label">{c.label}</div>
            <div className="stat-card-sub">{c.sub}</div>
          </div>
        ))}
      </div>

      <div className="stats-grid">
        {/* Category frequency chart */}
        {f.vizCategoryBars && (
          <section className="glass-card stats-panel">
            <h2 className="stats-panel-title">{tPanels("most_collected")}</h2>
            <p className="stats-panel-sub">{tSubs("most_collected")}</p>

            {stats.categoryFrequency.length === 0 ? (
              <div className="empty-state" style={{ padding: "32px 0" }}>
                <div>{tStats("empty_no_data")}</div>
              </div>
            ) : (
              <div className="bar-chart">
                {stats.categoryFrequency.map((c) => {
                  const pct = Math.round((c.appCount / maxCategoryCount) * 100);
                  const color =
                    // One accent for every bar: the chart ranks counts, and
                    // the category colours carry no meaning here.
                    "var(--blue)";
                  const meta = CATEGORY_META[c.identifier];

                  // The count sits after the track, not inside the fill:
                  // no text colour reads on every category fill in every
                  // theme, and a short bar can't hold its own label.
                  return (
                    <div className="bar-row" key={c.identifier}>
                      <div className="bar-label-wrap">
                        <div className="bar-label">{c.title}</div>
                        {meta?.description && (
                          <InfoTooltip side="right" text={meta.description} />
                        )}
                      </div>
                      <div className="bar-track">
                        <div
                          className="bar-fill"
                          style={{
                            width: `${Math.max(pct, c.appCount > 0 ? 2 : 0)}%`,
                            background: color,
                          }}
                        />
                      </div>
                      <span className="bar-count">
                        {tStats("n_apps", { count: c.appCount })}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {/* Recent changes */}
        <section className="glass-card stats-panel">
          <h2 className="stats-panel-title">{tPanels("recent_changes")}</h2>
          <p className="stats-panel-sub">{tSubs("recent_changes")}</p>

          {/* Filter toolbar — a single-select segmented toggle that
              mirrors the Risks and Accessibility filters on the
              dashboard grid so every "scope this list" control across
              the app feels identical. Only rendered once we have rows,
              since it's meaningless on an empty list. */}
          {f.recentChangesFilter && stats.recentChanges.length > 0 && (
            <div className="recent-changes-toolbar">
              <div
                aria-label={tFilter("aria")}
                className="segmented-toggle"
                role="group"
              >
                {(
                  [
                    "all",
                    "privacy",
                    ...(trackAccessibility ? (["accessibility"] as const) : []),
                    "app_updates",
                    "activity",
                  ] as const
                )
                  // Empty optional groups stay out of the way; All and
                  // Privacy always show, and the active one never vanishes.
                  .filter(
                    (id) =>
                      id === "all" ||
                      id === "privacy" ||
                      id === recentChangesFilter ||
                      recentFilterCounts[id] > 0
                  )
                  .map((id) => {
                    const active = recentChangesFilter === id;
                    return (
                      <button
                        aria-pressed={active}
                        className={`segmented-toggle-btn ${active ? "is-active" : ""}`}
                        key={id}
                        onClick={() => setRecentChangesFilter(id)}
                        title={tFilter(`${id}_title`)}
                        type="button"
                      >
                        <span>
                          {id === "accessibility"
                            ? tStats("filter_accessibility")
                            : tFilter(`${id}_label`)}
                        </span>
                      </button>
                    );
                  })}
              </div>
              <span className="recent-changes-count">
                {hiddenChangesCount > 0
                  ? tFilter("count_with_hidden", {
                      visible: visibleChanges.length,
                      total: stats.recentChanges.length,
                      hidden: hiddenChangesCount,
                    })
                  : tFilter("count", {
                      visible: visibleChanges.length,
                      total: stats.recentChanges.length,
                    })}
              </span>
            </div>
          )}

          {stats.recentChanges.length === 0 ? (
            <div className="empty-state" style={{ padding: "32px 0" }}>
              <div className="empty-state-icon" style={{ marginBottom: 8 }}>
                <Icon name="check-circle" size={32} />
              </div>
              <div>{tStats("empty_no_changes")}</div>
              <div style={{ fontSize: 13, marginTop: 4 }}>
                {tStats("empty_no_changes_sub")}
              </div>
            </div>
          ) : visibleChanges.length === 0 ? (
            <div className="empty-state" style={{ padding: "24px 0" }}>
              <div className="empty-state-icon" style={{ marginBottom: 6 }}>
                <Icon name="search" size={28} />
              </div>
              <div>
                {recentChangesFilter === "accessibility"
                  ? tStats("empty_no_a11y_changes")
                  : recentChangesFilter === "privacy"
                    ? tStats("empty_no_privacy_changes")
                    : tFilter(`empty_${recentChangesFilter}`)}
              </div>
              <div
                style={{
                  fontSize: 13,
                  marginTop: 4,
                  color: "var(--text-3)",
                }}
              >
                {tFilter("empty_switch_back")}
              </div>
            </div>
          ) : (
            /* Scrollable body. Keeps the Recent Changes panel's footprint
               bounded so a busy library can't push everything below it off
               the fold — users scroll *within* the panel instead. */
            <div className="recent-changes-scroll">
              {visibleChanges.map((n) => {
                const { href, headline } = resolveRecentChangeDestination(
                  n,
                  tNotifHeadlines
                );
                // Real-app rows fall through the resolver unchanged, so
                // they keep the existing icon/description copy. Synthetic
                // rows (AI timeout, resume, import completion, etc.) don't
                // have an iconUrl, so the first-letter placeholder becomes
                // the generic fallback — the headline itself is distinct.
                const firstType = n.change_summary[0]?.type as
                  | string
                  | undefined;
                const isSynthetic = href.startsWith("/dashboard/");
                const kind =
                  recentKinds.get(n.id) ??
                  describeNotificationKind(n.change_summary);
                const group = notificationKindGroup(kind);
                const first = n.change_summary[0];
                // An app update is not a change to count: say which
                // version instead of "1 change · …", as the bell does.
                const descLine =
                  kind === "version_update"
                    ? first?.previousVersion && first?.currentVersion
                      ? tNotifSublines("version_update", {
                          previous: bareVersion(first.previousVersion),
                          current: bareVersion(first.currentVersion),
                        })
                      : (first?.description ??
                        tNotifSublines("version_update_default"))
                    : // Same rule as the bell: label diffs are counted;
                      // a policy event, a profile mismatch, a rating
                      // change or a system notice is one sentence.
                      (kind === "privacy_labels" ||
                          kind === "accessibility" ||
                          kind === "system") &&
                        !isSynthetic
                      ? first
                        ? tNotifSublines("n_changes_with_first", {
                            count: n.change_summary.length,
                            first: first.description,
                          })
                        : tNotifSublines("n_changes", {
                            count: n.change_summary.length,
                          })
                      : (first?.description ??
                        tStats("n_changes", {
                          count: n.change_summary.length,
                        }));
                return (
                  <Link
                    className={`recent-change-row recent-change-group-${group}`}
                    href={href}
                    key={n.id}
                  >
                    {n.iconUrl ? (
                      <Image
                        alt={n.app_name}
                        className="recent-change-icon"
                        height={36}
                        src={n.iconUrl}
                        unoptimized
                        width={36}
                      />
                    ) : (
                      <div className="recent-change-icon-placeholder">
                        {firstType === "ai_timeout" ? (
                          <Icon name="clock" size={18} />
                        ) : firstType === "manual_apps_prompt" ? (
                          <Icon name="bookmark" size={18} />
                        ) : firstType === "import_completed" ? (
                          <Icon name="check" size={18} />
                        ) : firstType === "wayback_resumed" ||
                          firstType === "sync_resumed" ||
                          firstType === "policy_resumed" ? (
                          <Icon name="refresh" size={18} />
                        ) : firstType === "wayback_stale_cleared" ||
                          firstType === "sync_stale_cleared" ||
                          firstType === "policy_stale_cleared" ? (
                          <Icon name="alert-triangle" size={18} />
                        ) : (
                          (headline[0] ?? "·")
                        )}
                      </div>
                    )}
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div className="recent-change-app">
                        {headline}
                        <span className={`notif-kind notif-kind-${kind}`}>
                          <Icon name={NOTIFICATION_GROUP_ICONS[group]} />
                          {tNotifKinds(kind)}
                        </span>
                      </div>
                      <div className="recent-change-desc">{descLine}</div>
                    </div>
                    <div className="recent-change-date">
                      {timeAgo(tStats, n.created_at)}
                    </div>
                  </Link>
                );
              })}
            </div>
          )}
        </section>
      </div>

      {/* Accessibility coverage — how many tracked apps claim each feature.
          Sits here, directly under the privacy categories chart, so the
          two "what do apps declare?" breakdowns live side-by-side in the
          reading order. Gated on the Settings toggle so users who've
          opted out of the feature don't see a chart of zero bars. */}
      {f.vizAccessibilityBars && showAccessibilityPanel && (
        <section
          className="glass-card stats-panel"
          id="accessibility-coverage"
          style={{ marginTop: 24 }}
        >
          <h2 className="stats-panel-title">
            {tPanels("accessibility_features")}
          </h2>
          <p className="stats-panel-sub">
            How many of your tracked apps claim each accessibility feature, out
            of {stats.appsEvaluatedForAccessibility} evaluated app
            {stats.appsEvaluatedForAccessibility === 1 ? "" : "s"}. Apple lets
            developers self-declare — test before you rely on it.
          </p>

          {stats.appsEvaluatedForAccessibility === 0 ? (
            <div className="empty-state" style={{ padding: "32px 0" }}>
              <div style={{ marginBottom: 8, color: "var(--text-3)" }}>
                <AccessibilityFigureGlyph size={28} />
              </div>
              <div>{tStats("empty_no_apps_evaluated")}</div>
              <div
                style={{ fontSize: 13, marginTop: 4, color: "var(--text-3)" }}
              >
                Re-sync your apps to pull Apple&apos;s accessibility labels.
              </div>
            </div>
          ) : (
            <div className="bar-chart a11y-bar-chart">
              {stats.accessibilityFeatureFrequency.map((f) => {
                const pct = Math.round(
                  (f.appCount / accessibilityDenominator) * 100
                );
                return (
                  <div className="bar-row" key={f.identifier}>
                    <div className="bar-label-wrap">
                      <div className="bar-label">{f.title}</div>
                    </div>
                    <div className="bar-track">
                      <div
                        className="bar-fill"
                        style={{
                          width: `${Math.max(pct, f.appCount > 0 ? 2 : 0)}%`,
                          background: "var(--blue)",
                        }}
                      />
                    </div>
                    <span className="bar-count">
                      {f.appCount} app{f.appCount === 1 ? "" : "s"}
                      {f.appCount > 0 ? ` · ${pct}%` : ""}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* Privacy Heatmap — apps × categories, coloured by severity */}
      {f.vizHeatmap && (
        <section className="glass-card stats-panel" style={{ marginTop: 24 }}>
          <h2 className="stats-panel-title">{tPanels("privacy_heatmap")}</h2>
          <p className="stats-panel-sub">{tSubs("privacy_heatmap")}</p>
          <PrivacyHeatmap
            initialData={sharedMatrix}
            initialProfile={sharedProfile ?? null}
          />
        </section>
      )}

      {/* Stacked area timeline — privacy changes over a configurable window */}
      {f.vizTimeline && (
        <section className="glass-card stats-panel" style={{ marginTop: 24 }}>
          <h2 className="stats-panel-title">{tPanels("change_timeline")}</h2>
          <p className="stats-panel-sub">{tSubs("change_timeline")}</p>
          <PrivacyTimeline />
        </section>
      )}

      {/* Compare Apps — sits below Timeline so the flow is:
          big-picture overview → historical changes → side-by-side drill-down. */}
      {f.vizCompare && (
        <section className="glass-card stats-panel" style={{ marginTop: 24 }}>
          <h2 className="stats-panel-title">{tPanels("compare_apps")}</h2>
          <p className="stats-panel-sub">{tSubs("compare_apps")}</p>
          <CompareAppsView
            initialLibrary={
              needsMatrix ? (sharedMatrix?.apps ?? []) : undefined
            }
            initialProfile={sharedProfile ?? null}
          />
        </section>
      )}

      {/* Small multiples — compact per-app severity strips with category header */}
      {f.vizSmallMultiples && (
        <section className="glass-card stats-panel" style={{ marginTop: 24 }}>
          <h2 className="stats-panel-title" id="stats-per-app-severity-title">
            {tPanels("per_app_severity")}
          </h2>
          <p className="stats-panel-sub">{tSubs("per_app_severity")}</p>
          <SmallMultiples
            initialData={sharedMatrix}
            initialProfile={sharedProfile ?? null}
            labelledBy="stats-per-app-severity-title"
          />
        </section>
      )}

      {/* Sankey — app → severity → category */}
      {f.vizSankey && (
        <section className="glass-card stats-panel" style={{ marginTop: 24 }}>
          <h2 className="stats-panel-title">{tPanels("severity_flow")}</h2>
          <p className="stats-panel-sub">{tSubs("severity_flow")}</p>
          <PrivacySankey initialData={sharedMatrix} />
        </section>
      )}

      {/* Policy radar — compare policy-summary lenses across a few tracked apps. */}
      {f.vizRadar && radarHasAnyPolicy !== false && (
        <section className="glass-card stats-panel" style={{ marginTop: 24 }}>
          <h2 className="stats-panel-title">{tPanels("policy_fingerprint")}</h2>
          <p className="stats-panel-sub">{tSubs("policy_fingerprint")}</p>
          <PrivacyRadar
            initialApps={needsMatrix ? (sharedMatrix?.apps ?? []) : undefined}
            onStatusChange={handleRadarStatus}
          />
        </section>
      )}

      {/* Stale apps */}
      {stats.staleAppsList.length > 0 && (
        <section className="glass-card stats-panel" style={{ marginTop: 24 }}>
          <h2 className="stats-panel-title">{tPanels("needs_resync")}</h2>
          <p className="stats-panel-sub">{tSubs("needs_resync")}</p>

          <div style={{ display: "flex", flexDirection: "column" }}>
            {stats.staleAppsList.map((app) => (
              <div className="stale-row" key={app.id}>
                {app.iconUrl ? (
                  <Image
                    alt={app.name}
                    className="stale-icon"
                    height={40}
                    src={app.iconUrl}
                    unoptimized
                    width={40}
                  />
                ) : (
                  <div className="stale-icon-placeholder">{app.name[0]}</div>
                )}
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 14, fontWeight: 600 }}>
                    {app.name}
                  </div>
                  {app.developer && (
                    <div style={{ fontSize: 12, color: "var(--text-2)" }}>
                      {app.developer}
                    </div>
                  )}
                  <div
                    style={{ fontSize: 12, color: "var(--red)", marginTop: 2 }}
                  >
                    Last synced {timeAgo(tStats, app.lastSynced)}
                  </div>
                </div>
                <button
                  className="btn btn-secondary btn-sm"
                  disabled={reSyncing === app.id}
                  onClick={() => reSyncApp(app.url, app.name, app.id)}
                  type="button"
                >
                  {reSyncing === app.id ? (
                    <span className="spinner-sm" />
                  ) : (
                    <Icon name="refresh" size={13} />
                  )}{" "}
                  Sync
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      <Toast>{toast}</Toast>
    </div>
  );
}
