"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  useFlagValuesWithDefaults,
  useResolvedFlag,
} from "../../lib/use-flag-bundle";
import AccessibilityFigureGlyph from "./AccessibilityFigureGlyph";
import { Icon, type IconName } from "./icons/Icon";
import {
  GROUP_SECTIONS,
  groupForSection,
  type SettingsGroup,
} from "./settings/section-groups";

/**
 * Sticky left-column navigation for the Settings page. Renders a list of
 * anchor links to each top-level section, grouped by the same buckets the
 * main column uses (You / Data sync / Privacy policies & AI / Admin), and
 * uses a scroll listener + ResizeObserver to highlight whichever
 * section is currently visible.
 *
 * Kept structurally independent of SettingsView — it finds sections in the
 * DOM by id rather than receiving them as props. That way, adding or
 * reordering settings sections only requires updating `SECTION_GROUPS`
 * below, not rewiring state between components.
 */

interface SectionLink {
  /** Destructive entry — renders a divider above the link and a red
   *  accent so it reads as a danger zone rather than a routine action. */
  dangerZone?: boolean;
  /** Optional override key into `settings.sections.*`. When present, the
   *  rendered label reads from i18n at runtime instead of the static
   *  `label` field above. The static label is still kept as a fallback /
   *  documentation hint so the table reads naturally. */
  i18nKey?: string;
  icon: IconName; // from the shared line-icon set (app/components/icons)
  id: string;
  label: string;
}

interface SectionGroup {
  /** Optional override key into `settings.sidebar.group_*` so the
   *  sidebar's group dividers match the rest of the localised UI. */
  i18nGroupKey?: string;
  label: string;
  links: SectionLink[];
}

// Group order and section order here mirror the top-to-bottom order of
// sections in SettingsView. Reorder here AND in SettingsView if you change
// the layout.
const SECTION_GROUPS: SectionGroup[] = [
  {
    label: "You",
    i18nGroupKey: "group_you",
    links: [
      {
        id: "focus",
        label: "Your Focus",
        icon: "target",
        i18nKey: "your_focus",
      },
      {
        id: "date-format",
        label: "Date Format",
        icon: "clock",
        i18nKey: "date_format",
      },
      { id: "language", label: "Language", icon: "globe", i18nKey: "language" },
      {
        id: "privacy-profile",
        label: "Privacy Profile",
        icon: "shield",
        i18nKey: "privacy_profile",
      },
      {
        id: "accessibility-profile",
        label: "Accessibility Profile",
        icon: "accessibility",
        i18nKey: "accessibility_profile",
      },
      {
        id: "notifications",
        label: "Notifications",
        icon: "bell",
        i18nKey: "notifications",
      },
    ],
  },
  {
    label: "Data sync",
    i18nGroupKey: "group_data_sync",
    links: [
      {
        id: "sync-schedule",
        label: "Sync Schedule",
        icon: "clock",
        i18nKey: "sync_schedule",
      },
      {
        id: "region",
        label: "App Store Region",
        icon: "globe",
        i18nKey: "app_store_region",
      },
      {
        id: "accessibility-labels",
        label: "Accessibility Labels",
        icon: "accessibility",
        i18nKey: "accessibility_labels",
      },
      {
        id: "review-queue-preferences",
        label: "Review Queue",
        icon: "clipboard",
        i18nKey: "review_queue",
      },
      {
        id: "sync-status",
        label: "App Store Sync",
        icon: "refresh",
        i18nKey: "app_store_sync_status",
      },
    ],
  },
  {
    label: "Privacy policies & AI",
    i18nGroupKey: "group_policies_ai",
    links: [
      {
        id: "ai-summaries",
        label: "AI Policy Summaries",
        icon: "sparkles",
        i18nKey: "ai_summaries",
      },
      {
        id: "privacy-policies-bulk",
        label: "Privacy Policies",
        icon: "file-text",
        i18nKey: "privacy_policies",
      },
      {
        id: "policy-alerts",
        label: "Policy Change Alerts",
        icon: "megaphone",
        i18nKey: "policy_change_alerts",
      },
      {
        id: "policy-scrape-disabled",
        label: "Policy Scraping",
        icon: "ban",
        i18nKey: "policy_scrape_disabled",
      },
      {
        id: "policy-scrape-throttle",
        label: "Policy Scrape Throttle",
        icon: "hourglass",
        i18nKey: "policy_scrape_throttle",
      },
    ],
  },
  {
    label: "Admin",
    i18nGroupKey: "group_admin",
    links: [
      {
        id: "import-history",
        label: "Import History",
        icon: "inbox",
        i18nKey: "import_history",
      },
      {
        id: "deployment-diagnostics",
        label: "Deployment Diagnostics",
        icon: "radio",
        i18nKey: "deployment_diagnostics",
      },
      {
        id: "backup",
        label: "Backup & Restore",
        icon: "hard-drive",
        i18nKey: "backup_restore",
      },
      {
        id: "wayback-import",
        label: "Historical Import",
        icon: "history",
        i18nKey: "historical_import",
      },
      {
        id: "export-data",
        label: "Export Data",
        icon: "download",
        i18nKey: "export_data",
      },
      {
        id: "companion",
        label: "Companion",
        icon: "smartphone",
        i18nKey: "companion",
      },
      {
        id: "developer",
        label: "Developer Options",
        icon: "settings",
        i18nKey: "developer_options",
      },
      // Destructive entry — kept last in the group (and the whole sidebar),
      // visually separated via `dangerZone` so it never sits mid-list
      // between routine admin actions. Mirrors the section order in
      // SettingsView, where the Reset section also renders last.
      {
        id: "reset",
        label: "Reset App",
        icon: "alert-triangle",
        i18nKey: "reset_app",
        dangerZone: true,
      },
    ],
  },
];

