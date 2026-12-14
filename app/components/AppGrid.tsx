"use client";

import Image from "next/image";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { type AgeBandKey, compareRatingToBand } from "../../lib/age-rating";
import { bareVersion } from "../../lib/app-version";
import {
  appMatchesScope,
  describeScope,
  parseScopeParam,
  SCOPE_ALL,
  trackedAppCount,
} from "../../lib/device-scope";
import {
  localiseBadgeDescription,
  localiseBadgeLabel,
} from "../../lib/i18n-meta";
import type {
  ManualApp,
  ManualAppSource,
  ManualAppSourceMeta,
} from "../../lib/manual-apps";
import type { AppProfileBadge } from "../../lib/privacy-profile";
import type { QueueAppInput } from "../../lib/review-queue";
import {
  requestBulkScrape,
  requestSingleScrape,
} from "../../lib/scrape-client";
import { TOAST_HOLD_MS } from "../../lib/toast-timing";
import { useModalFocus } from "../../lib/use-modal-focus";
import {
  invalidateNavAppCount,
  primeNavAppCount,
} from "../../lib/use-nav-app-count";
import { useRovingRadioGroup } from "../../lib/use-roving-radiogroup";
import type { VerdictValue } from "../../lib/verdict-types";
import BulkSelectBar from "./BulkSelectBar";
import {
  useDeviceScope,
  useScopeLabel,
  withScopeParam,
} from "./DeviceScopeProvider";
import { Icon } from "./icons/Icon";
import LabelClassChip from "./LabelClassChip";
import ReviewQueue from "./ReviewQueue";
import { useTaskCenter } from "./TaskCenter";
import Toast from "./Toast";
import VerdictPill from "./VerdictPill";

interface App {
  /** Count of declared accessibility features. Server-side derived. */
  accessibilityCount?: number;
  /** App Store age rating ("4+", "13+"); null/absent = never captured. */
  ageRating?: string | null;
  categoryCount: number;
  changeCount: number;
  developer?: string;
  /**
   * `1`  — Apple's accessibility shelf lists ≥1 feature for this app.
   * `0`  — shelf present but empty (developer filed nothing).
   * `null` — shelf absent / app never scraped since the accessibility
   *        scraper shipped. Grid filter treats `null` as unknown and
   *        excludes such apps from both "has" and "missing" buckets.
   */
  hasAccessibilityLabels?: number | null;
  /**
   * `0`  — developer explicitly hasn't filled in privacy labels (Apple shows
   *        "No details provided" copy on the listing).
   * `1`  — labels are present.
   * `null` — indeterminate / pre-migration row (treated as `1`).
   */
  hasPrivacyDetails?: number | null;
  iconUrl?: string;
  id: string;
  lastSynced: number;
  linkedCount?: number;
  name: string;
  syncCount: number;
  trackCount?: number;
  unlinkedCount?: number;
  url: string;
}

type SortKey = "name" | "synced" | "permissions" | "risk";

/**
 * Chunk size for the background page hydration off
 * `/api/apps?limit=…&offset=…&meta=grid`. The server page renders only the
 * first ~250 apps; the rest stream in here so no single response (RSC or
 * JSON) grows with fleet size.
 */
const FETCH_PAGE_SIZE = 500;

/**
 * How many cards are in the DOM at once before the user asks for more
 * (scroll sentinel or "Show more" button). Filtering/sorting/counts always
 * run over the full array — this only bounds rendering cost.
 */
const RENDER_CHUNK = 120;

/** Pending-change dot breakdown, as shipped by the server per app id. */
interface PendingChangeBreakdown {
  accessibility: boolean;
  policy: boolean;
  privacy: boolean;
}

/** Envelope returned by `/api/apps?limit=…[&meta=grid]`. */
interface AppsPageEnvelope {
  apps: App[];
  limit: number;
  meta?: {
    appDeviceMap: Record<string, string[]>;
    pendingChangeCategoriesByApp: Record<string, PendingChangeBreakdown>;
    profileBadges: Record<string, AppProfileBadge>;
    userVerdicts: Record<string, VerdictValue>;
  };
  offset: number;
  total: number;
}

/** Side-band maps accumulated from hydrated pages, merged over the
 *  server-rendered first-page props. */
interface FetchedGridMeta {
  badges: Record<string, AppProfileBadge>;
  deviceLinks: Record<string, string[]>;
  pending: Record<string, PendingChangeBreakdown>;
  verdicts: Record<string, VerdictValue>;
}

const EMPTY_FETCHED_META: FetchedGridMeta = {
  badges: {},
  deviceLinks: {},
  pending: {},
  verdicts: {},
};

// 'unknown' is a pseudo-level for apps where the developer hasn't filled in
// any privacy labels yet. It's not a real severity — we just can't tell — so
// it renders yellow ("attention") rather than in the red/orange/blue ramp.
type RiskLevel = "high" | "moderate" | "low" | "minimal" | "unknown";

function computeRiskScore(app: App): number {
  // Weights: tracking carries the highest user-impact cost, linked data second,
  // unlinked data is a minor signal.
  const t = app.trackCount ?? 0;
  const l = app.linkedCount ?? 0;
  const u = app.unlinkedCount ?? 0;
  return t * 10 + l * 3 + u * 1;
}

function computeRiskLevel(app: App): RiskLevel {
  // "No details provided" takes precedence over the count-based buckets —
  // zero counts from a missing-labels app are not the same as a real Minimal
  // app that explicitly collects nothing. Return 'unknown' so the UI can
  // surface it as a separate (yellow) attention state.
  if (app.hasPrivacyDetails === 0) {
    return "unknown";
  }
  const t = app.trackCount ?? 0;
  const l = app.linkedCount ?? 0;
  const u = app.unlinkedCount ?? 0;
  if (t >= 1) {
    return "high";
  }
  if (l >= 3) {
    return "moderate";
  }
  if (l >= 1 || u >= 1) {
    return "low";
  }
  return "minimal";
}

const RISK_META: Record<
  RiskLevel,
  { label: string; cls: string; dot: string }
> = {
  high: { label: "High risk", cls: "risk-pill-high", dot: "●" },
  moderate: { label: "Moderate risk", cls: "risk-pill-moderate", dot: "●" },
  low: { label: "Low risk", cls: "risk-pill-low", dot: "●" },
  minimal: { label: "Minimal", cls: "risk-pill-minimal", dot: "○" },
  unknown: { label: "No details", cls: "risk-pill-unknown", dot: "⚠" },
};

function parseRiskParam(raw: string | null): RiskLevel | null {
  if (
    raw === "high" ||
    raw === "moderate" ||
    raw === "low" ||
    raw === "minimal" ||
    raw === "unknown"
  ) {
    return raw;
  }
  return null;
}

/**
 * Three-way accessibility filter.
 *   'has'     — only apps with declared accessibility features
 *   'missing' — only apps with an empty accessibility shelf (Apple showed
 *               it, developer filed nothing). Excludes `null` rows so
 *               pre-migration apps don't pollute the "missing" bucket.
 *   null      — no filter
 */
type AccessibilityFilter = "has" | "missing";

function parseAccessibilityParam(
  raw: string | null
): AccessibilityFilter | null {
  if (raw === "has" || raw === "missing") {
    return raw;
  }
  return null;
}

/**
 * Two-way age-rating filter against the guardian's child age band.
 *   'within' — apps rated at or below the band's cap
 *   'above'  — apps rated above the band (the warning bucket)
 *   null     — no filter
 * Apps without a captured rating are excluded from both buckets,
 * mirroring how `null` accessibility rows are handled.
 */
type AgeRatingFilter = "within" | "above";

function parseAgeParam(raw: string | null): AgeRatingFilter | null {
  if (raw === "within" || raw === "above") {
    return raw;
  }
  return null;
}

/**
 * Minimal device shape used by the AppGrid dropdown. Matches the
 * subset of `Device` (lib/devices.ts) the client actually reads —
 * avoids dragging better-sqlite3 type imports into a client bundle.
 */
export interface AppGridDevice {
  id: string;
  isUnknownPlaceholder?: boolean;
  name: string;
}

interface AppGridProps {
  /**
   * `appId → deviceId[]` lookup. Apps with no junction-table rows are
   * absent from the map; the filter renders them as "Unattached" so a
   * dropdown that scopes to a specific device hides them. The server
   * always builds this from the `app_devices` junction (lib/devices.ts).
   */
  appDeviceMap?: Record<string, string[]>;
  /** Active audience — drives review-queue guardian variant + copy. */
  audience?: "self" | "loved_one" | "guardian";
  /**
   * Guardian child age band from `guardian_child_age_band`. Null/absent
   * hides the age-rating pill + filter regardless of the flag — there's
   * nothing to compare against.
   */
  childAgeBand?: AgeBandKey | null;
  /**
   * Devices the user has connected. The grid no longer owns a device
   * dropdown — the nav's DeviceScopePicker does, reading the same list
   * from DeviceScopeProvider — so this is now only a fallback source of
   * device NAMES for the "Showing <device>" status chip, used when the
   * provider isn't mounted (Storybook, isolated tests). Prefer the
   * provider; this prop is not the source of truth.
   */
  devices?: AppGridDevice[];
  /**
   * Resolved flags for this surface (round 3 wave E). Optional — when not
   * passed, all surfaces default to visible (legacy behaviour).
   */
  flags?: AppGridFlagState;
  /** Whether the user has a privacy profile set (controls mismatch UI). */
  hasProfile?: boolean;
  initialApps: App[];
  /**
   * User-authored "custom" apps (web clips, TestFlight, sideloaded, personal
   * builds). Optional so existing call-sites that haven't been updated still
   * type-check — when omitted, the grid renders exactly as before.
   */
  initialManualApps?: ManualApp[];
  /**
   * Total tracked apps on the server. When it exceeds `initialApps.length`
   * the server sent only the first page and the grid background-hydrates
   * the rest from `/api/apps?limit=…&meta=grid`. Omitted/equal → the grid
   * behaves exactly as before pagination existed.
   */
  initialTotal?: number;
  manualSources?: ManualAppSourceMeta[];
  /**
   * The device-scope key the initial data was read under (the loader's
   * `state.scopeKey`), given only when the grid's headline count is
   * complete (the custom-app list was read, not defaulted to empty).
   * The grid then writes that count into the nav's Apps badge, but only
   * while the key matches the live scope: during a switch the grid still
   * holds the previous scope's apps, and writing then would label the
   * new scope with the old number. Omitted (Storybook, a failed custom-app
   * read) means the grid never writes it.
   */
  navCountScopeKey?: string;
  /**
   * Per-app breakdown of which change categories (privacy-label,
   * accessibility, privacy-policy) are currently pending acknowledgement.
   * Drives the colour of the pulsing change-dot on each card: orange for
   * privacy, blue for accessibility, both when mixed. Apps without pending
   * changes are absent from the map — the card falls back to the legacy
   * single orange dot driven by `app.changeCount > 0`.
   */
  pendingChangeCategoriesByApp?: Record<
    string,
    { privacy: boolean; accessibility: boolean; policy: boolean }
  >;
  /**
   * Per-app badge data keyed by `App.id`. Keys are only present when the user
   * has an active privacy profile AND we've computed a comparison for that
   * app. When this map is empty (no profile set, or DB not ready) the card
   * renders without a badge — mirroring the original behaviour pre-profile.
   */
  profileBadges?: Record<string, AppProfileBadge>;
  /**
   * Server-hydrated value of the `track_accessibility_labels` setting. When
   * false, the accessibility filter row is hidden entirely and any existing
   * `?access=…` query param is ignored — matching how the chip / tab are
   * suppressed on the detail page. Defaults to `true` so the filter is
   * visible for users on installs that predate the setting.
   */
  showAccessibilityFilter?: boolean;
  /** Show the progress bar in the queue running header. */
  showQueueProgressBar?: boolean;
  /**
   * Local user's verdict per app — `appId` → `'safe' | 'replace' | 'uninstall'`.
   * Drives the verdict pill on each card. Apps the user hasn't decided on
   * are absent from the map (treated as "undecided"). Imported
   * recommendations don't appear here — they live on the detail page
   * picker so they read as advice, not as the user's own decision.
   */
  userVerdicts?: Record<string, import("../../lib/verdict-types").VerdictValue>;
}

