"use client";

import { useTranslations } from "next-intl";
/**
 * Apps × categories heatmap, cell colour = severity.
 *   unlinked → cream, linked → orange, track → red, empty → transparent.
 *
 * Shares the `MatrixData` payload with PrivacySankey and SmallMultiples —
 * they all hit /api/stats/matrix and stay consistent that way.
 *
 * Once a library accumulates more than ~20 apps the x-axis becomes a blur of
 * rotated labels, so this component adds three navigability features on top
 * of the raw chart:
 *   1. A "hide apps with no data" toggle (on by default). Apps Apple hasn't
 *      mapped privacy labels for just render as blank columns — they're the
 *      biggest source of visual noise.
 *   2. An "only off-profile apps" toggle (gated on the user having an active
 *      privacy profile). Reuses the same `computeProfileMismatch` helper the
 *      dashboard badge relies on, so what gets filtered here matches what the
 *      rest of the app considers a mismatch.
 *   3. Page-by-page pagination (20 apps per page) with prev/next + page label.
 *      Pagination, rather than a scrollbar, keeps labels readable and makes
 *      "how many apps are there" obvious at a glance.
 */
import { useEffect, useMemo, useState } from "react";
import { withAlpha } from "../../../lib/chart-colors";
import { groupAppsBySeverity } from "../../../lib/chart-text-alternatives";
import {
  type AppProfileFootprint,
  computeProfileMismatch,
  type PrivacyProfile,
  type ProfileTier,
  TIER_RANK,
  TYPE_IDENTIFIER_TO_TIER,
} from "../../../lib/privacy-profile";
import type { MatrixData, SeverityId } from "../../../lib/stats-views-shared";
import { useChartColors } from "../../../lib/use-chart-colors";
import { useShapesMode } from "../../../lib/use-shapes-mode";
import EChart from "./EChart";

// Tooltip-only severity colours, pinned to the dark palette. The shared
// ECharts tooltip glass (EChart.tsx) keeps its dark background in every
// theme, so the dot + label inside it must stay the bright dark-theme
// values — the theme-resolved palette used for the cell fills would paint
// dark-on-dark there in light mode.
const TOOLTIP_SEV_COLOR: Record<string, string> = {
  DATA_NOT_LINKED_TO_YOU: "#d8c7a3",
  DATA_LINKED_TO_YOU: "#ff9f0a",
  DATA_USED_TO_TRACK_YOU: "#ff453a",
};
const SEV_VALUE: Record<string, number> = {
  DATA_USED_TO_TRACK_YOU: 3,
  DATA_LINKED_TO_YOU: 2,
  DATA_NOT_LINKED_TO_YOU: 1,
};

// Decal patterns applied per tier when `html[data-a11y-shapes="on"]` is
// set, so colour-blind users can tell the three severities apart in the
// heatmap the same way the AppGrid change-dots and ChangelogTimeline
// markers re-shape under the same flag. Patterns are layered ON TOP of
// the existing colour (decals never replace `itemStyle.color`), so
// sighted users still get the familiar red / orange / cream gradient
// reinforced by texture. Distinct per tier and disjoint from each
// other: dense diagonal stripes for the most severe (track), dots for
// the middle (linked), wider cross-hatch for the least severe (unlinked).
const SEV_DECAL: Record<string, Record<string, unknown>> = {
  DATA_USED_TO_TRACK_YOU: {
    symbol: "rect",
    rotation: -Math.PI / 4,
    dashArrayX: [[3, 0]],
    dashArrayY: [3, 4],
    color: "rgba(0, 0, 0, 0.40)",
  },
  DATA_LINKED_TO_YOU: {
    symbol: "circle",
    symbolSize: 0.5,
    dashArrayX: [4, 4],
    dashArrayY: [4, 4],
    color: "rgba(0, 0, 0, 0.35)",
  },
  DATA_NOT_LINKED_TO_YOU: {
    symbol: "rect",
    rotation: Math.PI / 4,
    dashArrayX: [[3, 3]],
    dashArrayY: [3, 3],
    color: "rgba(0, 0, 0, 0.30)",
  },
};

