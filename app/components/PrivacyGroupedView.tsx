"use client";

import Image from "next/image";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { categoryLabel, severityLabel } from "../../lib/i18n-meta";
import { labelClassFromIdentifier } from "../../lib/label-class";
import {
  CATEGORY_META,
  SEVERITY_CONFIG,
  sortPrivacyTypesForDisplay,
} from "../../lib/privacy-meta";
import { scrollPulse } from "../../lib/scroll-pulse";
import { useDeviceScope, withScopeParam } from "./DeviceScopeProvider";
import InfoTooltip from "./InfoTooltip";
import { CategoryIcon } from "./icons/Icon";
import LabelClassChip from "./LabelClassChip";
import { PageSkeleton } from "./LoadingShell";
import PrivacyTypeIcon from "./PrivacyTypeIcon";

// ── Types ─────────────────────────────────────────────────────────────

interface AppRef {
  iconUrl?: string;
  id: string;
  name: string;
}
interface CategoryEntry {
  apps: AppRef[];
  identifier: string;
  riskWeight?: number;
  title: string;
}
interface PrivacyGroup {
  categories: CategoryEntry[];
  detail?: string;
  identifier: string;
  title: string;
}

// ── Main component ────────────────────────────────────────────────────

export default function PrivacyGroupedView({
  initialData = [],
}: {
  /**
   * Seed groups. The page passes none — Rust-core Phase 0 made it a
   * shell — so the grouped view loads on mount from
   * `GET /api/apps?view=grouped`, the endpoint that already served
   * exactly `getGroupedPrivacyView()`.
   */
  initialData?: PrivacyGroup[];
}) {
  const { ready: scopeReady, scopeParam } = useDeviceScope();
  const tMap = useTranslations("privacy_map");
  const tError = useTranslations("loader_error");
  const [search, setSearch] = useState("");
  const [data, setData] = useState<PrivacyGroup[]>(initialData);
  // "loading" until the fetch settles (unless the caller seeded data —
  // Storybook does). Without this the map painted the full "no privacy
  // data" empty state — onboard link and all — on EVERY visit for the
  // fetch's duration, and permanently if it failed. Every other Phase 0
  // loader holds render until its data resolves; this one now does too.
  const [status, setStatus] = useState<"loading" | "ready" | "error">(
    initialData.length > 0 ? "ready" : "loading"
  );

  useEffect(() => {
    // Held until the device scope lands, then re-fetched whenever it
    // changes — this page describes a set of apps, and which apps it
    // describes is exactly what the scope decides.
    if (!scopeReady) {
      return;
    }
    let live = true;
    fetch(withScopeParam("/api/apps?view=grouped", scopeParam))
      .then((res) =>
        res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))
      )
      .then((json: PrivacyGroup[]) => {
        if (live && Array.isArray(json)) {
          setData(json);
          setStatus("ready");
        }
      })
      .catch((error) => {
        console.warn("[privacy-map] load failed:", error);
        if (live) {
          setStatus("error");
        }
      });
    return () => {
      live = false;
    };
  }, [scopeReady, scopeParam]);

  // If the user landed here via a deep-link like
  // `/dashboard/privacy#cat-DATA_LINKED_TO_YOU-USER_CONTENT` we capture both
  // the privacy-type id and the category id so sibling categories with the
  // same identifier under a different privacy type (e.g. Usage Data appears
  // under both Linked and Not Linked) are disambiguated.
  const [target, setTarget] = useState<{
    typeId: string;
    catId: string;
  } | null>(null);
  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const readHash = () => {
      const hash = window.location.hash;
      if (!hash.startsWith("#cat-")) {
        setTarget(null);
        return;
      }
      const rest = decodeURIComponent(hash.slice("#cat-".length));
      // Privacy-type identifiers (DATA_NOT_LINKED_TO_YOU, DATA_LINKED_TO_YOU,
      // DATA_USED_TO_TRACK_YOU) use underscores only — no hyphens — so the
      // first hyphen reliably separates the type id from the category id.
      const sep = rest.indexOf("-");
      if (sep > 0 && sep < rest.length - 1) {
        setTarget({ typeId: rest.slice(0, sep), catId: rest.slice(sep + 1) });
      } else {
        // Back-compat: if there's no scope prefix, treat the whole string as
        // a bare category id (first match wins).
        setTarget({ typeId: "", catId: rest });
      }
    };
    readHash();
    window.addEventListener("hashchange", readHash);
    return () => window.removeEventListener("hashchange", readHash);
  }, []);

  const deferredSearch = useDeferredValue(search);

  const filtered = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    return sortPrivacyTypesForDisplay(
      data
        .map((group) => ({
          ...group,
          categories: group.categories
            .map((c) => {
              if (!q) {
                return c;
              }
              if (c.title.toLowerCase().includes(q)) {
                return c;
              }
              const matchingApps = c.apps.filter((a) =>
                a.name.toLowerCase().includes(q)
              );
              return matchingApps.length > 0
                ? { ...c, apps: matchingApps }
                : null;
            })
            .filter((c): c is CategoryEntry => c !== null),
        }))
        .filter((group) => group.categories.length > 0)
    );
  }, [data, deferredSearch]);

  if (status === "loading") {
    return <PageSkeleton />;
  }
  if (status === "error") {
    return (
      <div className="page-container">
        <div className="empty-state">
          <div className="empty-state-icon">🗺</div>
          <div className="empty-state-title">{tError("title")}</div>
          <p className="empty-state-text">
            <button
              className="btn btn-secondary"
              onClick={() => window.location.reload()}
              type="button"
            >
              {tError("retry")}
            </button>
          </p>
        </div>
      </div>
    );
  }
  if (data.length === 0) {
    return (
      <div className="page-container">
        <div className="empty-state">
          <div className="empty-state-icon">🗺</div>
          <div className="empty-state-title">{tMap("empty_no_data_title")}</div>
          <p className="empty-state-text">
            {tMap("empty_no_data_pre")}
            <Link href="/onboard" style={{ color: "var(--blue)" }}>
              {tMap("empty_no_data_link")}
            </Link>
            {tMap("empty_no_data_post")}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="page-container">
      <div className="page-header">
        <div>
          <h1 className="page-title">{tMap("page_title")}</h1>
          <p className="page-subtitle">{tMap("page_subtitle")}</p>
        </div>
      </div>

      <div className="toolbar">
        <div className="search-input-wrap">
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
            aria-label={tMap("filter_placeholder")}
            className="search-input"
            onChange={(e) => setSearch(e.target.value)}
            placeholder={tMap("filter_placeholder")}
            type="search"
            value={search}
          />
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="empty-state">
          <div className="empty-state-icon">🔍</div>
          <div className="empty-state-title">{tMap("empty_no_match")}</div>
          {search && (
            <button
              className="btn btn-secondary"
              onClick={() => setSearch("")}
              style={{ marginTop: 14 }}
              type="button"
            >
              {tMap("clear_filter")}
            </button>
          )}
        </div>
      ) : (
        filtered.map((group) => (
          <PrivacySection
            group={group}
            key={group.identifier}
            target={target}
          />
        ))
      )}
    </div>
  );
}