// getBoundingClientRect is in viewport pixels. CSS scroll margins are in
// the main column's local units, before the accessibility scale is applied.
function sectionOffset(el: HTMLElement) {
  const style = getComputedStyle(el);
  const scale = Number(style.getPropertyValue("--app-scale")) || 1;
  return Number.parseFloat(style.scrollMarginTop) * scale;
}

function atPageEnd() {
  return (
    window.scrollY + window.innerHeight >=
    document.documentElement.scrollHeight - 1
  );
}

// Deep links and Back can select a link outside the visible list. Move
// only the list, and leave its position alone if the link is already in view.
function revealLink(nav: HTMLElement, id: string) {
  const link = nav.querySelector<HTMLAnchorElement>(`a[href="#${id}"]`);
  if (!link) {
    return;
  }
  const top = link.offsetTop - nav.scrollTop;
  const left = link.offsetLeft - nav.scrollLeft;
  nav.scrollBy({
    top:
      top < 0 ? top : Math.max(0, top + link.offsetHeight - nav.clientHeight),
    left:
      left < 0 ? left : Math.max(0, left + link.offsetWidth - nav.clientWidth),
    behavior: "instant",
  });
}

export default function SettingsSidebar({
  currentGroup = null,
}: {
  currentGroup?: SettingsGroup | null;
}) {
  // i18n — sidebar entries that have an `i18nKey` resolve their label
  // through `settings.sections.*` so the labels match the translated
  // section headings on the right. Group dividers + chrome (title /
  // aria-label) come from the smaller `settings.sidebar.*` namespace.
  const tSections = useTranslations("settings.sections");
  const tSidebar = useTranslations("settings.sidebar");

  // Wave I: gate the Developer Options entry (and only that entry) on
  // `flag.devopts.visible`. Other links are always visible — the rest of
  // the sidebar is the user's settings home, while Dev Options is the
  // only group whose visibility is profile-specific.
  //
  // Read from the shared `GET /api/feature-flags` bundle — the old
  // `useFlag` hook resolved against a context nothing primes in the
  // browser, so the minimal-goal rule that hides this entry never fired.
  // `null` (still loading) counts as NOT visible: a user who asked to
  // keep things minimal should not see developer tooling flash into the
  // rail, and the cost when it is on is one link arriving a tick late.
  const devOptsVisible = useResolvedFlag("flag.devopts.visible") === true;
  const sidebarFlags = useFlagValuesWithDefaults([
    "flag.settings.date_format.user_preference",
  ]);
  const dateFormatVisible =
    sidebarFlags["flag.settings.date_format.user_preference"] === "on";
  const [filterQuery, setFilterQuery] = useState("");

  const groups = useMemo(
    () =>
      SECTION_GROUPS.map((g) => ({
        ...g,
        links: g.links.filter((link) => {
          if (link.id === "developer" && !devOptsVisible) {
            return false;
          }
          if (link.id === "date-format" && !dateFormatVisible) {
            return false;
          }
          return true;
        }),
      })),
    [devOptsVisible, dateFormatVisible]
  );
  const visibleGroups = useMemo(() => {
    const needle = filterQuery.trim().toLowerCase();
    if (!needle) {
      return groups;
    }
    return groups
      .map((g) => ({
        ...g,
        links: g.links.filter((link) => {
          const text = link.i18nKey ? tSections(link.i18nKey) : link.label;
          return (
            text.toLowerCase().includes(needle) ||
            link.id.toLowerCase().includes(needle)
          );
        }),
      }))
      .filter((g) => g.links.length > 0);
  }, [filterQuery, groups, tSections]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const sidebar = useRef<HTMLElement>(null);

  // Follow the current section in the horizontal strip. On desktop the
  // reader can scroll the list independently of the page.
  useLayoutEffect(() => {
    const nav = sidebar.current?.querySelector("nav");
    if (activeId && nav && nav.scrollWidth > nav.clientWidth) {
      revealLink(nav, activeId);
    }
  }, [activeId]);

  // The sticky column stops at the bottom of the grid, above the page
  // padding and footer. The footer can wrap or be hidden by feature flags.
  useLayoutEffect(() => {
    const footer = document.querySelector(".app-footer-landmark");
    const el = sidebar.current;
    if (!(footer && el)) {
      return;
    }
    const observer = new ResizeObserver(() => {
      el.style.setProperty(
        "--settings-footer-height",
        `${Math.ceil(footer.getBoundingClientRect().height)}px`
      );
    });
    observer.observe(footer);
    return () => observer.disconnect();
  }, []);

  // For an in-page click let CSS choose smooth scrolling or reduced motion.
  // replaceState doesn't fire hashchange, so the route alignment below won't
  // interrupt the animation.
  const clickLockUntil = useRef(0);
  const anchor = useRef<string | null>(null);
  const handleClick = useCallback(
    (event: React.MouseEvent<HTMLAnchorElement>, id: string) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
        return;
      }
      event.preventDefault();
      const el = document.getElementById(id);
      if (!el) {
        return;
      }
      anchor.current = null;
      clickLockUntil.current = Date.now() + 700;
      setActiveId(id);
      window.history.replaceState(null, "", `#${id}`);
      el.scrollIntoView({ block: "start" });
    },
    []
  );

  useLayoutEffect(() => {
    const content = document.querySelector(".settings-content");
    const nav = sidebar.current?.querySelector("nav");
    if (!(content && currentGroup)) {
      return;
    }
    const ids = GROUP_SECTIONS[currentGroup];
    const updateActive = () => {
      if (Date.now() < clickLockUntil.current) {
        return;
      }
      let next: string | null = null;
      let offset: number | null = null;
      // Short final cards cannot reach the top margin. At the end of a
      // scrollable page, select the last section that actually rendered.
      const atEnd = window.scrollY > 0 && atPageEnd();
      for (const id of ids) {
        const el = document.getElementById(id);
        if (!el) {
          continue;
        }
        offset ??= sectionOffset(el);
        if (atEnd || !next || el.getBoundingClientRect().top <= offset + 1) {
          next = id;
        }
      }
      setActiveId(next);
    };

    // A new group replaces the right column. Align before its first paint,
    // then only correct for cards loading above the target (e.g. Your Focus).
    // Give control back to the reader on input, before an accordion can
    // resize the column or a scroll can coincide with a late load.
    const release = () => {
      anchor.current = null;
      clickLockUntil.current = 0;
    };
    let alignedY = window.scrollY;
    let alignedHeight: number | null = null;
    const align = () => {
      if (!anchor.current) {
        updateActive();
        return;
      }
      const first = alignedHeight === null;
      alignedHeight = content.clientHeight;
      const el = document.getElementById(anchor.current);
      if (!el) {
        // A feature flag can hide the destination. Start at the new
        // group's first card instead of retaining the old group's offset.
        // Keep observing in case the target itself is still loading.
        if (first) {
          const start = content.querySelector(".settings-section");
          start?.scrollIntoView({ behavior: "instant", block: "start" });
          alignedY = window.scrollY;
          updateActive();
        }
        return;
      }
      const section = el.id === "ai-timeouts" ? "developer" : el.id;
      setActiveId(section);
      if (nav) {
        revealLink(nav, section);
      }
      const margin = sectionOffset(el);
      const top = el.getBoundingClientRect().top;
      if (top < margin - 1 || (top > margin + 1 && !atPageEnd())) {
        el.scrollIntoView({ behavior: "instant", block: "start" });
      }
      alignedY = window.scrollY;
    };
    const observer = new ResizeObserver(align);
    const syncFromHash = () => {
      clickLockUntil.current = 0;
      const hash = window.location.hash.slice(1);
      const id = hash === "dev-options" ? "developer" : hash;
      const section = id === "ai-timeouts" ? "developer" : id;
      anchor.current = ids.includes(section) ? id : null;
      // The first resize notification runs before paint, after WebKit has
      // restored the previous scroll position on Back/Forward. Re-observe
      // on hash changes even if the column itself hasn't changed size.
      alignedHeight = null;
      observer.disconnect();
      observer.observe(content);
      // The footer can shorten the list a frame after the target appears.
      if (nav) {
        observer.observe(nav);
      }
    };
    const onScroll = () => {
      // WebKit can adjust scrollY as a card grows, before the resize
      // callback runs. That is still part of the same navigation.
      if (
        anchor.current &&
        (window.scrollY === alignedY || content.clientHeight !== alignedHeight)
      ) {
        return;
      }
      anchor.current = null;
      updateActive();
    };

    syncFromHash();
    const events = new AbortController();
    const { signal } = events;
    for (const type of ["pointerdown", "keydown", "wheel", "touchstart"]) {
      window.addEventListener(type, release, {
        capture: true,
        passive: true,
        signal,
      });
    }
    window.addEventListener("hashchange", syncFromHash, { signal });
    window.addEventListener("scroll", onScroll, { passive: true, signal });
    return () => {
      observer.disconnect();
      events.abort();
    };
  }, [currentGroup]);

  return (
    <aside
      aria-label={tSidebar("aria")}
      className="settings-sidebar"
      ref={sidebar}
    >
      <div className="settings-sidebar-inner">
        <div className="settings-sidebar-title">{tSidebar("title")}</div>
        <div style={{ padding: "0 4px 10px" }}>
          <input
            aria-label={tSidebar("filter_aria")}
            className="settings-input"
            onChange={(e) => setFilterQuery(e.target.value)}
            placeholder={tSidebar("filter_placeholder")}
            style={{ width: "100%", fontSize: 12, padding: "5px 8px" }}
            type="search"
            value={filterQuery}
          />
        </div>
        <nav className="settings-sidebar-nav">
          {visibleGroups.map((group) => (
            <div className="settings-sidebar-group" key={group.label}>
              <div className="settings-sidebar-group-label">
                {group.i18nGroupKey
                  ? tSidebar(group.i18nGroupKey)
                  : group.label}
              </div>
              {group.links.map((link) => (
                <SidebarLink
                  activeId={activeId}
                  currentGroup={currentGroup}
                  key={link.id}
                  link={link}
                  onSameGroupClick={handleClick}
                >
                  {/* The accessibility-profile entry renders the
                      figure-in-circle SVG so it picks up the same
                      vocabulary as every other accessibility surface in
                      the app (footer trigger, detail chip, focus modifier
                      chip). Every other link draws from the shared line
                      set, so the column reads as one icon family. */}
                  <span aria-hidden="true" className="settings-sidebar-icon">
                    {link.id === "accessibility-profile" ? (
                      <AccessibilityFigureGlyph size={16} />
                    ) : (
                      <Icon name={link.icon} size={16} />
                    )}
                  </span>
                  <span className="settings-sidebar-label">
                    {link.i18nKey ? tSections(link.i18nKey) : link.label}
                  </span>
                </SidebarLink>
              ))}
            </div>
          ))}
        </nav>
      </div>
    </aside>
  );
}