// CSS gradient mirror of `SEV_DECAL` for the legend swatches at the
// bottom of the chart. The swatch is only 10×10 so we use a higher-
// contrast version of the pattern so 2–3 repeats still read as a
// texture. Off in default mode; switched on by the same shape-mode
// observer that powers the cell decals.
// CSS gradient mirrors of the per-tier ECharts decals. Densities here
// match the cell decals exactly (see `SEV_DECAL` above) so the chart's
// legend swatch, the SmallMultiples cells/swatches/pref-bars, and the
// canvas-rendered heatmap cells all read as the same texture at a glance
// when shape mode is on. The SmallMultiples CSS rules in `globals.css`
// duplicate these values intentionally — CSS can't import from TS, so
// keeping the densities in sync is a manual contract documented in the
// CLAUDE.md "colour is never the sole semantic signal" section.
const SEV_PATTERN: Record<string, string> = {
  DATA_USED_TO_TRACK_YOU:
    "repeating-linear-gradient(-45deg, rgba(0,0,0,0.40) 0 3px, transparent 3px 7px)",
  DATA_LINKED_TO_YOU:
    "radial-gradient(circle at center, rgba(0,0,0,0.35) 1.5px, transparent 2px) 0 0 / 8px 8px",
  DATA_NOT_LINKED_TO_YOU:
    "repeating-linear-gradient(45deg, rgba(0,0,0,0.30) 0 3px, transparent 3px 6px), repeating-linear-gradient(-45deg, rgba(0,0,0,0.30) 0 3px, transparent 3px 6px)",
};

// Fixed page size. Chosen so the x-axis labels at 40° rotation stay readable
// on a ~900px-wide panel without overlap, and so the user can sweep through a
// ~100-app library in a handful of clicks.
const PAGE_SIZE = 20;

// Data shape for a single cell. Using an object with explicit `itemStyle`
// instead of a tuple so we can colour each cell directly and sidestep
// ECharts' visualMap dimension auto-detection, which silently picks the
// last array dimension (our severity string) on Safari/Firefox and ends
// up mapping nothing. Explicit colours render identically in every browser.
//
// The value tuple's 5th element is a string-encoded mismatch flag ('mm' or
// '') so the tooltip formatter can tell apart "just a cell" from "this
// cell exceeds the user's profile" without having to re-derive the check.
// itemStyle is optional on the borders because we only override when the
// cell is a mismatch; non-mismatches inherit the series defaults.
interface HeatmapCell {
  itemStyle: {
    color: string;
    borderColor?: string;
    borderWidth?: number;
    // ECharts' decal pattern config — applied per-cell when shape mode
    // is on so colour-blind users see a texture overlay on top of the
    // severity colour. Loosely typed because ECharts' decal shape
    // accepts many keys (symbol, rotation, dashArrayX, dashArrayY, …).
    decal?: Record<string, unknown>;
  };
  value: [number, number, number, string, string];
}

/**
 * Collapse a single app's row of cells into the {@link AppProfileFootprint}
 * shape `computeProfileMismatch` expects. The matrix already uses the
 * canonical CATEGORY_META keys ("LOCATION" etc) and the DATA_* severity
 * identifiers, so no translation beyond TYPE_IDENTIFIER_TO_TIER is needed.
 */
function buildFootprintFromCells(
  appId: string,
  cells: MatrixData["cells"]
): AppProfileFootprint {
  const worst: Partial<Record<string, Exclude<ProfileTier, "not_collected">>> =
    {};
  const row = cells[appId] ?? {};
  for (const [categoryKey, severityId] of Object.entries(row)) {
    const tier = TYPE_IDENTIFIER_TO_TIER[severityId as SeverityId];
    if (!tier || tier === "not_collected") {
      continue;
    }
    const existing = worst[categoryKey];
    if (!existing || TIER_RANK[tier] > TIER_RANK[existing]) {
      worst[categoryKey] = tier as Exclude<ProfileTier, "not_collected">;
    }
  }
  return { worstByCategory: worst };
}