function PrivacySection({
  group,
  target,
}: {
  group: PrivacyGroup;
  target: { typeId: string; catId: string } | null;
}) {
  // Localised severity label — falls back to the English meta label
  // (then the group's own title) when the identifier hasn't been
  // mapped into the `severity.*` namespace yet.
  const tSev = useTranslations("severity");
  const config = SEVERITY_CONFIG[group.identifier];
  const cls = config?.cls ?? "severity-none";
  // The header is the shared class chip (short name, full Apple name on
  // hover); the badge below is only the fallback for an identifier the
  // chip does not know.
  const labelClass = labelClassFromIdentifier(group.identifier);
  const label =
    severityLabel(tSev, group.identifier) ?? config?.label ?? group.title;
  const totalApps = useMemo(
    () =>
      new Set(group.categories.flatMap((c) => c.apps.map((a) => a.id))).size,
    [group.categories]
  );

  // A card is the deep-link target when:
  //   (a) the hash specified this section's privacy type AND the category id
  //       matches (the common case — scoped deep-links), or
  //   (b) the hash is the legacy bare-category form with no type prefix, in
  //       which case any section's matching card can claim it.
  const isCardTarget = (catIdentifier: string): boolean => {
    if (!target) {
      return false;
    }
    if (target.typeId && target.typeId !== group.identifier) {
      return false;
    }
    return target.catId === catIdentifier;
  };

  return (
    <section className="privacy-section">
      <div className="pmap-section-header">
        <div className="pmap-section-header-main">
          {labelClass ? (
            <LabelClassChip labelClass={labelClass} />
          ) : (
            <span className={`severity-badge ${cls}`}>
              <PrivacyTypeIcon identifier={group.identifier} />
              {label}
            </span>
          )}
          {config?.description && <InfoTooltip text={config.description} />}
        </div>
        <span className="pmap-section-count">
          {group.categories.length} categor
          {group.categories.length === 1 ? "y" : "ies"} · {totalApps} app
          {totalApps === 1 ? "" : "s"}
        </span>
        {group.detail && <p className="pmap-section-detail">{group.detail}</p>}
      </div>

      <div className="pmap-grid">
        {group.categories.map((cat) => (
          <CategoryCard
            anchorId={`cat-${group.identifier}-${cat.identifier}`}
            category={cat}
            isTarget={isCardTarget(cat.identifier)}
            key={cat.identifier}
          />
        ))}
      </div>
    </section>
  );
}