export interface AppGridFlagState {
  actionsAddApps: boolean;
  actionsCompareMode: boolean;
  actionsCustomAppsNav: boolean;
  actionsSyncAll: boolean;
  actionsSyncFiltered: boolean;
  cardAnnotationHighlight: boolean;
  cardChangeDot: boolean;
  cardDeleteButton: boolean;
  cardFreshnessChip: boolean;
  cardProfileBadge: boolean;
  cardResyncButton: boolean;
  cardRiskChips: boolean;
  cardRiskPill: boolean;
  cardVerdictPill: boolean;
  emptyState: boolean;
  filterAccessibility: boolean;
  filterActiveBanners: boolean;
  /** Device-scope dropdown (hidden when fewer than 2 devices). */
  filterDevice: boolean;
  filterProfileMismatch: boolean;
  filterRiskButtons: boolean;
  filterSearch: boolean;
  filterSortTabs: boolean;
  /** flag.guardian.age_rating — child-age pill + filter. */
  guardianAgeRating: boolean;
  reviewQueueBulkSelect: boolean;
  reviewQueueCfgutilUninstall: boolean;
  reviewQueueEnabled: boolean;
}

export default function AppGrid({
  initialApps,
  initialManualApps = [],
  initialTotal,
  manualSources = [],
  profileBadges = {},
  userVerdicts = {},
  showAccessibilityFilter = true,
  pendingChangeCategoriesByApp = {},
  flags,
  audience = "self",
  childAgeBand = null,
  hasProfile = false,
  navCountScopeKey,
  showQueueProgressBar = true,
  devices = [],
  appDeviceMap = {},
}: AppGridProps) {
  // i18n — first wave covers page title, filter/sort chrome (placeholder,
  // aria-labels, clear-filter buttons, "All risks" pseudo-option),
  // accessibility-filter chips, and the compare/delete-modal aria.
  //
  // Pass 2 adds risk-pill labels + descriptions (`risk.*`) so the per-card
  // severity badge ("High risk", "Moderate risk", …) localises and the
  // filter-button tooltips line up with the active locale. The remaining
  // per-row card-body copy (developer chip, last-changed relative
  // timestamps) is still English; tracked under the broader sweep.
  const tGrid = useTranslations("app_grid");
  // Scope copy is shared with the nav picker, so it lives in its own
  // namespace rather than being duplicated under `app_grid`.
  const tScope = useTranslations("device_scope");
  const tBadge = useTranslations("profile_badge");
  const tRisk = useTranslations("risk");
  // Manual-source short labels (Web app / TestFlight / Personal /
  // Sideloaded) for the small badge on manual-app cards.
  const tSource = useTranslations("manual_app_source");

  // Resolve effective flags with legacy "all-on" defaults so callers that
  // haven't been wired yet still render exactly as before.
  const f: AppGridFlagState = {
    filterSearch: flags?.filterSearch ?? true,
    filterSortTabs: flags?.filterSortTabs ?? true,
    filterRiskButtons: flags?.filterRiskButtons ?? true,
    filterProfileMismatch: flags?.filterProfileMismatch ?? true,
    filterAccessibility: flags?.filterAccessibility ?? true,
    filterDevice: flags?.filterDevice ?? true,
    filterActiveBanners: flags?.filterActiveBanners ?? true,
    actionsSyncFiltered: flags?.actionsSyncFiltered ?? true,
    actionsSyncAll: flags?.actionsSyncAll ?? true,
    actionsCompareMode: flags?.actionsCompareMode ?? true,
    actionsCustomAppsNav: flags?.actionsCustomAppsNav ?? true,
    actionsAddApps: flags?.actionsAddApps ?? true,
    cardChangeDot: flags?.cardChangeDot ?? true,
    cardProfileBadge: flags?.cardProfileBadge ?? true,
    cardFreshnessChip: flags?.cardFreshnessChip ?? true,
    cardRiskPill: flags?.cardRiskPill ?? true,
    cardRiskChips: flags?.cardRiskChips ?? true,
    cardResyncButton: flags?.cardResyncButton ?? true,
    cardDeleteButton: flags?.cardDeleteButton ?? true,
    cardAnnotationHighlight: flags?.cardAnnotationHighlight ?? true,
    cardVerdictPill: flags?.cardVerdictPill ?? true,
    emptyState: flags?.emptyState ?? true,
    // Defaults FALSE (unlike the legacy all-on defaults above) — this is a
    // new guarded surface; un-wired callers shouldn't grow guardian UI.
    guardianAgeRating: flags?.guardianAgeRating ?? false,
    reviewQueueEnabled: flags?.reviewQueueEnabled ?? true,
    reviewQueueBulkSelect: flags?.reviewQueueBulkSelect ?? true,
    reviewQueueCfgutilUninstall: flags?.reviewQueueCfgutilUninstall ?? false,
  };

  // Age-rating comparisons only exist when the flag is on AND a band is
  // set — both gates collapse the pill, the filter row, and `?age=`.
  const ageFeatureOn = f.guardianAgeRating && childAgeBand !== null;

  const [apps, setApps] = useState<App[]>(initialApps);
  const [manualApps, setManualApps] = useState<ManualApp[]>(initialManualApps);
  const [syncingIds, setSyncingIds] = useState<Set<string>>(new Set());
  const [syncingAll, setSyncingAll] = useState(false);
  const [deletingManualId, setDeletingManualId] = useState<string | null>(null);
  const taskCenter = useTaskCenter();

  // ── Progressive page hydration ───────────────────────────────────────
  //
  // The server renders only the first page of apps (see
  // app/dashboard/apps/page.tsx); the remainder streams in here in
  // FETCH_PAGE_SIZE chunks so no single payload grows with fleet size.
  // Filtering / sorting / counts keep operating on the full in-memory
  // array once hydration completes — only the transport is chunked.
  const [total, setTotal] = useState(
    Math.max(initialTotal ?? 0, initialApps.length)
  );
  const [hydrating, setHydrating] = useState(
    (initialTotal ?? initialApps.length) > initialApps.length
  );
  const [loadFailed, setLoadFailed] = useState(false);
  const [fetchedMeta, setFetchedMeta] =
    useState<FetchedGridMeta>(EMPTY_FETCHED_META);
  // Verdicts changed on this page by the bulk bar (null: removed by Undo).
  // The loader's maps only learn of them on the next load, and merging
  // never removes a key, so these are laid over both.
  const [localVerdicts, setLocalVerdicts] = useState<
    Record<string, VerdictValue | null>
  >({});

  // Bulk-scope actions (Sync all / queue / select-all) silently operating
  // on a partial fleet would be a correctness bug — hold them until every
  // page has landed. True only mid-hydration or after a failed hydration.
  const fleetIncomplete = hydrating || apps.length < total;

  const appsLenRef = useRef(apps.length);
  appsLenRef.current = apps.length;

  const mergeMeta = useCallback((meta?: AppsPageEnvelope["meta"]) => {
    if (!meta) {
      return;
    }
    setFetchedMeta((prev) => ({
      badges: { ...prev.badges, ...meta.profileBadges },
      deviceLinks: { ...prev.deviceLinks, ...meta.appDeviceMap },
      pending: { ...prev.pending, ...meta.pendingChangeCategoriesByApp },
      verdicts: { ...prev.verdicts, ...meta.userVerdicts },
    }));
  }, []);

  const hydrateAbortRef = useRef<AbortController | null>(null);

  const loadRemaining = useCallback(
    async (startOffset: number) => {
      hydrateAbortRef.current?.abort();
      const controller = new AbortController();
      hydrateAbortRef.current = controller;
      setHydrating(true);
      setLoadFailed(false);
      let offset = startOffset;
      try {
        for (;;) {
          if (controller.signal.aborted) {
            return;
          }
          const res = await fetch(
            withScopeParam(
              `/api/apps?limit=${FETCH_PAGE_SIZE}&offset=${offset}&meta=grid`,
              scopeParamRef.current
            ),
            { signal: controller.signal }
          );
          if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
          }
          const page = (await res.json()) as AppsPageEnvelope;
          if (controller.signal.aborted) {
            return;
          }
          setApps((prev) => {
            const seen = new Set(prev.map((a) => a.id));
            return [...prev, ...page.apps.filter((a) => !seen.has(a.id))];
          });
          mergeMeta(page.meta);
          setTotal(page.total);
          offset += page.apps.length;
          if (page.apps.length === 0 || offset >= page.total) {
            break;
          }
        }
      } catch (err) {
        if (controller.signal.aborted) {
          return;
        }
        console.error("[apps] background page load failed:", err);
        setLoadFailed(true);
      } finally {
        if (!controller.signal.aborted) {
          setHydrating(false);
        }
      }
    },
    [mergeMeta]
  );

  const hydrateStartedRef = useRef(false);
  useEffect(() => {
    // Mount-only by design; the ref guards StrictMode's double-invoke.
    if (!hydrateStartedRef.current) {
      hydrateStartedRef.current = true;
      if ((initialTotal ?? initialApps.length) > initialApps.length) {
        void loadRemaining(initialApps.length);
      }
    }
    return () => {
      hydrateAbortRef.current?.abort();
    };
  }, []);

  // Side-band maps: server-rendered first-page props overlaid with
  // whatever the hydrated pages brought in. All lookups below go through
  // these merged views, never the raw props.
  const badges = useMemo(
    () => ({ ...profileBadges, ...fetchedMeta.badges }),
    [profileBadges, fetchedMeta.badges]
  );
  const verdicts = useMemo(() => {
    const merged: Record<string, VerdictValue> = {
      ...userVerdicts,
      ...fetchedMeta.verdicts,
    };
    for (const [appId, verdict] of Object.entries(localVerdicts)) {
      if (verdict === null) {
        delete merged[appId];
      } else {
        merged[appId] = verdict;
      }
    }
    return merged;
  }, [userVerdicts, fetchedMeta.verdicts, localVerdicts]);
  const pendingByApp = useMemo(
    () => ({ ...pendingChangeCategoriesByApp, ...fetchedMeta.pending }),
    [pendingChangeCategoriesByApp, fetchedMeta.pending]
  );
  const deviceLinks = useMemo(
    () => ({ ...appDeviceMap, ...fetchedMeta.deviceLinks }),
    [appDeviceMap, fetchedMeta.deviceLinks]
  );

  // O(1) lookup for a source's metadata (icon, short label, etc.) when
  // rendering each custom card. Falls back to the built-in 'sideloaded'
  // icon if a source slips through that we don't know about — mirrors the
  // hydrate() fallback on the server.
  const manualSourceMeta = useMemo(() => {
    const map = new Map<ManualAppSource, ManualAppSourceMeta>();
    for (const meta of manualSources) {
      map.set(meta.value, meta);
    }
    return map;
  }, [manualSources]);

  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const riskFilter = useMemo(
    () => parseRiskParam(searchParams?.get("risk") ?? null),
    [searchParams]
  );
  // URL-backed "only show apps that break my privacy profile" toggle. Same
  // deep-link pattern as `?risk=…` so a user can bookmark "show me the
  // problem apps". Absent / "0" / anything else → false.
  const mismatchOnly = useMemo(
    () => searchParams?.get("mismatch") === "1",
    [searchParams]
  );
  // URL-backed accessibility filter. `?access=has` shows apps declaring at
  // least one accessibility feature; `?access=missing` shows apps where the
  // shelf is empty. Ignored when the feature toggle is off — the setting
  // takes precedence over the URL so a user who turned the feature off in
  // Settings doesn't land on a grid pre-filtered by it.
  const accessibilityFilter = useMemo<AccessibilityFilter | null>(() => {
    if (!showAccessibilityFilter) {
      return null;
    }
    return parseAccessibilityParam(searchParams?.get("access") ?? null);
  }, [searchParams, showAccessibilityFilter]);
  // URL-backed age-rating filter. `?age=above` is the guardian callout's
  // deep-link target. Ignored when the feature is off / no band is set,
  // matching how `?access=` defers to the accessibility toggle.
  const ageFilter = useMemo<AgeRatingFilter | null>(() => {
    if (!ageFeatureOn) {
      return null;
    }
    return parseAgeParam(searchParams?.get("age") ?? null);
  }, [searchParams, ageFeatureOn]);
  // Device scope is GLOBAL now — owned by the nav picker and shared via
  // DeviceScopeProvider, so the dashboard, stats and the review queue
  // agree with the grid about whose apps are on screen. The grid used to
  // own a `?device=<id>` URL filter and its own toolbar dropdown; the
  // dropdown is gone and the param is handled as a deep link below.
  const {
    devices: scopeDevices,
    scope,
    scopeKey,
    scopeParam,
    setScope,
  } = useDeviceScope();
  // Read through a ref inside the paging loops: they are long-lived async
  // callbacks, and capturing `scopeParam` in their closure would let a
  // loop started under one scope keep requesting it after the user has
  // switched. The ref means each iteration asks for the current scope.
  const scopeParamRef = useRef(scopeParam);
  scopeParamRef.current = scopeParam;
  // Provider first, prop as the fallback (Storybook / isolated tests
  // render AppGrid without the chrome that mounts the provider).
  const scopeDeviceList = scopeDevices.length > 0 ? scopeDevices : devices;
  // URL-backed sort order. Matches the `?risk=` / `?mismatch=` pattern so
  // navigating into an app and using browser back restores the user's
  // chosen sort instead of snapping to the default. Unknown / missing
  // values fall back to 'risk'.
  const sort: SortKey = useMemo(() => {
    const raw = searchParams?.get("sort") ?? null;
    if (
      raw === "name" ||
      raw === "synced" ||
      raw === "permissions" ||
      raw === "risk"
    ) {
      return raw;
    }
    return "risk";
  }, [searchParams]);
  const [filter, setFilter] = useState("");
  const deferredFilter = useDeferredValue(filter);
  const [toast, setToast] = useState("");
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (toastTimerRef.current) {
        clearTimeout(toastTimerRef.current);
      }
    },
    []
  );

  // ── Multi-select for side-by-side compare ────────────────────────────
  //
  // Hold Shift/Cmd/Ctrl while clicking a card to toggle it in/out of the
  // compare selection. The "Compare" button in the header also flips a
  // persistent compareMode where regular taps toggle selection too — that
  // path is the touch-friendly fallback for users without modifier keys.
  //
  // `COMPARE_MAX` caps the selection at two because CompareAppsView is a
  // two-slot view (App A vs. App B). We still let the user SELECT three in
  // the UI because `?a=…&b=…` only accepts two — if the user goes beyond we
  // just enforce the cap silently (toggle-off the oldest, or refuse).
  const COMPARE_MAX = 2;
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [compareMode, setCompareMode] = useState(false);

  // ── Review-queue + bulk-select mode ──────────────────────────────────
  //
  // `pageMode` switches the grid between three top-level interactions:
  //   - 'grid'   — normal browsing (default)
  //   - 'select' — bulk-mark mode with checkboxes; bulk toolbar visible
  // Queue mode is a separate full-screen takeover toggled via
  // `queueOpen` so it can co-exist with whatever pageMode is current.
  // Compare mode and Select mode are mutually exclusive — entering one
  // exits the other to keep card-click semantics unambiguous.
  const [pageMode, setPageMode] = useState<"grid" | "select">("grid");
  const [queueOpen, setQueueOpen] = useState(false);
  const openedFromDashboard = useRef(false);
  useEffect(() => {
    if (
      !openedFromDashboard.current &&
      searchParams?.get("mode") === "queue" &&
      f.reviewQueueEnabled &&
      !fleetIncomplete &&
      apps.length > 0
    ) {
      openedFromDashboard.current = true;
      setQueueOpen(true);
    }
  }, [searchParams, f.reviewQueueEnabled, fleetIncomplete, apps.length]);
  const [bulkSelectedIds, setBulkSelectedIds] = useState<string[]>([]);
  const bulkSelectedSet = useMemo(
    () => new Set(bulkSelectedIds),
    [bulkSelectedIds]
  );
  // Snapshot of verdicts at the moment Select mode was entered — drives
  // the per-app rollback set surfaced by the BulkSelectBar's Undo toast.
  const [bulkPrevVerdicts, setBulkPrevVerdicts] = useState<
    Record<string, import("../../lib/verdict-types").VerdictValue>
  >({});

  const enterSelectMode = useCallback(() => {
    setPageMode("select");
    setCompareMode(false);
    setSelectedIds([]);
    setBulkSelectedIds([]);
    setBulkPrevVerdicts({ ...verdicts });
  }, [verdicts]);

  const exitSelectMode = useCallback(() => {
    setPageMode("grid");
    setBulkSelectedIds([]);
  }, []);

  const toggleBulkSelection = useCallback((appId: string) => {
    setBulkSelectedIds((prev) =>
      prev.includes(appId)
        ? prev.filter((id) => id !== appId)
        : [...prev, appId]
    );
  }, []);

  const setRiskLevel = useCallback(
    (next: RiskLevel | null) => {
      const params = new URLSearchParams(searchParams?.toString() ?? "");
      if (next) {
        params.set("risk", next);
      } else {
        params.delete("risk");
      }
      const qs = params.toString();
      router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    },
    [router, pathname, searchParams]
  );

  const clearRiskFilter = useCallback(() => setRiskLevel(null), [setRiskLevel]);

  // APG keyboard contract for the sort-tab radiogroup: one tab stop,
  // arrows move focus + selection (re-sorting is instant and local).
  const sortRadioKeyDown = useRovingRadioGroup();

  // URL writer for the sort selector. Mirrors `setRiskLevel` so the sort
  // tabs write `?sort=...` (or remove it for the default 'risk' to keep
  // URLs clean) via router.replace without a full navigation.
  const setSort = useCallback(
    (next: SortKey) => {
      const params = new URLSearchParams(searchParams?.toString() ?? "");
      if (next === "risk") {
        params.delete("sort");
      } else {
        params.set("sort", next);
      }
      const qs = params.toString();
      router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    },
    [router, pathname, searchParams]
  );

  const setMismatchOnly = useCallback(
    (next: boolean) => {
      const params = new URLSearchParams(searchParams?.toString() ?? "");
      if (next) {
        params.set("mismatch", "1");
      } else {
        params.delete("mismatch");
      }
      const qs = params.toString();
      router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    },
    [router, pathname, searchParams]
  );

  // URL writer for the accessibility filter pills. Passing `null` clears
  // the param so the URL stays clean when the filter is off, mirroring the
  // setRiskLevel / setSort behaviour.
  const setAccessibilityFilter = useCallback(
    (next: AccessibilityFilter | null) => {
      const params = new URLSearchParams(searchParams?.toString() ?? "");
      if (next) {
        params.set("access", next);
      } else {
        params.delete("access");
      }
      const qs = params.toString();
      router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    },
    [router, pathname, searchParams]
  );

  // URL writer for the age-rating filter pills. Same clean-URL contract
  // as setAccessibilityFilter.
  const setAgeFilter = useCallback(
    (next: AgeRatingFilter | null) => {
      const params = new URLSearchParams(searchParams?.toString() ?? "");
      if (next) {
        params.set("age", next);
      } else {
        params.delete("age");
      }
      const qs = params.toString();
      router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    },
    [router, pathname, searchParams]
  );

  /**
   * Back-compat for `?device=<id>` deep links, which shipped before the
   * scope was global: adopt the param into the shared scope, then strip
   * it from the URL.
   *
   * Adopting rather than reading-through matters. Two mechanisms both
   * claiming to control the same filter is how you end up with a nav
   * pill and a grid that disagree — the param now names a starting
   * scope, and the picker owns it from that moment on. Stripping the
   * param is what stops a browser Back into this URL re-applying a scope
   * the user has since changed.
   *
   * Extended to accept a comma-separated list, so a link can hand over a
   * multi-device scope. An id that no longer resolves parses to null and
   * is simply dropped — a bookmark to a deleted device shows the fleet
   * rather than an empty grid.
   */
  const deviceParamAdopted = useRef(false);
  useEffect(() => {
    if (deviceParamAdopted.current) {
      return;
    }
    const raw = searchParams?.get("device") ?? null;
    if (!raw) {
      return;
    }
    // Hold until the provider's device list lands, otherwise every id in
    // the param reconciles against an empty list and resolves to null.
    if (scopeDeviceList.length === 0) {
      return;
    }
    deviceParamAdopted.current = true;
    const parsed = parseScopeParam(
      raw,
      scopeDeviceList.map((d) => d.id)
    );
    if (parsed) {
      setScope(parsed);
    }
    const params = new URLSearchParams(searchParams?.toString() ?? "");
    params.delete("device");
    const qs = params.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  }, [searchParams, scopeDeviceList, setScope, router, pathname]);

  // Whether the user has an active privacy profile (i.e. we received any
  // badge data from the server). Drives visibility of the mismatch filter —
  // there's nothing to filter by until a profile exists.
  const hasProfileBadges = useMemo(
    () => Object.keys(badges).length > 0,
    [badges]
  );
  // Tally of apps with at least one category above the user's tolerance.
  // When this is 0 the toggle is hidden entirely — filtering to an empty
  // set from a clean profile state would only ever produce the "all clear"
  // empty state.
  const mismatchCount = useMemo(
    () =>
      apps.reduce((n, a) => ((badges[a.id]?.count ?? 0) > 0 ? n + 1 : n), 0),
    [apps, badges]
  );

  // Subset the risk-filter tabs count against. The tabs ARE the risk filter,
  // so we deliberately don't apply `riskFilter` here — a tab shows "how many
  // apps would be visible if I clicked this" given every OTHER filter already
  // in effect (text search + profile mismatches). Without this, clicking the
  // "Profile mismatches" toggle left "High risk (12)" showing even when only
  // 3 of those 12 broke the profile, which the user rightly flagged as
  // confusing.
  const prefilteredApps = useMemo(() => {
    const q = deferredFilter.trim().toLowerCase();
    return apps.filter((a) => {
      if (q) {
        const matches =
          a.name.toLowerCase().includes(q) ||
          (a.developer ? a.developer.toLowerCase().includes(q) : false);
        if (!matches) {
          return false;
        }
      }
      if (mismatchOnly && (badges[a.id]?.count ?? 0) === 0) {
        return false;
      }
      if (!appMatchesScope(scope, deviceLinks[a.id])) {
        return false;
      }
      return true;
    });
  }, [apps, deferredFilter, mismatchOnly, badges, scope, deviceLinks]);

  // What the active scope is, for the status chip. The per-device app
  // counts that used to label the dropdown options now come from the
  // server with the picker's device list (`/api/device-scope`), counted
  // across the whole fleet rather than only the apps this grid has
  // hydrated — which is the honest number for a control that claims to
  // scope the entire app.
  const scopeDescription = useMemo(
    () => describeScope(scope, scopeDeviceList),
    [scope, scopeDeviceList]
  );
  /**
   * Human name for the active scope, or null when unrestricted.
   *
   * "Sync All" operates on a scoped fleet — the server pages only
   * in-scope apps, so `apps` never holds the others — and a button that
   * says "All" while touching a third of the library is a lie the user
   * can't see. Bulk actions interpolate this so the control names what
   * it will actually act on.
   *
   * Shared with the export notices (see useScopeLabel), which need the
   * same phrase for the opposite reason: to admit they ignore it.
   */
  const scopeLabel = useScopeLabel();

  // Per-level counts against the prefiltered subset — drives the badge on
  // each risk-filter tab.
  const riskLevelCounts = useMemo(() => {
    const counts: Record<RiskLevel, number> = {
      high: 0,
      moderate: 0,
      low: 0,
      minimal: 0,
      unknown: 0,
    };
    for (const app of prefilteredApps) {
      counts[computeRiskLevel(app)]++;
    }
    return counts;
  }, [prefilteredApps]);
  const [pendingDelete, setPendingDelete] = useState<App | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  /**
   * Confirm-modal state for the custom-app (ManualApp) delete flow.
   * Shares the `.modal-overlay` / `.modal-card` chrome with the tracked-
   * app delete dialog so the UX is consistent. We can't reuse
   * `pendingDelete` directly because that state's typed as `App` and
   * ManualApps go through their own DELETE endpoint.
   */
  const [pendingDeleteManual, setPendingDeleteManual] =
    useState<ManualApp | null>(null);

  const deleteModalRef = useModalFocus<HTMLDivElement>({
    open: pendingDelete !== null,
    onClose: () => {
      if (!deletingId) {
        setPendingDelete(null);
      }
    },
    closeOnEscape: true,
  });
  const deleteManualModalRef = useModalFocus<HTMLDivElement>({
    open: pendingDeleteManual !== null,
    onClose: () => {
      if (!deletingManualId) {
        setPendingDeleteManual(null);
      }
    },
    closeOnEscape: true,
  });

  const showToast = (msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) {
      clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = setTimeout(() => setToast(""), TOAST_HOLD_MS);
  };

  const refreshApps = useCallback(async () => {
    // Chunked refetch of everything currently loaded. The bare /api/apps
    // form serialises the whole fleet in one response — the exact hot
    // spot pagination removed — so re-page instead, rebuilding off-screen
    // and swapping once at the end.
    const target = Math.max(appsLenRef.current, 1);
    const fresh: App[] = [];
    let offset = 0;
    let serverTotal: number | null = null;
    for (;;) {
      const res = await fetch(
        withScopeParam(
          `/api/apps?limit=${FETCH_PAGE_SIZE}&offset=${offset}&meta=grid`,
          scopeParamRef.current
        )
      );
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const page = (await res.json()) as AppsPageEnvelope;
      fresh.push(...page.apps);
      mergeMeta(page.meta);
      serverTotal = page.total;
      offset += page.apps.length;
      if (page.apps.length === 0 || offset >= page.total || offset >= target) {
        break;
      }
    }
    setApps(fresh);
    if (serverTotal !== null) {
      setTotal(serverTotal);
    }
  }, [mergeMeta]);

  const syncApp = async (appId: string, appUrl: string) => {
    setSyncingIds((prev) => new Set([...prev, appId]));
    const appName =
      apps.find((a) => a.id === appId)?.name ?? tGrid("fallback_app_name");
    const handle = taskCenter.startTask({
      title: tGrid("task_resync_title", { name: appName }),
      subtitle: tGrid("task_resync_subtitle"),
      kind: "scrape",
      href: `/apps/${appId}`,
    });
    try {
      const result = await requestSingleScrape(appUrl);
      if (result?.changesDetected) {
        showToast(tGrid("toast_changes_detected", { name: appName }));
        handle.complete(
          "done",
          tGrid("task_done_changes", { count: result.changeCount })
        );
      } else if (result?.versionChanged && result.currentVersion) {
        showToast(
          tGrid("toast_version_updated", {
            name: appName,
            version: bareVersion(result.currentVersion),
          })
        );
        handle.complete(
          "done",
          tGrid("task_done_version_updated", {
            version: bareVersion(result.currentVersion),
          })
        );
      } else {
        showToast(tGrid("toast_app_up_to_date"));
        handle.complete("done", tGrid("task_done_no_changes"));
      }
      await refreshApps();
    } catch (err) {
      console.error(`[apps] Re-sync failed for ${appName} (${appId}):`, err);
      showToast(tGrid("toast_sync_failed"));
      handle.complete(
        "error",
        (err as Error)?.message ?? tGrid("task_error_sync_failed")
      );
    } finally {
      setSyncingIds((prev) => {
        const s = new Set(prev);
        s.delete(appId);
        return s;
      });
    }
  };

  const syncAppList = async (
    appList: App[],
    { scope }: { scope: "all" | "filtered" }
  ) => {
    if (appList.length === 0) {
      return;
    }
    setSyncingAll(true);
    const total = appList.length;
    const title =
      scope === "all"
        ? scopeLabel
          ? tGrid("task_sync_all_scoped_title", { scope: scopeLabel })
          : tGrid("task_sync_all_title")
        : tGrid("task_sync_filtered_title");
    const successMsg =
      scope === "all"
        ? tGrid("toast_all_synced")
        : tGrid("toast_n_synced", { count: total });
    const handle = taskCenter.startTask({
      title,
      subtitle: tGrid("task_sync_subtitle_count", { count: total }),
      kind: "sync",
      href: "/dashboard",
      progress: {
        current: 0,
        total,
        label: tGrid("task_progress_label", { current: 0, total }),
      },
    });
    try {
      const summary = await requestBulkScrape(
        appList.map((app) => app.url),
        undefined,
        (current, count) =>
          handle.setProgress(
            current,
            count,
            tGrid("task_progress_label", { current, total: count })
          )
      );
      await refreshApps();
      if (summary.failed > 0 || summary.stopped) {
        showToast(tGrid("toast_sync_failed"));
        handle.complete(
          "error",
          tGrid("task_partial_sync", {
            succeeded: summary.succeeded,
            remaining: summary.total - summary.succeeded,
          })
        );
      } else {
        showToast(successMsg);
        handle.complete("done", tGrid("task_done_synced", { count: total }));
      }
    } catch (err) {
      console.error(`[apps] Sync-${scope} failed:`, err);
      showToast(tGrid("toast_sync_failed"));
      handle.complete(
        "error",
        (err as Error)?.message ?? tGrid("task_error_sync_failed")
      );
    }
    setSyncingAll(false);
  };

  const syncAll = () => syncAppList(apps, { scope: "all" });
  const syncFiltered = (list: App[]) =>
    syncAppList(list, { scope: "filtered" });

  const deleteApp = async () => {
    if (!pendingDelete) {
      return;
    }

    setDeletingId(pendingDelete.id);
    try {
      const res = await fetch(`/api/apps?id=${pendingDelete.id}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      setApps((prev) => prev.filter((app) => app.id !== pendingDelete.id));
      setTotal((t) => Math.max(0, t - 1));
      // Other scopes' stored counts include the app too. The grid's own
      // scope is re-primed from `totalTracked` straight after.
      invalidateNavAppCount();
      setPendingDelete(null);
      showToast(tGrid("toast_app_removed"));
    } catch (error) {
      console.error(`[apps] Delete failed for ${pendingDelete?.id}:`, error);
      showToast(tGrid("toast_delete_failed"));
    } finally {
      setDeletingId(null);
    }
  };

  const daysSince = (ts: number) => {
    const d = Math.floor((Date.now() - ts) / 86_400_000);
    if (d === 0) {
      return tGrid("freshness.today");
    }
    if (d === 1) {
      return tGrid("freshness.yesterday");
    }
    return tGrid("freshness.days_ago", { count: d });
  };

  const freshnessClass = (ts: number) => {
    const d = Math.floor((Date.now() - ts) / 86_400_000);
    if (d > 30) {
      return "stale";
    }
    if (d > 7) {
      return "aging";
    }
    return "fresh";
  };

  /**
   * The rendered card list.
   *
   * Derived from `prefilteredApps`, NOT from `apps` — and that is a
   * bug fix, not a refactor. The two lists had drifted: the counts
   * (risk tabs, "N of M") came from `prefilteredApps`, which applies
   * search / mismatch / device, while the cards came straight off
   * `apps` with their own re-implementation of search and mismatch and
   * NO device filter at all. Picking a device therefore changed every
   * number on the page and none of the cards.
   *
   * Building on `prefilteredApps` means search, mismatch and device are
   * applied exactly once, in one place, and counts can no longer
   * disagree with what is on screen. What stays here is the part
   * `prefilteredApps` doesn't do: risk, accessibility, age, and sort.
   */
  const sorted = useMemo(() => {
    const out = prefilteredApps.filter((a) => {
      if (riskFilter && computeRiskLevel(a) !== riskFilter) {
        return false;
      }
      if (accessibilityFilter) {
        if (a.hasAccessibilityLabels == null) {
          return false;
        }
        const ok =
          accessibilityFilter === "has"
            ? a.hasAccessibilityLabels === 1
            : a.hasAccessibilityLabels === 0;
        if (!ok) {
          return false;
        }
      }
      if (
        ageFilter &&
        childAgeBand &&
        compareRatingToBand(childAgeBand, a.ageRating ?? null) !== ageFilter
      ) {
        return false;
      }
      return true;
    });
    out.sort((a, b) => {
      if (sort === "name") {
        return a.name.localeCompare(b.name);
      }
      if (sort === "synced") {
        return b.lastSynced - a.lastSynced;
      }
      if (sort === "permissions") {
        return b.categoryCount - a.categoryCount;
      }
      if (sort === "risk") {
        const diff = computeRiskScore(b) - computeRiskScore(a);
        return diff === 0 ? a.name.localeCompare(b.name) : diff;
      }
      return 0;
    });
    return out;
  }, [
    prefilteredApps,
    riskFilter,
    accessibilityFilter,
    ageFilter,
    childAgeBand,
    sort,
  ]);

  const accessibilityCounts = useMemo(() => {
    let hasCount = 0;
    let missingCount = 0;
    let evaluatedCount = 0;
    for (const app of prefilteredApps) {
      if (app.hasAccessibilityLabels == null) {
        continue;
      }
      evaluatedCount++;
      if (app.hasAccessibilityLabels === 1) {
        hasCount++;
      } else {
        missingCount++;
      }
    }
    return { hasCount, missingCount, evaluatedCount };
  }, [prefilteredApps]);

  const ageCounts = useMemo(() => {
    let withinCount = 0;
    let aboveCount = 0;
    if (ageFeatureOn && childAgeBand) {
      for (const app of prefilteredApps) {
        const verdict = compareRatingToBand(
          childAgeBand,
          app.ageRating ?? null
        );
        if (verdict === "within") {
          withinCount++;
        } else if (verdict === "above") {
          aboveCount++;
        }
      }
    }
    return {
      withinCount,
      aboveCount,
      evaluatedCount: withinCount + aboveCount,
    };
  }, [prefilteredApps, ageFeatureOn, childAgeBand]);

  const changedAppIds = useMemo(
    () => new Set(sorted.filter((a) => a.changeCount > 0).map((a) => a.id)),
    [sorted]
  );

  // Custom apps have no privacy labels of their own, so they only appear when
  // no specific risk filter is active — a "High risk" filter would otherwise
  // imply they had been assessed, which they haven't. Same goes for the
  // profile-mismatch filter: there's nothing to compare against, so hiding
  // them avoids implying they passed the profile when really they weren't
  // evaluated. They also sort alphabetically among themselves regardless of
  // the current sort mode, except for 'synced' which maps naturally to
  // `updatedAt`.
  const filteredManualApps = useMemo(() => {
    // Custom apps live in their own table and never carry an
    // `app_devices` row, which makes them unattached by construction.
    // A scope that excludes the unattached bucket has to exclude them
    // too — otherwise narrowing to a relative's iPad still lists the
    // user's own hand-added entries.
    if (scope.mode === "subset" && !scope.includeUnattached) {
      return [];
    }
    if (riskFilter) {
      return [];
    }
    if (mismatchOnly) {
      return [];
    }
    // Manual apps have no App Store listing and therefore no Apple
    // accessibility shelf; surfacing them under a has/missing filter would
    // imply they had been evaluated either way, which they haven't.
    if (accessibilityFilter) {
      return [];
    }
    // Same reasoning for the age filter — no App Store listing means no
    // age rating to compare.
    if (ageFilter) {
      return [];
    }
    const q = deferredFilter.trim().toLowerCase();
    return [...manualApps]
      .filter((m) => {
        if (!q) {
          return true;
        }
        if (m.name.toLowerCase().includes(q)) {
          return true;
        }
        if (m.developer?.toLowerCase().includes(q)) {
          return true;
        }
        return false;
      })
      .sort((a, b) => {
        if (sort === "synced") {
          return b.updatedAt - a.updatedAt;
        }
        return a.name.localeCompare(b.name);
      });
  }, [
    manualApps,
    deferredFilter,
    riskFilter,
    mismatchOnly,
    accessibilityFilter,
    ageFilter,
    sort,
    scope,
  ]);

  const totalShown = sorted.length + filteredManualApps.length;
  /**
   * The denominator in "showing N of M" and the "M apps tracked"
   * headline. `total` already comes from the server scoped, so the only
   * thing to correct here is the custom-app half: a scope that excludes
   * the unattached bucket excludes custom apps entirely, and counting
   * them would advertise apps this view will never show.
   */
  const totalTracked = trackedAppCount(total, manualApps.length, scope);
  // The nav's Apps badge repeats this headline. Writing it here keeps the
  // badge in step with deletes on this page, which change `total` and the
  // custom-app list without a reload.
  useEffect(() => {
    if (navCountScopeKey !== undefined && navCountScopeKey === scopeKey) {
      primeNavAppCount(navCountScopeKey, totalTracked, manualApps.length);
    }
  }, [navCountScopeKey, scopeKey, totalTracked, manualApps.length]);
  const filterActive =
    Boolean(riskFilter) ||
    mismatchOnly ||
    Boolean(accessibilityFilter) ||
    Boolean(ageFilter) ||
    filter.trim().length > 0 ||
    totalShown !== totalTracked;

  // ── Windowed rendering ───────────────────────────────────────────────
  //
  // Cap how many cards hit the DOM; a sentinel near the bottom (plus a
  // visible "Show more" button as the no-IntersectionObserver fallback)
  // extends the window. Tracked apps fill the window first, then custom
  // apps — same order the grid always rendered them in.
  const [renderCap, setRenderCap] = useState(RENDER_CHUNK);
  // Reset the render window when filters or sort change so searching after
  // scrolling deep into a large fleet doesn't synchronously re-render
  // thousands of cards on every keystroke.
  useEffect(() => {
    setRenderCap(RENDER_CHUNK);
  }, [
    deferredFilter,
    riskFilter,
    sort,
    mismatchOnly,
    accessibilityFilter,
    ageFilter,
  ]);
  const visibleTracked = sorted.slice(0, renderCap);
  const visibleManual = filteredManualApps.slice(
    0,
    Math.max(0, renderCap - sorted.length)
  );
  const hiddenCardCount =
    totalShown - visibleTracked.length - visibleManual.length;
  const hasHiddenCards = hiddenCardCount > 0;
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const node = sentinelRef.current;
    if (!node) {
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setRenderCap((cap) => cap + RENDER_CHUNK);
        }
      },
      // Start rendering the next chunk well before the user reaches it.
      { rootMargin: "600px" }
    );
    io.observe(node);
    return () => io.disconnect();
    // Re-observe after each cap bump: the sentinel may still sit inside
    // the rootMargin after layout, and a fresh observation fires
    // immediately where a non-crossing wouldn't.
  }, [renderCap, hasHiddenCards]);

  /**
   * Stage-2 of the manual-app delete flow. The Confirm button in the
   * dialog is the only caller; the staging happens via
   * `setPendingDeleteManual(app)` from the row's ✕ click handler.
   */
  const deleteManualConfirmed = async () => {
    const app = pendingDeleteManual;
    if (!app) {
      return;
    }
    setDeletingManualId(app.id);
    try {
      const res = await fetch(`/api/manual-apps/${app.id}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      setManualApps((prev) => prev.filter((m) => m.id !== app.id));
      invalidateNavAppCount();
      setPendingDeleteManual(null);
      showToast(tGrid("toast_custom_app_removed"));
    } catch (error) {
      console.error(`[apps] Manual-app delete failed for ${app.id}:`, error);
      showToast(tGrid("toast_delete_failed"));
    } finally {
      setDeletingManualId(null);
    }
  };

  const stopCardNavigation = (
    event:
      | React.MouseEvent<HTMLButtonElement>
      | React.PointerEvent<HTMLButtonElement>
  ) => {
    event.preventDefault();
    event.stopPropagation();
  };

  const handleActionClick = (
    event: React.MouseEvent<HTMLButtonElement>,
    action: () => void | Promise<void>
  ) => {
    stopCardNavigation(event);
    void action();
  };

  // ── Compare-selection helpers ────────────────────────────────────────

  const toggleSelection = useCallback((appId: string) => {
    setSelectedIds((prev) => {
      if (prev.includes(appId)) {
        return prev.filter((id) => id !== appId);
      }
      // Cap at COMPARE_MAX by dropping the OLDEST entry so a stray third
      // click doesn't feel like nothing happened — the newest click always
      // wins.
      const next = [...prev, appId];
      if (next.length > COMPARE_MAX) {
        return next.slice(next.length - COMPARE_MAX);
      }
      return next;
    });
  }, []);

  const clearSelection = useCallback(() => {
    setSelectedIds([]);
    setCompareMode(false);
  }, []);

  const goToCompare = useCallback(() => {
    if (selectedIds.length < 2) {
      return;
    }
    const [a, b] = selectedIds;
    const qs = new URLSearchParams({ a: `id:${a}`, b: `id:${b}` }).toString();
    router.push(`/dashboard/compare?${qs}`);
  }, [router, selectedIds]);

  const handleCardClick = useCallback(
    (event: React.MouseEvent<HTMLAnchorElement>, appId: string) => {
      // Select mode wins over compare — when the user has opted into bulk
      // marking, every click toggles selection. Card body navigation is
      // suspended until they exit Select mode.
      if (pageMode === "select") {
        event.preventDefault();
        event.stopPropagation();
        toggleBulkSelection(appId);
        return;
      }
      // Modifier-click toggles selection on any row, regardless of compareMode.
      const isModifier = event.shiftKey || event.metaKey || event.ctrlKey;
      if (isModifier) {
        event.preventDefault();
        event.stopPropagation();
        // Promote to Select mode when the user shift-clicks a third app —
        // compare only handles two slots, but the gesture clearly signals
        // "I want to multi-select." Move both existing compare picks plus
        // the new click into the bulk selection so nothing is lost.
        if (
          f.reviewQueueBulkSelect &&
          selectedIds.length >= COMPARE_MAX &&
          !selectedIds.includes(appId)
        ) {
          const promoted = [...selectedIds, appId];
          setSelectedIds([]);
          setCompareMode(false);
          setBulkPrevVerdicts({ ...verdicts });
          setBulkSelectedIds(promoted);
          setPageMode("select");
          return;
        }
        toggleSelection(appId);
        return;
      }
      // When the user has opted into compare mode via the header button, a
      // plain click also toggles — so touch devices can still multi-select.
      if (compareMode) {
        event.preventDefault();
        event.stopPropagation();
        toggleSelection(appId);
      }
      // Otherwise: fall through and let the <Link> navigate.
    },
    [
      COMPARE_MAX,
      compareMode,
      f.reviewQueueBulkSelect,
      pageMode,
      selectedIds,
      toggleBulkSelection,
      toggleSelection,
      verdicts,
    ]
  );

  // In Select and Compare mode the card link is exposed as a toggle
  // button (role="button" + aria-pressed), so it must answer Space the
  // way a button does. Enter already reaches handleCardClick through the
  // link's native click. Outside those modes the card is a plain link and
  // Space keeps its default (scroll the page).
  const handleCardKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLAnchorElement>, appId: string) => {
      if (event.key !== " ") {
        return;
      }
      if (pageMode === "select") {
        event.preventDefault();
        toggleBulkSelection(appId);
        return;
      }
      if (compareMode) {
        event.preventDefault();
        toggleSelection(appId);
      }
    },
    [compareMode, pageMode, toggleBulkSelection, toggleSelection]
  );

  // ── Keyboard shortcuts for the compare flow ──────────────────────────
  //
  // Escape clears the selection and exits compareMode. Enter triggers a
  // comparison once two apps are selected, which mirrors the visible
  // "Compare" primary button.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // Never intercept typing.
      const t = event.target;
      if (t instanceof HTMLElement) {
        const tag = t.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
          return;
        }
        if (t.isContentEditable) {
          return;
        }
      }
      if (event.metaKey || event.ctrlKey || event.altKey) {
        return;
      }

      if (event.key === "Escape" && (selectedIds.length > 0 || compareMode)) {
        clearSelection();
        return;
      }
      if (event.key === "Enter" && selectedIds.length >= 2 && !pendingDelete) {
        event.preventDefault();
        goToCompare();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selectedIds, compareMode, clearSelection, goToCompare, pendingDelete]);

  // If a selected app is removed from the grid (deleted, filtered out for
  // good, or the source list changes), drop it from selection too so the
  // dock doesn't hold on to phantom IDs.
  useEffect(() => {
    if (selectedIds.length === 0) {
      return;
    }
    const stillExists = new Set(apps.map((a) => a.id));
    const cleaned = selectedIds.filter((id) => stillExists.has(id));
    if (cleaned.length !== selectedIds.length) {
      setSelectedIds(cleaned);
    }
  }, [apps, selectedIds]);

  return (
    <div className="page-container">
      <div className="page-header">
        <div>
          <h1 className="page-title">{tGrid("page_title")}</h1>
          <p className="page-subtitle">
            {filterActive
              ? tGrid("showing_of", { shown: totalShown, total: totalTracked })
              : tGrid("n_tracked", { count: totalTracked })}
          </p>
        </div>
        <div className="header-actions">
          {f.actionsSyncFiltered &&
            !fleetIncomplete &&
            (riskFilter || mismatchOnly || filter.trim().length > 0) &&
            sorted.length > 0 &&
            sorted.length < apps.length && (
              <button
                className="btn btn-secondary"
                disabled={syncingAll}
                onClick={() => syncFiltered(sorted)}
                title={tGrid("resync_filter_title", { count: sorted.length })}
                type="button"
              >
                {syncingAll ? (
                  <span className="spinner" />
                ) : (
                  <Icon name="refresh" size={14} />
                )}
                {syncingAll
                  ? tGrid("syncing")
                  : tGrid("sync_n_apps", { count: sorted.length })}
              </button>
            )}
          {f.actionsSyncAll && (
            <button
              className="btn btn-secondary"
              disabled={syncingAll || apps.length === 0 || fleetIncomplete}
              onClick={syncAll}
              title={
                fleetIncomplete && apps.length > 0
                  ? tGrid("bulk_wait_loading_title")
                  : scopeLabel
                    ? tGrid("sync_all_scoped_title", { scope: scopeLabel })
                    : undefined
              }
              type="button"
            >
              {syncingAll ? (
                <span className="spinner" />
              ) : (
                <Icon name="refresh" size={14} />
              )}
              {syncingAll
                ? tGrid("syncing")
                : scopeLabel
                  ? tGrid("sync_all_scoped", { scope: scopeLabel })
                  : tGrid("sync_all")}
            </button>
          )}
          <div
            aria-label={tGrid("header_group_aria")}
            className="header-actions-group"
            role="group"
          >
            {f.actionsCustomAppsNav && (
              <Link
                className="btn btn-ghost"
                href="/dashboard/manual-apps"
                title={tGrid("untracked_title")}
              >
                {tGrid("custom_apps")}
                {manualApps.length > 0 && (
                  <span
                    aria-label={tGrid("custom_count_aria", {
                      count: manualApps.length,
                    })}
                    className="custom-apps-count"
                  >
                    {manualApps.length}
                  </span>
                )}
              </Link>
            )}
            {/* Enters "Compare mode" — plain clicks toggle selection instead of
              navigating. Mirrors the Shift/Cmd-click power-user path so
              touch devices can reach the same feature. */}
            {f.actionsCompareMode && (
              <button
                aria-pressed={compareMode}
                className={`btn ${compareMode ? "btn-primary" : "btn-ghost"}`}
                data-tour="compare-button"
                onClick={() => {
                  if (compareMode) {
                    clearSelection();
                  } else {
                    setCompareMode(true);
                  }
                }}
                title={
                  compareMode
                    ? tGrid("compare_title_on")
                    : tGrid("compare_title_off")
                }
                type="button"
              >
                {compareMode ? tGrid("cancel_compare") : tGrid("compare")}
              </button>
            )}
            {f.reviewQueueEnabled && (
              <button
                className={`btn btn-ghost review-queue-mode-toggle ${queueOpen ? "is-active" : ""}`}
                disabled={apps.length === 0 || fleetIncomplete}
                onClick={() => {
                  if (pageMode === "select") {
                    exitSelectMode();
                  }
                  setQueueOpen(true);
                }}
                title={
                  fleetIncomplete && apps.length > 0
                    ? tGrid("bulk_wait_loading_title")
                    : tGrid("mode_toggle_queue_title")
                }
                type="button"
              >
                {tGrid("mode_toggle_queue")}
              </button>
            )}
            {f.reviewQueueBulkSelect && (
              <button
                aria-pressed={pageMode === "select"}
                className={`btn ${pageMode === "select" ? "btn-primary" : "btn-ghost"}`}
                disabled={apps.length === 0 || fleetIncomplete}
                onClick={() => {
                  if (pageMode === "select") {
                    exitSelectMode();
                  } else {
                    enterSelectMode();
                  }
                }}
                title={
                  fleetIncomplete && apps.length > 0
                    ? tGrid("bulk_wait_loading_title")
                    : tGrid("mode_toggle_select_title")
                }
                type="button"
              >
                {pageMode === "select"
                  ? tGrid("mode_toggle_select_exit")
                  : tGrid("mode_toggle_select")}
              </button>
            )}
          </div>
          {/* The nav carries the one filled Add Apps; a second copy in the
              header competed with it. `flag.appgrid.actions.add_apps`
              is kept as a key so stored overrides still parse. */}
        </div>
      </div>

      {/* The "N apps need a decision" CTA renders on the dashboard home
          (see app/dashboard/page.tsx). The `reviewableCount` prop is
          still accepted for back-compat but no longer rendered. */}

      {/* Bulk-select toolbar lives ABOVE the filter row so it's visible
          the moment the user enters Select mode — previously it was
          rendered after the app grid where `position: sticky` only
          revealed it on scroll, leaving users on tall pages with no
          visible bar to interact with. */}
      {pageMode === "select" && f.reviewQueueBulkSelect && (
        <BulkSelectBar
          currentVerdicts={bulkPrevVerdicts}
          onClear={() => setBulkSelectedIds([])}
          onExit={exitSelectMode}
          onSelectAll={() => setBulkSelectedIds(sorted.map((a) => a.id))}
          onVerdictsChanged={(changes) =>
            setLocalVerdicts((prev) => ({ ...prev, ...changes }))
          }
          selectedIds={bulkSelectedIds}
          visibleIds={sorted.map((a) => a.id)}
        />
      )}

      <div className="toolbar">
        {f.filterSearch && (
          <div
            className="search-input-wrap"
            data-flag-target="flag.appgrid.filter.search"
          >
            <span aria-hidden="true" className="search-icon">
              <svg
                aria-hidden="true"
                fill="none"
                focusable="false"
                height="16"
                stroke="currentColor"
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth="2"
                viewBox="0 0 24 24"
                width="16"
              >
                <circle cx="11" cy="11" r="7" />
                <path d="m20 20-3.5-3.5" />
              </svg>
            </span>
            <input
              aria-label={tGrid("filter_input_aria")}
              className="search-input"
              // Marks this as the primary search target for the menu-bar
              // Edit → Find (Cmd+F) action. MenuActionsBridge listens for
              // the `search:focus` event and focuses+selects this input.
              data-search-focus="true"
              onChange={(e) => setFilter(e.target.value)}
              placeholder={tGrid("filter_input_placeholder")}
              type="search"
              value={filter}
            />
          </div>
        )}
        {/* Sort mode — exposed as a radiogroup (single-select) so screen
            readers announce position & selection state. type="button"
            prevents the enclosing form (if any) from submitting. */}
        {f.filterSortTabs && (
          <div
            aria-label={tGrid("sort_aria")}
            className="sort-tabs"
            onKeyDown={sortRadioKeyDown}
            role="radiogroup"
          >
            {(["risk", "name", "synced", "permissions"] as const).map((s) => {
              const selected = sort === s;
              return (
                <button
                  aria-checked={selected}
                  className={`sort-tab ${selected ? "active" : ""}`}
                  key={s}
                  onClick={() => setSort(s)}
                  role="radio"
                  tabIndex={selected ? 0 : -1}
                  type="button"
                >
                  {s === "risk"
                    ? tGrid("sort.highest_risk")
                    : s === "name"
                      ? tGrid("sort.a_z")
                      : s === "synced"
                        ? tGrid("sort.recent")
                        : tGrid("sort.most_categories")}
                </button>
              );
            })}
          </div>
        )}
        {/* The device dropdown that used to live here is gone. It was
            single-select and only scoped this one page, which is what
            let a user drift into the removal workflow without knowing
            whose phone it applied to. The nav's DeviceScopePicker owns
            the choice now — one control, multi-select, visible from
            every surface. What stays here is the "Showing X" status
            chip below, which reflects the scope and can clear it. */}
        {/* Privacy-profile filter — only visible once the user has set a
            profile and at least one app falls outside it. A single-purpose
            toggle rather than a radiogroup, so it can stack with the risk
            filter (e.g. "High risk apps that also break my profile"). The
            count in the label makes it obvious how much work a click would
            surface. */}
        {f.filterProfileMismatch &&
          hasProfileBadges &&
          (mismatchCount > 0 || mismatchOnly) && (
            <button
              aria-pressed={mismatchOnly}
              className={`mismatch-toggle ${mismatchOnly ? "active" : ""}`}
              data-flag-target="flag.appgrid.filter.profile_mismatch"
              onClick={() => setMismatchOnly(!mismatchOnly)}
              title={
                mismatchOnly
                  ? tGrid("mismatch_toggle_title_active")
                  : tGrid("mismatch_toggle_title_inactive")
              }
              type="button"
            >
              <span aria-hidden="true" className="mismatch-toggle-icon">
                ⚠
              </span>
              <span className="mismatch-toggle-label">
                {tGrid("profile_mismatches_label")}
              </span>
              <span className="mismatch-toggle-count">{mismatchCount}</span>
            </button>
          )}
      </div>

      {/* Active-filter pills. Hoisted out of the toolbar so they cluster
          predictably regardless of how many are active — keeping them
          inside the toolbar made the flex-wrap scatter individual pills
          to the next line or far edges. Rendered only when at least one
          filter is active so we don't leave an empty row. */}
      {f.filterActiveBanners &&
        (riskFilter ||
          mismatchOnly ||
          accessibilityFilter ||
          ageFilter ||
          (f.filterDevice && scopeDescription.kind !== "all")) && (
          <div className="active-filters-row" role="region">
            {riskFilter && (
              <div className={`filter-status filter-status-${riskFilter}`}>
                <span className="filter-status-text">
                  <span className="filter-status-label">
                    {tGrid("filtering_by")}
                  </span>
                  <strong>{tRisk(`${riskFilter}_label`).toLowerCase()}</strong>
                </span>
                <button
                  aria-label={tGrid("clear_risk_aria")}
                  className="filter-status-clear"
                  onClick={clearRiskFilter}
                  title={tGrid("clear_filter_title")}
                  type="button"
                >
                  ✕
                </button>
              </div>
            )}
            {mismatchOnly && (
              <div className="filter-status filter-status-mismatch">
                <span className="filter-status-text">
                  <span className="filter-status-label">
                    {tGrid("filtering_by")}
                  </span>
                  <strong>{tGrid("mismatch_filter_chip")}</strong>
                </span>
                <button
                  aria-label={tGrid("clear_mismatch_aria")}
                  className="filter-status-clear"
                  onClick={() => setMismatchOnly(false)}
                  title={tGrid("clear_mismatch_title")}
                  type="button"
                >
                  ✕
                </button>
              </div>
            )}
            {accessibilityFilter && (
              <div
                className={`filter-status filter-status-access-${accessibilityFilter}`}
              >
                <span className="filter-status-text">
                  <span className="filter-status-label">
                    {tGrid("filtering_by")}
                  </span>
                  <strong>
                    {accessibilityFilter === "has"
                      ? tGrid("a11y_filter_has_chip")
                      : tGrid("a11y_filter_missing_chip")}
                  </strong>
                </span>
                <button
                  aria-label={tGrid("clear_a11y_aria")}
                  className="filter-status-clear"
                  onClick={() => setAccessibilityFilter(null)}
                  title={tGrid("clear_a11y_title")}
                  type="button"
                >
                  ✕
                </button>
              </div>
            )}
            {ageFilter && (
              <div className={`filter-status filter-status-age-${ageFilter}`}>
                <span className="filter-status-text">
                  <span className="filter-status-label">
                    {tGrid("filtering_by")}
                  </span>
                  <strong>
                    {ageFilter === "above"
                      ? tGrid("age_filter_above_chip")
                      : tGrid("age_filter_within_chip")}
                  </strong>
                </span>
                <button
                  aria-label={tGrid("clear_age_aria")}
                  className="filter-status-clear"
                  onClick={() => setAgeFilter(null)}
                  title={tGrid("clear_age_title")}
                  type="button"
                >
                  ✕
                </button>
              </div>
            )}
            {/* Scope echo. The nav picker is the control; this is the
                in-context reminder that the grid is showing a subset,
                plus a one-click way out of it. Without it, a user who
                set a scope on another page lands here on a short list
                with no on-screen explanation. */}
            {f.filterDevice && scopeDescription.kind !== "all" && (
              <div className="filter-status filter-status-device">
                <span className="filter-status-text">
                  <span className="filter-status-label">
                    {tScope("grid_filtering_by")}
                  </span>
                  <strong>
                    {scopeDescription.kind === "single" && scopeDescription.name
                      ? scopeDescription.name
                      : scopeDescription.kind === "unattached"
                        ? tScope("unattached_label")
                        : tScope("multi_label", {
                            count: scopeDescription.count,
                          })}
                  </strong>
                </span>
                <button
                  aria-label={tGrid("clear_device_aria")}
                  className="filter-status-clear"
                  onClick={() => setScope({ ...SCOPE_ALL })}
                  title={tGrid("clear_device_title")}
                  type="button"
                >
                  ✕
                </button>
              </div>
            )}
          </div>
        )}

      {f.filterRiskButtons && (
        <div className="risk-filter-row">
          <div
            aria-label={tGrid("risk_filter_aria")}
            className="segmented-toggle"
            role="group"
          >
            <button
              aria-pressed={riskFilter === null}
              className={`segmented-toggle-btn ${riskFilter === null ? "is-active" : ""}`}
              onClick={() => setRiskLevel(null)}
              type="button"
            >
              <span>{tGrid("all_risks")}</span>
              <span className="segmented-toggle-btn-count">
                {prefilteredApps.length}
              </span>
            </button>
            {(["high", "moderate", "low", "minimal", "unknown"] as const).map(
              (level) => {
                const count = riskLevelCounts[level];
                const isActive = riskFilter === level;
                return (
                  <button
                    aria-pressed={isActive}
                    className={`segmented-toggle-btn ${isActive ? "is-active" : ""}`}
                    data-level={level}
                    disabled={count === 0 && !isActive}
                    key={level}
                    onClick={() => setRiskLevel(isActive ? null : level)}
                    title={tRisk(`${level}_desc`)}
                    type="button"
                  >
                    <span
                      aria-hidden="true"
                      className="segmented-toggle-btn-dot"
                    />
                    <span>{tRisk(`${level}_label`)}</span>
                    <span className="segmented-toggle-btn-count">{count}</span>
                  </button>
                );
              }
            )}
          </div>
        </div>
      )}

      {/*
        Accessibility filter row — a separate pill group rather than a 7th
        risk tab because the axis is orthogonal (an app can be high risk AND
        accessible, or low risk AND not). Shown only when the global toggle
        is on, and only when we have at least one evaluated app so it doesn't
        render as 0/0/0 on fresh installs.
      */}
      {f.filterAccessibility &&
        showAccessibilityFilter &&
        accessibilityCounts.evaluatedCount > 0 &&
        (() => {
          const { hasCount, missingCount, evaluatedCount } =
            accessibilityCounts;
          return (
            <div className="access-filter-row" data-tour="accessibility-filter">
              <span className="access-filter-label" id="access-filter-label">
                {tGrid("a11y_filter_label")}
              </span>
              <div
                aria-labelledby="access-filter-label"
                className="segmented-toggle"
                role="group"
              >
                <button
                  aria-pressed={accessibilityFilter === null}
                  className={`segmented-toggle-btn ${accessibilityFilter === null ? "is-active" : ""}`}
                  onClick={() => setAccessibilityFilter(null)}
                  type="button"
                >
                  <span>{tGrid("a11y_all_label")}</span>
                  <span className="segmented-toggle-btn-count">
                    {evaluatedCount}
                  </span>
                </button>
                <button
                  aria-pressed={accessibilityFilter === "has"}
                  className={`segmented-toggle-btn ${accessibilityFilter === "has" ? "is-active" : ""}`}
                  data-access="has"
                  disabled={hasCount === 0 && accessibilityFilter !== "has"}
                  onClick={() =>
                    setAccessibilityFilter(
                      accessibilityFilter === "has" ? null : "has"
                    )
                  }
                  title={tGrid("has_features_title")}
                  type="button"
                >
                  <span
                    aria-hidden="true"
                    className="segmented-toggle-btn-dot"
                  />
                  <span>{tGrid("has_features_label")}</span>
                  <span className="segmented-toggle-btn-count">{hasCount}</span>
                </button>
                <button
                  aria-pressed={accessibilityFilter === "missing"}
                  className={`segmented-toggle-btn ${accessibilityFilter === "missing" ? "is-active" : ""}`}
                  data-access="missing"
                  disabled={
                    missingCount === 0 && accessibilityFilter !== "missing"
                  }
                  onClick={() =>
                    setAccessibilityFilter(
                      accessibilityFilter === "missing" ? null : "missing"
                    )
                  }
                  title={tGrid("no_features_title")}
                  type="button"
                >
                  <span
                    aria-hidden="true"
                    className="segmented-toggle-btn-dot"
                  />
                  <span>{tGrid("no_features_label")}</span>
                  <span className="segmented-toggle-btn-count">
                    {missingCount}
                  </span>
                </button>
              </div>
            </div>
          );
        })()}

      {/*
        Age-rating filter row — guardian-only (flag + child band both set).
        Mirrors the accessibility row: apps without a captured rating are
        excluded from both buckets, and the row hides entirely when nothing
        has been evaluated yet (fresh installs, pre-feature rows).
      */}
      {ageFeatureOn &&
        childAgeBand &&
        ageCounts.evaluatedCount > 0 &&
        (() => {
          const { withinCount, aboveCount, evaluatedCount } = ageCounts;
          return (
            <div className="access-filter-row age-filter-row">
              <span className="access-filter-label" id="age-filter-label">
                {tGrid("age_filter_label")}
              </span>
              <div
                aria-labelledby="age-filter-label"
                className="segmented-toggle"
                role="group"
              >
                <button
                  aria-pressed={ageFilter === null}
                  className={`segmented-toggle-btn ${ageFilter === null ? "is-active" : ""}`}
                  onClick={() => setAgeFilter(null)}
                  type="button"
                >
                  <span>{tGrid("age_all_label")}</span>
                  <span className="segmented-toggle-btn-count">
                    {evaluatedCount}
                  </span>
                </button>
                <button
                  aria-pressed={ageFilter === "within"}
                  className={`segmented-toggle-btn ${ageFilter === "within" ? "is-active" : ""}`}
                  data-age="within"
                  disabled={withinCount === 0 && ageFilter !== "within"}
                  onClick={() =>
                    setAgeFilter(ageFilter === "within" ? null : "within")
                  }
                  title={tGrid("age_within_title")}
                  type="button"
                >
                  <span
                    aria-hidden="true"
                    className="segmented-toggle-btn-dot"
                  />
                  <span>{tGrid("age_within_label")}</span>
                  <span className="segmented-toggle-btn-count">
                    {withinCount}
                  </span>
                </button>
                <button
                  aria-pressed={ageFilter === "above"}
                  className={`segmented-toggle-btn ${ageFilter === "above" ? "is-active" : ""}`}
                  data-age="above"
                  disabled={aboveCount === 0 && ageFilter !== "above"}
                  onClick={() =>
                    setAgeFilter(ageFilter === "above" ? null : "above")
                  }
                  title={tGrid("age_above_title")}
                  type="button"
                >
                  <span
                    aria-hidden="true"
                    className="segmented-toggle-btn-dot"
                  />
                  <span>{tGrid("age_above_label")}</span>
                  <span className="segmented-toggle-btn-count">
                    {aboveCount}
                  </span>
                </button>
              </div>
            </div>
          );
        })()}

      {/* Background-hydration status. Polite live region so screen-reader
          users hear that more apps are on the way; the retry button is the
          recovery path when a chunk fails mid-stream. */}
      {(hydrating || loadFailed) && (
        <div
          aria-live="polite"
          className={`grid-hydrate-note${loadFailed ? " grid-hydrate-note-error" : ""}`}
        >
          {hydrating ? (
            <>
              <span aria-hidden="true" className="spinner-sm" />
              {tGrid("loading_rest", { loaded: apps.length, total })}
            </>
          ) : (
            <>
              {tGrid("load_failed")}
              <button
                className="btn btn-secondary"
                onClick={() => void loadRemaining(appsLenRef.current)}
                type="button"
              >
                {tGrid("retry_load")}
              </button>
            </>
          )}
        </div>
      )}

      {totalShown === 0 ? (
        f.emptyState ? (
          <div className="empty-state">
            <div className="empty-state-icon">
              {riskFilter || mismatchOnly ? "✓" : "📭"}
            </div>
            <div className="empty-state-title">
              {hydrating && filter
                ? tGrid("loading_rest", { loaded: apps.length, total })
                : mismatchOnly
                  ? tGrid("empty_all_clear_profile")
                  : riskFilter
                    ? tGrid("empty_no_risk_apps", {
                        level: tRisk(`${riskFilter}_label`).toLowerCase(),
                      })
                    : filter
                      ? tGrid("empty_no_matches")
                      : tGrid("empty_no_apps_tracked")}
            </div>
            <p className="empty-state-text">
              {mismatchOnly
                ? tGrid("empty_text_mismatch")
                : riskFilter === "unknown"
                  ? tGrid("empty_text_unknown_filter")
                  : riskFilter
                    ? tGrid("empty_text_risk_filter")
                    : filter
                      ? tGrid("empty_text_search")
                      : tGrid("empty_text_no_apps")}
            </p>
            {mismatchOnly ? (
              <button
                className="btn btn-secondary"
                onClick={() => setMismatchOnly(false)}
                style={{ marginTop: 18 }}
                type="button"
              >
                {tGrid("btn_clear_filter")}
              </button>
            ) : riskFilter ? (
              <button
                className="btn btn-secondary"
                onClick={clearRiskFilter}
                style={{ marginTop: 18 }}
                type="button"
              >
                {tGrid("btn_clear_filter")}
              </button>
            ) : filter || accessibilityFilter || ageFilter ? (
              <button
                className="btn btn-secondary"
                onClick={() => {
                  setFilter("");
                  if (accessibilityFilter) {
                    setAccessibilityFilter(null);
                  }
                  if (ageFilter) {
                    setAgeFilter(null);
                  }
                }}
                style={{ marginTop: 18 }}
                type="button"
              >
                {tGrid("btn_clear_filter")}
              </button>
            ) : (
              <Link
                className="btn btn-primary"
                href="/onboard"
                style={{ marginTop: 18 }}
              >
                {tGrid("btn_start_onboarding")}
              </Link>
            )}
          </div>
        ) : null
      ) : (
        <>
          <div className="app-grid">
            {visibleTracked.map((app, idx) => {
              const risk = computeRiskLevel(app);
              const riskMeta = RISK_META[risk];
              const t = app.trackCount ?? 0;
              const l = app.linkedCount ?? 0;
              const u = app.unlinkedCount ?? 0;
              const selectionIndex = selectedIds.indexOf(app.id);
              const isSelected = selectionIndex >= 0;
              const isBulkSelected = bulkSelectedSet.has(app.id);
              // In Select and Compare mode a click toggles the card rather
              // than opening the app, so the link is announced as a toggle
              // button carrying its state. aria-pressed is not allowed on
              // a link role, hence the role swap. Select mode wins, as in
              // handleCardClick.
              const cardToggle =
                pageMode === "select"
                  ? { pressed: isBulkSelected }
                  : compareMode
                    ? { pressed: isSelected }
                    : null;
              // Coachmark tour spotlights live on the first card so the
              // tour selectors `[data-tour="app-card-first"]`, `…severity-
              // pill-first`, `…resync-button` resolve to a single
              // unambiguous element. Subsequent cards are unmarked.
              const isTourCard = idx === 0;
              return (
                <div
                  className={`app-card app-card-risk-${risk}${isSelected ? " app-card-selected" : ""}${compareMode ? " app-card-selectable" : ""}${pageMode === "select" ? " app-card-bulk-selectable" : ""}${isBulkSelected ? " app-card-bulk-selected" : ""}${
                    // Wave I — gold-border treatment for apps with at least
                    // one non-deleted annotation. Annotation count isn't
                    // threaded into the grid yet, so the class is reserved on
                    // the element with the flag check; CSS provides the
                    // styling hook for when the data lands.
                    f.cardAnnotationHighlight &&
                    (app as { annotationCount?: number }).annotationCount
                      ? " app-card-annotated"
                      : ""
                  }`}
                  data-tour={isTourCard ? "app-card-first" : undefined}
                  key={app.id}
                >
                  <Link
                    aria-pressed={cardToggle ? cardToggle.pressed : undefined}
                    className="app-card-link"
                    href={`/apps/${app.id}`}
                    onClick={(event) => handleCardClick(event, app.id)}
                    onKeyDown={(event) => handleCardKeyDown(event, app.id)}
                    role={cardToggle ? "button" : undefined}
                    title={
                      pageMode === "select"
                        ? isBulkSelected
                          ? tGrid("deselect_app_title", { name: app.name })
                          : tGrid("select_app_title", { name: app.name })
                        : compareMode
                          ? isSelected
                            ? tGrid("deselect_app_title", { name: app.name })
                            : tGrid("select_compare_title", { name: app.name })
                          : tGrid("open_app_shift_hint_title", {
                              name: app.name,
                            })
                    }
                  >
                    <div className="app-card-icon-wrap">
                      {app.iconUrl ? (
                        <Image
                          alt={app.name}
                          className="app-icon"
                          height={56}
                          src={app.iconUrl}
                          style={{ objectFit: "cover" }}
                          unoptimized
                          width={56}
                        />
                      ) : (
                        <div className="app-icon-placeholder">
                          {app.name[0]}
                        </div>
                      )}
                      {app.changeCount > 0 &&
                        (() => {
                          // Split the pending bundle by category so the user can
                          // see at a glance whether a red-flag change was a
                          // privacy-label regression (orange) or an
                          // accessibility-label update (blue, less alarming).
                          // When both are present we render two stacked dots so
                          // neither gets lost. Policy-only changes ride on the
                          // orange dot since they live inside the same
                          // "privacy" mental model.
                          const breakdown = pendingByApp[app.id];
                          // Treat the breakdown as privacy-only when it's
                          // missing entirely — that covers the pre-migration
                          // case where changeCount was bumped by an older
                          // snapshot we can't re-parse.
                          const hasPrivacy = breakdown
                            ? breakdown.privacy || breakdown.policy
                            : true;
                          const hasAccessibility = !!breakdown?.accessibility;
                          // Figure out a human-readable tooltip that matches
                          // what the dot(s) actually represent. Falls back to
                          // the old "permission change" wording only when we
                          // have no breakdown at all.
                          const title = breakdown
                            ? tGrid(
                                hasPrivacy && hasAccessibility
                                  ? "change_dot_both_title"
                                  : hasAccessibility
                                    ? "change_dot_accessibility_title"
                                    : "change_dot_privacy_title",
                                { count: app.changeCount }
                              )
                            : tGrid("change_dot_generic_title", {
                                count: app.changeCount,
                              });
                          if (!f.cardChangeDot) {
                            return null;
                          }
                          return (
                            <div
                              aria-label={title}
                              className="change-dot-group"
                              role="status"
                              title={title}
                            >
                              {hasPrivacy && (
                                <span
                                  aria-hidden="true"
                                  className="change-dot change-dot-privacy"
                                />
                              )}
                              {hasAccessibility && (
                                <span
                                  aria-hidden="true"
                                  className="change-dot change-dot-accessibility"
                                />
                              )}
                            </div>
                          );
                        })()}
                      {isSelected && (
                        <div
                          aria-label={tGrid("selected_for_compare_aria", {
                            slot: selectionIndex === 0 ? "A" : "B",
                          })}
                          className="app-card-select-badge"
                        >
                          {selectionIndex === 0 ? "A" : "B"}
                        </div>
                      )}
                      {pageMode === "select" && (
                        <div
                          aria-hidden="true"
                          className={`app-card-bulk-check ${isBulkSelected ? "is-checked" : ""}`}
                        >
                          {isBulkSelected ? "✓" : ""}
                        </div>
                      )}
                    </div>

                    <div className="app-card-body">
                      <div className="app-name">{app.name}</div>
                      {app.developer && (
                        <div className="app-developer">{app.developer}</div>
                      )}
                      {(() => {
                        // Profile badge AND verdict pill share this row so both
                        // signals are visible at a glance without duplicating
                        // the row chrome. The verdict pill always wins the
                        // leading slot when both are present — it's the user's
                        // own decision, which trumps the derived profile-match.
                        const showProfile = f.cardProfileBadge;
                        const badge = showProfile ? badges[app.id] : null;
                        const verdict = f.cardVerdictPill
                          ? verdicts[app.id]
                          : undefined;
                        if (!(badge || verdict)) {
                          return null;
                        }
                        return (
                          <div className="app-card-profile-row">
                            {verdict && (
                              <VerdictPill size="sm" verdict={verdict} />
                            )}
                            {badge &&
                              (() => {
                                // Localise via the kind discriminator the
                                // server-side `summariseBadge` now ships. The
                                // `worstMismatchSentence` slot lets the
                                // describeWorstMismatch English fallback ride
                                // through unchanged for the detailed mismatch
                                // case until that helper is migrated; zh users
                                // see the generic "{n} 个类别超出了你的档案"
                                // until then.
                                const localisedLabel = localiseBadgeLabel(
                                  tBadge,
                                  badge
                                );
                                const localisedDescription =
                                  localiseBadgeDescription(tBadge, badge);
                                return (
                                  <span
                                    aria-label={tGrid("privacy_profile_aria", {
                                      description: localisedDescription,
                                    })}
                                    className={`app-card-profile-badge match-${badge.tone}`}
                                    title={localisedDescription}
                                  >
                                    <Icon
                                      name={
                                        badge.tone === "ok"
                                          ? "check"
                                          : "alert-triangle"
                                      }
                                      size={11}
                                      strokeWidth={2.2}
                                    />
                                    {localisedLabel}
                                  </span>
                                );
                              })()}
                          </div>
                        );
                      })()}
                      <div className="app-meta">
                        {f.cardFreshnessChip && (
                          <span
                            className={`freshness-badge ${freshnessClass(app.lastSynced)}`}
                          >
                            {daysSince(app.lastSynced)}
                          </span>
                        )}
                        {/*
                      Categories count and sync count used to render here but
                      got crowded out on cards with a long mismatch banner.
                      They now live on the risk pill (hover-revealed) and on
                      the resync button (notification-style badge) respectively
                      so the meta row stays a single freshness chip.
                    */}
                      </div>
                    </div>
                  </Link>

                  <div className="app-card-rail">
                    <div className="app-card-rail-risk">
                      {f.cardRiskPill && (
                        <span
                          className={`risk-pill ${riskMeta.cls}`}
                          data-tour={
                            isTourCard ? "severity-pill-first" : undefined
                          }
                          title={tRisk(`${risk}_desc`)}
                        >
                          <span aria-hidden="true" className="risk-pill-dot">
                            {riskMeta.dot}
                          </span>
                          {tRisk(`${risk}_label`)}
                          {/*
                      Total categories count — hidden by default, revealed on
                      hover of the pill so the number is reachable without
                      permanently crowding the card header. We only show the
                      number here (no trailing "categories" word) because
                      the pill's own `title` attribute already establishes
                      the context; a bare number keeps the hover reveal
                      compact so the pill doesn't double in width.
                    */}
                          {app.categoryCount > 0 && (
                            <span
                              aria-label={tGrid("n_categories_aria", {
                                count: app.categoryCount,
                              })}
                              className="risk-pill-count"
                            >
                              · {app.categoryCount}
                            </span>
                          )}
                        </span>
                      )}
                      {ageFeatureOn &&
                        childAgeBand &&
                        app.ageRating &&
                        compareRatingToBand(childAgeBand, app.ageRating) ===
                          "above" && (
                          <span
                            className="age-pill age-pill-above"
                            title={tGrid("age_pill_title", {
                              rating: app.ageRating,
                            })}
                          >
                            <span aria-hidden="true" className="age-pill-icon">
                              ⚠
                            </span>
                            {tGrid("age_pill_label", { rating: app.ageRating })}
                          </span>
                        )}
                      {f.cardRiskChips && (t > 0 || l > 0 || u > 0) && (
                        <div
                          aria-label={tGrid("label_breakdown_aria")}
                          className="risk-chip-row"
                        >
                          {u > 0 && (
                            <LabelClassChip count={u} labelClass="not_linked" />
                          )}
                          {l > 0 && (
                            <LabelClassChip count={l} labelClass="linked" />
                          )}
                          {t > 0 && (
                            <LabelClassChip count={t} labelClass="tracking" />
                          )}
                        </div>
                      )}
                    </div>

                    <div className="app-card-actions">
                      {f.cardResyncButton && (
                        <button
                          aria-label={
                            syncingIds.has(app.id)
                              ? `${tGrid("syncing")} ${app.name}`
                              : app.syncCount > 1
                                ? tGrid("resync_app_aria_with_count", {
                                    name: app.name,
                                    count: app.syncCount,
                                  })
                                : tGrid("resync_app_aria", { name: app.name })
                          }
                          className="icon-btn"
                          data-tour={isTourCard ? "resync-button" : undefined}
                          disabled={syncingIds.has(app.id)}
                          onClick={(event) =>
                            handleActionClick(event, () =>
                              syncApp(app.id, app.url)
                            )
                          }
                          onPointerDown={stopCardNavigation}
                          title={
                            app.syncCount > 1
                              ? tGrid("resync_app_title_with_count", {
                                  name: app.name,
                                  count: app.syncCount,
                                })
                              : tGrid("resync_app_title", { name: app.name })
                          }
                          type="button"
                        >
                          {syncingIds.has(app.id) ? (
                            <span aria-hidden="true" className="spinner-sm" />
                          ) : (
                            <Icon name="refresh" size={15} />
                          )}
                          {/* The cumulative sync count lives in the button's
                              title and aria-label; a numeral floating over
                              the icon read as an unexplained badge. */}
                        </button>
                      )}
                      {f.cardDeleteButton && (
                        <button
                          aria-label={tGrid("remove_app_aria", {
                            name: app.name,
                          })}
                          className="icon-btn danger"
                          onClick={(event) =>
                            handleActionClick(event, () =>
                              setPendingDelete(app)
                            )
                          }
                          onPointerDown={stopCardNavigation}
                          title={tGrid("remove_app_title", { name: app.name })}
                          type="button"
                        >
                          <Icon name="x" size={15} />
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}

            {/* Custom apps — user-authored entries with no App Store listing.
              They share the grid so users discover them alongside the rest,
              but opt out of risk chips and sync. The card link points at
              the manual-app detail page (`/manual-apps/[id]`) which mirrors
              the App Store apps' `/apps/[id]` shape — the user's mental
              model is "click an app card, see that app", whether it came
              from cfgutil or was hand-added. Deletion is inline via the
              /api/manual-apps DELETE endpoint. */}
            {visibleManual.map((m) => {
              const meta = manualSourceMeta.get(m.source);
              const icon = meta?.icon ?? "📦";
              // Localised short label for the manual-source badge. Falls
              // back to the raw `m.source` enum value when meta is
              // missing — defensive guard for legacy rows.
              const sourceLabel = meta
                ? tSource(`${meta.value}_short`)
                : m.source;
              const busy = deletingManualId === m.id;
              return (
                <div
                  className="app-card app-card-custom"
                  key={`manual-${m.id}`}
                >
                  <Link
                    aria-label={tGrid("open_custom_aria", { name: m.name })}
                    className="app-card-link"
                    href={`/manual-apps/${encodeURIComponent(m.id)}`}
                  >
                    <div className="app-card-icon-wrap">
                      <div aria-hidden="true" className="app-icon-placeholder">
                        <span style={{ fontSize: 28 }}>{icon}</span>
                      </div>
                    </div>

                    <div className="app-card-body">
                      <div className="app-name">{m.name}</div>
                      {m.developer && (
                        <div className="app-developer">{m.developer}</div>
                      )}
                      <div className="app-meta">
                        <span className="permission-count">{sourceLabel}</span>
                        {m.privacyPolicyUrl && (
                          <span className="permission-count">
                            · {tGrid("policy_linked_label")}
                          </span>
                        )}
                      </div>
                    </div>
                  </Link>

                  <div className="app-card-rail">
                    <div className="app-card-rail-risk">
                      <span
                        className="risk-pill risk-pill-custom"
                        title={tGrid("untracked_no_listing_title")}
                      >
                        <span aria-hidden="true" className="risk-pill-dot">
                          ◆
                        </span>
                        {tGrid("custom_pill_label")}
                      </span>
                    </div>

                    <div className="app-card-actions">
                      <button
                        aria-label={
                          busy
                            ? tGrid("removing_custom_aria", { name: m.name })
                            : tGrid("remove_custom_title", { name: m.name })
                        }
                        className="icon-btn danger"
                        disabled={busy}
                        onClick={(event) =>
                          handleActionClick(event, () =>
                            setPendingDeleteManual(m)
                          )
                        }
                        onPointerDown={stopCardNavigation}
                        title={tGrid("remove_custom_title", { name: m.name })}
                        type="button"
                      >
                        {busy ? (
                          <span aria-hidden="true" className="spinner-sm" />
                        ) : (
                          <span aria-hidden="true">✕</span>
                        )}
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Render-window sentinel: extends the card window as the user
              approaches the bottom; the button doubles as a manual
              fallback (and the keyboard / no-IO path). */}
          {hasHiddenCards && (
            <div className="grid-render-more" ref={sentinelRef}>
              <button
                className="btn btn-secondary"
                onClick={() => setRenderCap((cap) => cap + RENDER_CHUNK)}
                type="button"
              >
                {tGrid("show_more", { count: hiddenCardCount })}
              </button>
            </div>
          )}
        </>
      )}

      <Toast>{toast}</Toast>

      {/* Floating compare dock — shows once the user has picked at least one
          app. Lets them see what's selected, compare (when 2 are picked), or
          clear the selection. Rendered *below* the toast in z-order so error
          toasts still win attention.

          Uses the same fixed-bottom-center placement as the toast so the two
          don't fight; the toast auto-dismisses after 3s, the dock sticks
          until the user acts on it. */}
      {(selectedIds.length > 0 || compareMode) && (
        <section
          aria-label={tGrid("compare_selection_aria")}
          aria-live="polite"
          className="compare-dock"
        >
          <div className="compare-dock-info">
            <span className="compare-dock-count">
              {tGrid("compare_dock_count", {
                count: selectedIds.length,
                max: COMPARE_MAX,
              })}
            </span>
            <span className="compare-dock-hint">
              {selectedIds.length === 0
                ? tGrid("compare_dock_hint_empty")
                : selectedIds.length === 1
                  ? tGrid("compare_dock_hint_one")
                  : tGrid("compare_dock_hint_ready")}
            </span>
          </div>

          <div className="compare-dock-chips">
            {selectedIds.map((id, index) => {
              const app = apps.find((a) => a.id === id);
              if (!app) {
                return null;
              }
              return (
                <div className="compare-dock-chip" key={id}>
                  <span className="compare-dock-chip-slot">
                    {index === 0 ? "A" : "B"}
                  </span>
                  {app.iconUrl ? (
                    <Image
                      alt=""
                      aria-hidden="true"
                      className="compare-dock-chip-icon"
                      height={20}
                      src={app.iconUrl}
                      unoptimized
                      width={20}
                    />
                  ) : (
                    <span
                      aria-hidden="true"
                      className="compare-dock-chip-icon compare-dock-chip-icon-fallback"
                    >
                      {app.name[0]}
                    </span>
                  )}
                  <span className="compare-dock-chip-name">{app.name}</span>
                  <button
                    aria-label={tGrid("deselect_app_aria", { name: app.name })}
                    className="compare-dock-chip-remove"
                    onClick={() => toggleSelection(id)}
                    title={tGrid("deselect_app_title", { name: app.name })}
                    type="button"
                  >
                    ✕
                  </button>
                </div>
              );
            })}
          </div>

          <div className="compare-dock-actions">
            <button
              className="btn btn-secondary"
              onClick={clearSelection}
              type="button"
            >
              {tGrid("compare_dock_clear")}
            </button>
            <button
              className="btn btn-primary"
              disabled={selectedIds.length < 2}
              onClick={goToCompare}
              title={
                selectedIds.length < 2
                  ? tGrid("compare_dock_title_disabled")
                  : tGrid("compare_dock_title_enabled")
              }
              type="button"
            >
              {tGrid("compare_dock_compare")}
            </button>
          </div>
        </section>
      )}

      {pendingDelete && (
        <div
          className="modal-overlay"
          onClick={() => {
            if (!deletingId) {
              setPendingDelete(null);
            }
          }}
        >
          <div
            aria-describedby="delete-app-copy"
            aria-labelledby="delete-app-title"
            aria-modal="true"
            className="modal-card"
            onClick={(event) => event.stopPropagation()}
            ref={deleteModalRef}
            role="dialog"
            tabIndex={-1}
          >
            <div className="modal-badge">{tGrid("modal_badge_remove")}</div>
            <h2 className="modal-title" id="delete-app-title">
              {tGrid("modal_stop_tracking_title", { name: pendingDelete.name })}
            </h2>
            <p className="modal-copy" id="delete-app-copy">
              {tGrid("modal_stop_tracking_body")}
            </p>
            <div className="modal-actions">
              <button
                className="btn btn-secondary"
                disabled={Boolean(deletingId)}
                onClick={() => setPendingDelete(null)}
                type="button"
              >
                {tGrid("modal_cancel")}
              </button>
              <button
                className="btn btn-danger"
                disabled={Boolean(deletingId)}
                onClick={() => void deleteApp()}
                type="button"
              >
                {deletingId ? (
                  <>
                    <span className="spinner-sm" /> {tGrid("modal_removing")}
                  </>
                ) : (
                  tGrid("modal_remove_app")
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {queueOpen && f.reviewQueueEnabled && (
        <ReviewQueue
          apps={sorted as QueueAppInput[]}
          audience={audience}
          changedAppIds={changedAppIds}
          hasProfile={hasProfile}
          onClose={() => setQueueOpen(false)}
          profileBadges={badges}
          showCfgutilOffer={f.reviewQueueCfgutilUninstall}
          showProgressBar={showQueueProgressBar}
          userVerdicts={verdicts}
        />
      )}

      {/*
        Confirm modal for the custom-app (ManualApp) delete flow.
        Mirrors the tracked-app dialog above so the UX is identical;
        copy is tailored for custom apps (no privacy snapshot to lose,
        but the source URL + notes go too).
      */}
      {pendingDeleteManual && (
        <div
          className="modal-overlay"
          onClick={() => {
            if (!deletingManualId) {
              setPendingDeleteManual(null);
            }
          }}
        >
          <div
            aria-describedby="delete-manual-copy"
            aria-labelledby="delete-manual-title"
            aria-modal="true"
            className="modal-card"
            onClick={(event) => event.stopPropagation()}
            ref={deleteManualModalRef}
            role="dialog"
            tabIndex={-1}
          >
            <div className="modal-badge">{tGrid("modal_badge_remove")}</div>
            <h2 className="modal-title" id="delete-manual-title">
              {tGrid("modal_remove_custom_title", {
                name: pendingDeleteManual.name,
              })}
            </h2>
            <p className="modal-copy" id="delete-manual-copy">
              {tGrid("modal_remove_custom_body")}
            </p>
            <div className="modal-actions">
              <button
                className="btn btn-secondary"
                disabled={Boolean(deletingManualId)}
                onClick={() => setPendingDeleteManual(null)}
                type="button"
              >
                {tGrid("modal_cancel")}
              </button>
              <button
                autoFocus
                className="btn btn-danger"
                disabled={Boolean(deletingManualId)}
                onClick={() => void deleteManualConfirmed()}
                type="button"
              >
                {deletingManualId ? (
                  <>
                    <span className="spinner-sm" /> {tGrid("modal_removing")}
                  </>
                ) : (
                  tGrid("modal_remove_app")
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