export default function PrivacyHeatmap({
  initialData,
  initialProfile,
}: {
  initialData?: MatrixData | null;
  initialProfile?: PrivacyProfile | null;
} = {}) {
  const tCharts = useTranslations("stats.charts");
  const tA11y = useTranslations("chart_a11y");
  // Legend words are the shared class vocabulary (`label_class.*`).
  const tLabelClass = useTranslations("label_class");
  const [fetchedData, setFetchedData] = useState<MatrixData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fetchedProfile, setFetchedProfile] = useState<PrivacyProfile | null>(
    null
  );
  const data = initialData === undefined ? fetchedData : initialData;
  const profile =
    initialProfile === undefined ? fetchedProfile : initialProfile;
  const shapesMode = useShapesMode();
  // Theme-resolved CSS tokens — canvas fills can't use var(), so the cell
  // colours below re-resolve whenever the light/dark/HC theme changes.
  const colors = useChartColors();

  // Filter state — persisted only within the component; resetting the page
  // when they change is handled by the effect below.
  const [hideEmpty, setHideEmpty] = useState(true);
  const [onlyOffProfile, setOnlyOffProfile] = useState(false);
  const [page, setPage] = useState(0);
  // "Show Privacy Profile on rows" — when on, cells whose severity exceeds
  // the user's profile tolerance for that category get a white inset ring
  // (drawn via ECharts itemStyle.borderColor). Mirrors the identical
  // toggle on the SmallMultiples view so the two compare-pages behave the
  // same. Default on so users with a profile immediately see the overlay.
  const [showPref, setShowPref] = useState(true);

  useEffect(() => {
    if (initialData !== undefined) {
      return;
    }
    let live = true;
    fetch("/api/stats/matrix")
      .then((r) =>
        r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))
      )
      .then((d) => {
        if (live) {
          setFetchedData(d);
        }
      })
      .catch((e) => {
        if (live) {
          setError(e.message);
        }
      });
    return () => {
      live = false;
    };
  }, [initialData !== undefined]);

  useEffect(() => {
    if (initialProfile !== undefined) {
      return;
    }
    // Profile is optional — a 404 or error just means "no profile set", which
    // we already handle gracefully by disabling the off-profile toggle.
    let live = true;
    fetch("/api/privacy-profile")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (live) {
          setFetchedProfile(d?.profile ?? null);
        }
      })
      .catch(() => {
        /* swallow — filter just stays disabled */
      });
    return () => {
      live = false;
    };
  }, [initialProfile !== undefined]);

  const profileActive =
    !!profile && Object.values(profile).some((v) => typeof v === "string");

  const filteredApps = useMemo(() => {
    if (!data) {
      return [];
    }
    return data.apps.filter((app) => {
      if (hideEmpty && app.categoryCount === 0) {
        return false;
      }
      if (onlyOffProfile && profileActive) {
        const footprint = buildFootprintFromCells(app.id, data.cells);
        const mismatch = computeProfileMismatch(profile, footprint);
        if (mismatch.count === 0) {
          return false;
        }
      }
      return true;
    });
  }, [data, hideEmpty, onlyOffProfile, profile, profileActive]);

  // Reset to page 0 whenever filters change so the user never ends up staring
  // at a blank page because the filter shrank the dataset below their offset.
  useEffect(() => {
    setPage(0);
  }, [hideEmpty, onlyOffProfile]);

  const totalPages = Math.max(1, Math.ceil(filteredApps.length / PAGE_SIZE));
  const effectivePage = Math.min(page, totalPages - 1);
  const pageStart = effectivePage * PAGE_SIZE;
  const pageApps = filteredApps.slice(pageStart, pageStart + PAGE_SIZE);

  const option = useMemo(() => {
    if (!data) {
      return {};
    }
    const appNames = pageApps.map((a) => a.name);
    const catLabels = data.categories.map((c) => c.label);

    // Cell fills resolved from the CSS tokens (lib/use-chart-colors.ts) so
    // the light and high-contrast palettes flow through; identical to the
    // old hardcoded values in default dark mode.
    const sevColor: Record<string, string> = {
      DATA_NOT_LINKED_TO_YOU: colors.cream,
      DATA_LINKED_TO_YOU: colors.orange,
      DATA_USED_TO_TRACK_YOU: colors.red,
    };

    // Build sparse heatmap data, colouring each cell directly. When the
    // profile overlay is on, mark cells that exceed the user's preference
    // with a white inset border — same visual language as the "exceeds
    // profile" ring on the SmallMultiples view.
    const overlay = showPref && profileActive;
    const cells: HeatmapCell[] = [];
    pageApps.forEach((app, x) => {
      data.categories.forEach((cat, y) => {
        const sev = data.cells[app.id]?.[cat.identifier];
        if (!sev) {
          return;
        }
        const pref = profile?.[cat.identifier];
        const observedTier =
          TYPE_IDENTIFIER_TO_TIER[sev as keyof typeof TYPE_IDENTIFIER_TO_TIER];
        const mismatch = !!(
          overlay &&
          pref &&
          observedTier &&
          TIER_RANK[observedTier] > TIER_RANK[pref]
        );
        const baseItemStyle: HeatmapCell["itemStyle"] = mismatch
          ? {
              color: sevColor[sev] ?? "#555",
              borderColor: "#ffffff",
              borderWidth: 2,
            }
          : { color: sevColor[sev] ?? "#555" };
        // In shape mode, layer a per-tier decal on top of the cell so
        // colour-blind users can distinguish the three severities by
        // texture as well as colour. `decal` is an additive property
        // — `color` still wins for the base fill.
        const decal = shapesMode ? SEV_DECAL[sev] : undefined;
        cells.push({
          value: [x, y, SEV_VALUE[sev] ?? 0, sev, mismatch ? "mm" : ""],
          itemStyle: decal ? { ...baseItemStyle, decal } : baseItemStyle,
        });
      });
    });

    return {
      // ECharts treats per-cell `itemStyle.decal` as part of its `aria`
      // accessibility feature — the option is silently ignored unless
      // `aria.decal.show` is true. Without this, the per-tier decals set
      // on each cell above never render. Gate the decals on `shapesMode`
      // so default mode stays untouched. `aria` itself is always enabled
      // (EChart pins its label to our text alternative).
      aria: { decal: { show: shapesMode } },
      tooltip: {
        formatter: (p: any) => {
          const [x, y, , sev, mm] = p.value;
          const appName = appNames[x];
          const catName = catLabels[y];
          const sevLabel =
            data.severities.find((s) => s.identifier === sev)?.label ?? sev;
          const mismatchLine =
            mm === "mm"
              ? `<br/><span style="color:#ff8a80">⚠ Exceeds your Privacy Profile</span>`
              : "";
          return `<b>${escapeHtml(appName)}</b><br/>${escapeHtml(catName)}<br/><span style="color:${TOOLTIP_SEV_COLOR[sev]}">● ${escapeHtml(sevLabel)}</span>${mismatchLine}`;
        },
      },
      // outerBoundsMode: 'none' restores echarts v5's behaviour of letting
      // the developer's left/right/top/bottom values be the source of
      // truth for the grid frame. echarts v6 changed the default to
      // 'auto', which silently re-shrinks the grid to keep rotated x-axis
      // labels (40°, see axisLabel.rotate below) inside the canvas — that
      // shifts the heatmap a few pixels and squashes the legend's bottom
      // gutter. Pinning to 'none' keeps the visual layout identical to
      // what we had on echarts 5.6 with no other changes.
      grid: {
        left: 140,
        right: 20,
        top: 10,
        bottom: 80,
        outerBoundsMode: "none",
      },
      // Axis chrome reads the text/border tokens — the old hardcoded
      // #a0a0b0 / rgba-white values were the dark --text-2 / ~--border,
      // so dark mode is unchanged while light mode gets readable greys.
      xAxis: {
        type: "category",
        data: appNames,
        axisLabel: { color: colors.text2, rotate: 40, fontSize: 11 },
        axisLine: { lineStyle: { color: colors.border } },
        axisTick: { show: false },
        splitArea: { show: false },
      },
      yAxis: {
        type: "category",
        data: catLabels,
        axisLabel: { color: colors.text2, fontSize: 11 },
        axisLine: { lineStyle: { color: colors.border } },
        axisTick: { show: false },
        splitArea: { show: false },
      },
      // ECharts v6 requires every heatmap series to declare a visualMap, but
      // we colour cells via per-item itemStyle.color (which still wins over
      // the visualMap palette). The visualMap below is hidden and pinned to
      // dimension 2 (the SEV_VALUE) so v6's auto-detect doesn't latch onto
      // the severity string and silently fall back to the theme default on
      // Safari/Firefox.
      visualMap: {
        show: false,
        type: "piecewise",
        dimension: 2,
        seriesIndex: 0,
        pieces: [
          {
            value: SEV_VALUE.DATA_NOT_LINKED_TO_YOU,
            color: sevColor.DATA_NOT_LINKED_TO_YOU,
          },
          {
            value: SEV_VALUE.DATA_LINKED_TO_YOU,
            color: sevColor.DATA_LINKED_TO_YOU,
          },
          {
            value: SEV_VALUE.DATA_USED_TO_TRACK_YOU,
            color: sevColor.DATA_USED_TO_TRACK_YOU,
          },
        ],
      },
      series: [
        {
          type: "heatmap",
          data: cells,
          itemStyle: {
            borderRadius: 3,
            // Cell separator follows the page-background token so the
            // gaps read as "background showing through" in every theme
            // (was hardcoded to the dark --bg value).
            borderColor: colors.bg,
            borderWidth: 1,
          },
          emphasis: {
            // Hover glow derived from the text token — white-ish in dark
            // mode (as before), dark in light mode where a white glow
            // would vanish into the page.
            itemStyle: {
              shadowBlur: 8,
              shadowColor: withAlpha(colors.text, 0.3),
            },
          },
        },
      ],
    };
  }, [data, pageApps, showPref, profileActive, profile, shapesMode, colors]);

  if (error) {
    return (
      <div className="empty-state" style={{ padding: 24 }}>
        Couldn&apos;t load matrix: {error}
      </div>
    );
  }
  if (!data) {
    return (
      <div className="empty-state" style={{ padding: 24 }}>
        <span className="spinner-sm" /> {tCharts("loading")}
      </div>
    );
  }
  if (data.apps.length === 0) {
    return (
      <div className="empty-state" style={{ padding: 24 }}>
        {tCharts("no_apps_tracked")}
      </div>
    );
  }

  // Height grows with category count so cells stay square-ish. Only category
  // count matters — per-page app count is clamped to PAGE_SIZE — so the chart
  // height is stable across pages.
  const height = Math.max(320, 28 + data.categories.length * 26);

  const hiddenCount = data.apps.length - filteredApps.length;

  // Text alternative for the canvas: the page of apps it plots, and for
  // each app its categories grouped by severity (the cell colours).
  const ariaLabel = [
    tA11y("heatmap_label", { count: pageApps.length }),
    totalPages > 1
      ? tA11y("heatmap_page", {
          start: pageStart + 1,
          end: pageStart + pageApps.length,
          total: filteredApps.length,
        })
      : null,
  ]
    .filter(Boolean)
    .join(" ");
  const ariaDescription = groupAppsBySeverity(
    pageApps,
    data.categories,
    data.cells,
    data.severities
  )
    .map((app) =>
      app.groups.length === 0
        ? tA11y("matrix_app_empty", { app: app.name })
        : tA11y("matrix_app", {
            app: app.name,
            groups: app.groups
              .map((g) =>
                tA11y("matrix_group", {
                  severity: g.severity,
                  categories: g.categories.join(tA11y("list_separator")),
                })
              )
              .join(tA11y("group_separator")),
          })
    )
    .join(" ");

  return (
    <div>
      <div className="heatmap-toolbar">
        <div className="heatmap-toolbar-filters">
          <label className="heatmap-filter-toggle">
            <input
              checked={hideEmpty}
              onChange={(e) => setHideEmpty(e.target.checked)}
              type="checkbox"
            />
            <span>{tCharts("filter_hide_no_data")}</span>
          </label>
          <label
            className={`heatmap-filter-toggle ${profileActive ? "" : "is-disabled"}`}
            title={
              profileActive ? undefined : tCharts("filter_off_profile_disabled")
            }
          >
            <input
              checked={onlyOffProfile && profileActive}
              disabled={!profileActive}
              onChange={(e) => setOnlyOffProfile(e.target.checked)}
              type="checkbox"
            />
            <span>{tCharts("filter_off_profile_only")}</span>
          </label>
          {/* "Show Privacy Profile on rows" — when on, cells that exceed
              the user's profile tolerance get a white inset ring. Same
              label + behaviour as the SmallMultiples view for consistency. */}
          <label
            className={`heatmap-filter-toggle ${profileActive ? "" : "is-disabled"}`}
            title={
              profileActive
                ? tCharts("filter_show_profile_title")
                : tCharts("filter_show_profile_disabled")
            }
          >
            <input
              checked={showPref && profileActive}
              disabled={!profileActive}
              onChange={(e) => setShowPref(e.target.checked)}
              type="checkbox"
            />
            <span>{tCharts("filter_show_profile_rows")}</span>
          </label>
        </div>
        <div className="heatmap-toolbar-status">
          Showing <strong>{filteredApps.length}</strong> of {data.apps.length}{" "}
          apps
          {hiddenCount > 0 && (
            <span className="heatmap-toolbar-muted">
              {" "}
              · {hiddenCount} hidden by filters
            </span>
          )}
        </div>
      </div>

      {filteredApps.length === 0 ? (
        <div className="empty-state" style={{ padding: 24 }}>
          <div style={{ fontSize: 28, marginBottom: 8 }}>🔍</div>
          <div>{tCharts("no_apps_match")}</div>
          <div style={{ fontSize: 13, marginTop: 4, color: "var(--text-3)" }}>
            Toggle a filter off above to bring apps back.
          </div>
        </div>
      ) : (
        <>
          <EChart
            ariaDescription={ariaDescription}
            ariaLabel={ariaLabel}
            height={height}
            option={option}
          />

          {totalPages > 1 && (
            <div className="heatmap-pager">
              <button
                aria-label={tCharts("prev_page_aria")}
                className="btn btn-secondary btn-sm"
                disabled={effectivePage === 0}
                onClick={() => setPage((p) => Math.max(0, p - 1))}
                type="button"
              >
                ‹ Prev
              </button>
              <div className="heatmap-pager-label">
                Apps <strong>{pageStart + 1}</strong>–
                <strong>{pageStart + pageApps.length}</strong>
                <span className="heatmap-toolbar-muted">
                  {" "}
                  · page {effectivePage + 1} of {totalPages}
                </span>
              </div>
              <button
                aria-label={tCharts("next_page_aria")}
                className="btn btn-secondary btn-sm"
                disabled={effectivePage >= totalPages - 1}
                onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
                type="button"
              >
                Next ›
              </button>
            </div>
          )}
        </>
      )}

      <div
        className="legend"
        style={{
          display: "flex",
          gap: 16,
          marginTop: 10,
          fontSize: 12,
          color: "var(--text-3)",
          flexWrap: "wrap",
        }}
      >
        {/* Swatches are CSS-painted DOM (unlike the canvas cells), so a
            var() with the dark hex as fallback tracks the theme tokens
            directly. */}
        <span>
          <span
            style={swatch(
              "var(--cream, #d8c7a3)",
              shapesMode ? SEV_PATTERN.DATA_NOT_LINKED_TO_YOU : undefined
            )}
          />
          {tLabelClass("not_linked")}
        </span>
        <span>
          <span
            style={swatch(
              "var(--orange, #ff9f0a)",
              shapesMode ? SEV_PATTERN.DATA_LINKED_TO_YOU : undefined
            )}
          />
          {tLabelClass("linked")}
        </span>
        <span>
          <span
            style={swatch(
              "var(--red, #ff453a)",
              shapesMode ? SEV_PATTERN.DATA_USED_TO_TRACK_YOU : undefined
            )}
          />
          {tLabelClass("tracking")}
        </span>
        {/* Mismatch swatch mirrors the inset white border drawn on the
            actual cells so users can tie the legend back to what they see. */}
        {showPref && profileActive && (
          <span>
            <span style={swatchMismatch("var(--red, #ff453a)")} />
            {tCharts("swatch_exceeds_profile")}
          </span>
        )}
      </div>
    </div>
  );
}