function CategoryCard({
  category,
  anchorId,
  isTarget,
}: {
  category: CategoryEntry;
  anchorId: string;
  isTarget: boolean;
}) {
  const tMap = useTranslations("privacy_map");
  // Open the card automatically when it is the deep-link target so the user
  // immediately sees the full app list they came for.
  const [expanded, setExpanded] = useState(isTarget);
  const [pulsing, setPulsing] = useState(false);
  // Category card's localised label — same fallback chain as the
  // severity badge above. Local meta still drives icon + colour.
  const tCat = useTranslations("category");
  const meta = CATEGORY_META[category.identifier];
  const cardRef = useRef<HTMLDivElement>(null);

  // Scroll + pulse when this card is the deep-link target. Drives the pulse
  // through React state (rather than classList.add) so the reconciler can't
  // accidentally strip the class during a concurrent re-render. The rAF /
  // timer choreography lives in lib/scroll-pulse.ts.
  useEffect(() => {
    if (!isTarget) {
      return;
    }
    const el = cardRef.current;
    if (!el) {
      return;
    }
    setExpanded(true);
    return scrollPulse(el, { onPulse: setPulsing, block: "start" });
  }, [isTarget]);

  const MAX_ICONS = 5;
  const APPS_CHUNK = 100;
  const [visibleAppsCap, setVisibleAppsCap] = useState(APPS_CHUNK);
  const shown = category.apps.slice(0, MAX_ICONS);
  const extra = category.apps.length - MAX_ICONS;
  const visibleApps = expanded ? category.apps.slice(0, visibleAppsCap) : [];
  const hiddenApps = category.apps.length - visibleApps.length;

  const label =
    categoryLabel(tCat, category.identifier) ?? meta?.label ?? category.title;

  // Intrinsically sensitive categories (Sensitive Info / Location / Identifiers / Health)
  // are flagged beside the app count via a small muted chip that picks up colour on hover.
  const isSensitive = (category.riskWeight ?? 0) >= 5;

  return (
    <div
      className={`pmap-card ${expanded ? "is-expanded" : ""} ${isTarget ? "pmap-card-target" : ""} ${pulsing ? "pmap-card-pulse" : ""}`}
      id={anchorId}
      ref={cardRef}
    >
      {/*
        Card header. The toggle is a real `<button>` wrapping the card
        title, with the `InfoTooltip` as its SIBLING — the previous
        role="button" div contained the tooltip's own <button>, i.e. a
        focusable control nested inside a control (axe
        `nested-interactive`; same defect the app-detail accordion
        had). The row div keeps a plain onClick as a pointer-only
        convenience so the whole header stays clickable; keyboard and
        AT users get the native button.
      */}
      <div className="pmap-card-header" onClick={() => setExpanded((v) => !v)}>
        <span aria-hidden="true" className="pmap-card-icon">
          <CategoryIcon category={category.identifier} size={20} />
        </span>

        <span className="pmap-card-title-block">
          <span className="pmap-card-title-row">
            <button
              aria-expanded={expanded}
              className="inline-header-toggle"
              onClick={(e) => {
                // The row's convenience onClick would double-toggle.
                e.stopPropagation();
                setExpanded((v) => !v);
              }}
              type="button"
            >
              <span className="pmap-card-title">{label}</span>
            </button>
            {meta?.description && (
              <span
                className="pmap-card-info"
                onClick={(e) => e.stopPropagation()}
              >
                <InfoTooltip text={meta.description} />
              </span>
            )}
          </span>
          <span className="pmap-card-subtitle">
            {tMap("card_app_count", { count: category.apps.length })}
            {isSensitive && (
              <span
                className="pmap-card-sensitive-chip"
                title={tMap("sensitive_category_title")}
              >
                {tMap("sensitive_chip")}
              </span>
            )}
          </span>
        </span>

        <span aria-hidden="true" className="pmap-card-chevron">
          <svg
            aria-hidden="true"
            fill="none"
            height="12"
            viewBox="0 0 12 12"
            width="12"
          >
            <path
              d="M2.5 4.25L6 7.75L9.5 4.25"
              stroke="currentColor"
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth="1.6"
            />
          </svg>
        </span>
      </div>

      {!expanded && category.apps.length > 0 && (
        /* Preview is a secondary affordance to expand the category. The
           primary control is still the header button above, so give this
           an aria-label that makes its purpose unambiguous and keyboard
           users can reach it via Tab. */
        <button
          aria-label={tMap("preview_show_all_aria", {
            count: category.apps.length,
            label,
          })}
          className="pmap-card-preview"
          onClick={() => setExpanded(true)}
          type="button"
        >
          <div aria-hidden="true" className="pmap-preview-stack">
            {shown.map((app, i) => (
              <AppMiniIcon app={app} index={i} key={app.id} />
            ))}
            {extra > 0 && (
              <div
                className="pmap-preview-stack-item pmap-preview-more"
                style={{ zIndex: 10 }}
              >
                +{extra}
              </div>
            )}
          </div>
          <span className="pmap-preview-hint">{tMap("preview_hint_tap")}</span>
        </button>
      )}

      {expanded && (
        <div className="pmap-card-apps">
          {visibleApps.map((app) => (
            <Link
              className="pmap-app-row"
              href={`/apps/${app.id}`}
              key={app.id}
            >
              {app.iconUrl ? (
                <Image
                  alt=""
                  className="pmap-app-icon"
                  height={32}
                  src={app.iconUrl}
                  style={{ objectFit: "cover" }}
                  unoptimized
                  width={32}
                />
              ) : (
                <div className="pmap-app-icon pmap-app-icon-placeholder">
                  {app.name[0]}
                </div>
              )}
              <span className="pmap-app-name">{app.name}</span>
              <span aria-hidden="true" className="pmap-app-arrow">
                →
              </span>
            </Link>
          ))}
          {hiddenApps > 0 && (
            <button
              className="btn btn-secondary btn-sm"
              onClick={() => setVisibleAppsCap((c) => c + APPS_CHUNK)}
              style={{ marginTop: 8, width: "100%" }}
              type="button"
            >
              {tMap("show_more_apps", {
                count: Math.min(hiddenApps, APPS_CHUNK),
              })}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function AppMiniIcon({ app, index }: { app: AppRef; index: number }) {
  return (
    <div
      className="pmap-preview-stack-item"
      style={{ zIndex: 5 - index }}
      title={app.name}
    >
      {app.iconUrl ? (
        <Image
          alt={app.name}
          height={28}
          src={app.iconUrl}
          style={{ borderRadius: 6, objectFit: "cover" }}
          unoptimized
          width={28}
        />
      ) : (
        <span className="pmap-preview-initial">{app.name[0]}</span>
      )}
    </div>
  );
}