/**
 * One sidebar entry.
 *
 * Sections now live on four different routes, so an entry is either an
 * in-page jump or a navigation depending on where you currently are.
 * Same-group entries keep the original behaviour — preventDefault plus a
 * smooth scroll, which the scroll-spy relies on to hold its highlight —
 * while cross-group entries are real links so they prefetch, middle-click
 * and open-in-new-tab like any other.
 */
function SidebarLink({
  link,
  activeId,
  currentGroup,
  onSameGroupClick,
  children,
}: {
  link: SectionLink;
  activeId: string | null;
  currentGroup: SettingsGroup | null;
  onSameGroupClick: (
    event: React.MouseEvent<HTMLAnchorElement>,
    id: string
  ) => void;
  children: React.ReactNode;
}) {
  const className = `settings-sidebar-link${link.dangerZone ? " settings-sidebar-link-danger" : ""}${activeId === link.id ? " is-active" : ""}`;
  const group = groupForSection(link.id);

  // Keep the same anchor mounted as it becomes a local link. Replacing
  // Link with an <a> on navigation dropped keyboard focus onto the body.
  const local = !group || group === currentGroup;

  return (
    <Link
      aria-current={activeId === link.id ? "true" : undefined}
      className={className}
      href={local ? `#${link.id}` : `/dashboard/settings/${group}#${link.id}`}
      onClick={local ? (event) => onSameGroupClick(event, link.id) : undefined}
      prefetch={local ? false : null}
      scroll={false}
    >
      {children}
    </Link>
  );
}