const swatch = (c: string, pattern?: string): React.CSSProperties => ({
  display: "inline-block",
  width: 10,
  height: 10,
  borderRadius: 2,
  // `pattern` is a CSS gradient string from `SEV_PATTERN` — layered
  // above the flat colour so the swatch reads as "colour + texture"
  // in shape mode, mirroring the cell decals exactly. When `pattern`
  // is undefined the swatch falls back to colour-only behaviour.
  background: pattern ? `${pattern}, ${c}` : c,
  marginRight: 6,
  verticalAlign: "middle",
});

// Same geometry as `swatch` but with a white inset ring to mirror the cell
// decoration applied when a cell exceeds the user's Privacy Profile.
const swatchMismatch = (c: string): React.CSSProperties => ({
  display: "inline-block",
  width: 10,
  height: 10,
  borderRadius: 2,
  background: c,
  boxShadow: "inset 0 0 0 2px #fff",
  marginRight: 6,
  verticalAlign: "middle",
});

// App and category names come from scraped App Store listings, so escape them
// before interpolating into the ECharts tooltip HTML (renderMode 'html'). The
// production CSP blocks inline script, but unescaped markup still allows layout
// spoofing / clickable overlays, and dev-mode CSP drops to 'unsafe-inline'.
// Mirrors the identical guard in PrivacySankey.tsx.
function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
