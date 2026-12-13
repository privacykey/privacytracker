"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  useFlagValuesWithDefaults,
  useResolvedFlag,
} from "../../lib/use-flag-bundle";
import AccessibilityFigureGlyph from "./AccessibilityFigureGlyph";
import { Icon, type IconName } from "./icons/Icon";
import { groupForSection, isSettingsGroup } from "./settings/section-groups";

/**
 * Sticky left-column navigation for the Settings page. Renders a list of
 * anchor links to each top-level section, grouped by the same buckets the
 * main column uses (You / Data sync / Privacy policies & AI / Admin), and
 * uses a scroll listener + IntersectionObserver to highlight whichever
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

export default function SettingsSidebar() {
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
  const flatLinks = useMemo(
    () => groups.flatMap((group) => group.links),
    [groups]
  );

  const [activeId, setActiveId] = useState<string>(flatLinks[0].id);
  // Click-driven focus: when the user clicks a link, suppress the observer
  // briefly so it doesn't flicker the active state to whichever section
  // happens to be highest on screen before the scroll completes.
  const clickLockUntil = useRef<number>(0);

  // Scroll-spy using IntersectionObserver. We pick the section whose top is
  // closest to — but still above — the nav bottom, which roughly matches
  // the reading position the user is actually looking at.
  useEffect(() => {
    const sections = flatLinks
      .map((link) => document.getElementById(link.id))
      .filter((el): el is HTMLElement => Boolean(el));
    if (sections.length === 0) {
      return;
    }

    // Track intersection ratios in a map keyed by id. The "active" section
    // is the lowest-indexed one whose top has scrolled past the nav line.
    const visibility = new Map<string, number>();

    const observer = new IntersectionObserver(
      (entries) => {
        if (Date.now() < clickLockUntil.current) {
          return;
        }
        for (const entry of entries) {
          visibility.set(entry.target.id, entry.intersectionRatio);
        }
        // Walk the section list in order; the last section whose top has
        // crossed into (or above) the observer zone wins.
        let next = flatLinks[0].id;
        for (const link of flatLinks) {
          const el = document.getElementById(link.id);
          if (!el) {
            continue;
          }
          const top = el.getBoundingClientRect().top;
          // 120 ≈ nav height (60) + a bit of breathing room so the active
          // row swaps just before the heading crosses the top.
          if (top - 120 <= 0) {
            next = link.id;
          }
        }
        setActiveId((prev) => (prev === next ? prev : next));
      },
      {
        threshold: Array.from({ length: 11 }, (_, i) => i / 10),
        rootMargin: "-64px 0px -55% 0px",
      }
    );

    sections.forEach((section) => {
      observer.observe(section);
    });

    let scrollRafId: number | null = null;
    const onScroll = () => {
      if (scrollRafId !== null || Date.now() < clickLockUntil.current) {
        return;
      }
      scrollRafId = requestAnimationFrame(() => {
        scrollRafId = null;
        if (Date.now() < clickLockUntil.current) {
          return;
        }
        let next = flatLinks[0].id;
        for (const link of flatLinks) {
          const el = document.getElementById(link.id);
          if (!el) {
            continue;
          }
          if (el.getBoundingClientRect().top - 120 <= 0) {
            next = link.id;
          }
        }
        setActiveId((prev) => (prev === next ? prev : next));
      });
    };
    window.addEventListener("scroll", onScroll, { passive: true });

    return () => {
      observer.disconnect();
      window.removeEventListener("scroll", onScroll);
      if (scrollRafId !== null) {
        cancelAnimationFrame(scrollRafId);
      }
    };
  }, [flatLinks]);

  // Which group route we are on, or null on the landing redirect. Drives
  // whether a sidebar entry scrolls within this page or navigates to
  // another one.
  const pathname = usePathname();
  const currentGroup = (() => {
    const last = pathname.split("/").filter(Boolean).pop() ?? "";
    return isSettingsGroup(last) ? last : null;
  })();

  const handleClick = useCallback(
    (event: React.MouseEvent<HTMLAnchorElement>, id: string) => {
      event.preventDefault();
      const el = document.getElementById(id);
      if (!el) {
        return;
      }
      setActiveId(id);
      clickLockUntil.current = Date.now() + 700;
      el.scrollIntoView({ behavior: "smooth", block: "start" });
      if (typeof window !== "undefined" && window.history) {
        window.history.replaceState(null, "", `#${id}`);
      }
    },
    []
  );

  // Honour the URL hash on first mount AND when it changes via a real
  // `hashchange` event. Because SettingsView loads several sections
  // asynchronously, a single rAF after mount can land before the page has
  // its final layout — so we re-run the scroll a couple of times at short
  // intervals to snap to the correct final offset.
  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }

    const validIds = new Set(flatLinks.map((link) => link.id));
    const scrollToHash = () => {
      const hash = window.location.hash.replace(/^#/, "");
      if (!hash) {
        return;
      }
      if (!validIds.has(hash)) {
        return;
      }
      const el = document.getElementById(hash);
      if (!el) {
        return;
      }
      setActiveId(hash);
      clickLockUntil.current = Date.now() + 700;
      el.scrollIntoView({ behavior: "auto", block: "start" });
    };

    const rafId = requestAnimationFrame(scrollToHash);
    const retries = [120, 320, 700].map((delay) =>
      window.setTimeout(scrollToHash, delay)
    );
    window.addEventListener("hashchange", scrollToHash);

    return () => {
      cancelAnimationFrame(rafId);
      retries.forEach((id) => {
        window.clearTimeout(id);
      });
      window.removeEventListener("hashchange", scrollToHash);
    };
  }, [flatLinks]);

  return (
    <aside aria-label={tSidebar("aria")} className="settings-sidebar">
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
  currentGroup: string | null;
  onSameGroupClick: (
    event: React.MouseEvent<HTMLAnchorElement>,
    id: string
  ) => void;
  children: React.ReactNode;
}) {
  const className = `settings-sidebar-link${link.dangerZone ? " settings-sidebar-link-danger" : ""}${activeId === link.id ? " is-active" : ""}`;
  const group = groupForSection(link.id);

  if (group && group !== currentGroup) {
    return (
      <Link
        className={className}
        href={`/dashboard/settings/${group}#${link.id}`}
      >
        {children}
      </Link>
    );
  }

  return (
    <a
      aria-current={activeId === link.id ? "true" : undefined}
      className={className}
      href={`#${link.id}`}
      onClick={(event) => onSameGroupClick(event, link.id)}
    >
      {children}
    </a>
  );
}
