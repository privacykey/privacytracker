"use client";

import dynamic from "next/dynamic";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";
import { type ReactNode, useEffect, useState } from "react";
import { useFlagBundle, useFlagBundleStatus } from "@/lib/use-flag-bundle";
import AboutModal from "./AboutModal";
import AccessibilityEntryButton from "./AccessibilityEntryButton";
import AccessibilityQuickToggles from "./AccessibilityQuickToggles";
import AdminTokenBridge from "./AdminTokenBridge";
import ClientDiagnosticsBoot from "./ClientDiagnosticsBoot";
import DeviceScopeProvider from "./DeviceScopeProvider";
import ExternalLinkBridge from "./ExternalLinkBridge";

// DevMenu (~2,100 LOC) is only mounted when the per-device opt-in is on, so
// load it lazily instead of shipping it on every route's initial bundle.
const DevMenu = dynamic(() => import("./DevMenu"), { ssr: false });

const DEV_MENU_KEY = "dev-menu-on";
let devMenuStatePromise: Promise<boolean> | null = null;

function readDevMenuApiOnce(): Promise<boolean> {
  if (!devMenuStatePromise) {
    devMenuStatePromise = fetch("/api/dev-menu-state")
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { enabled?: boolean } | null) => d?.enabled === true)
      .catch(() => false);
  }
  return devMenuStatePromise;
}

function DevMenuGate() {
  const [enabled, setEnabled] = useState(false);

  useEffect(() => {
    const readLocal = () => {
      try {
        return localStorage.getItem(DEV_MENU_KEY) === "true";
      } catch {
        return false;
      }
    };
    if (readLocal()) {
      setEnabled(true);
    } else {
      let live = true;
      void readDevMenuApiOnce().then((serverOn) => {
        if (live && serverOn) {
          try {
            localStorage.setItem(DEV_MENU_KEY, "true");
          } catch {
            /* private browsing */
          }
          setEnabled(true);
        }
      });
      // Keep listening for same-tab / cross-tab toggle even while off.
      const onStorage = (e: StorageEvent) => {
        if (e.key === DEV_MENU_KEY) {
          setEnabled(e.newValue === "true");
        }
      };
      const onSameTab = () => setEnabled(readLocal());
      window.addEventListener("storage", onStorage);
      window.addEventListener("dev-menu:changed", onSameTab);
      window.addEventListener("floating-flags:changed", onSameTab);
      return () => {
        live = false;
        window.removeEventListener("storage", onStorage);
        window.removeEventListener("dev-menu:changed", onSameTab);
        window.removeEventListener("floating-flags:changed", onSameTab);
      };
    }
    const onStorage = (e: StorageEvent) => {
      if (e.key === DEV_MENU_KEY) {
        setEnabled(e.newValue === "true");
      }
    };
    const onSameTab = () => setEnabled(readLocal());
    window.addEventListener("storage", onStorage);
    window.addEventListener("dev-menu:changed", onSameTab);
    window.addEventListener("floating-flags:changed", onSameTab);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("dev-menu:changed", onSameTab);
      window.removeEventListener("floating-flags:changed", onSameTab);
    };
  }, []);

  return enabled ? <DevMenu /> : null;
}

import FlagHighlightHandler from "./FlagHighlightHandler";
import FocusPreviewBanner from "./FocusPreviewBanner";
import { ImportQueueProvider } from "./ImportQueueProvider";
import KeyboardHint from "./KeyboardHint";
import KeyboardShortcuts from "./KeyboardShortcuts";
import { NavSkeleton, PageSkeleton, routeHasNav } from "./LoadingShell";
import LocaleProvider from "./LocaleProvider";
import MenuActionsBridge from "./MenuActionsBridge";
import NavigationHistoryTracker from "./NavigationHistoryTracker";
import NextDevIndicatorRepositioner from "./NextDevIndicatorRepositioner";
import NonLocalReadOnlyBanner from "./NonLocalReadOnlyBanner";
import { QueuedSearchProvider } from "./QueuedSearchProvider";
import RouteTitle from "./RouteTitle";
import SiteInfoHint from "./SiteInfoHint";
import { TaskCenterProvider } from "./TaskCenter";
import UpdateBanner from "./UpdateBanner";
import { UserTasksProvider } from "./UserTasksProvider";

/**
 * The app's chrome — providers, skip-link, footer widgets, overlays —
 * as a CLIENT component (Rust-core Phase 0, layout batch).
 *
 * This is what lets app/layout.tsx become static. The layout used to
 * make three per-request reads that forced every route dynamic:
 *   - headers() for the CSP nonce (gone: hash-based CSP needs none),
 *   - headers() for the login-page flag the proxy set (here it's
 *     `usePathname() === "/login"`, which is known at prerender time
 *     for the route being rendered and again at hydration — no header),
 *   - resolveFlagFromDb() ×7 for the global-surface flags (here they come
 *     from the shared client flag bundle).
 *
 * The login page gets a BARE tree — just the locale provider around the
 * form — so no dashboard provider starts polling private APIs from the
 * anonymous page (that was the point of the old header branch).
 *
 * Flags fail OPEN and the tree is held until they settle: the layout
 * defaulted every global flag to "on" when the resolver failed, and the
 * TaskCenterProvider seeds its polling from these props at mount, so it
 * must not mount with placeholders. While it is held, a neutral shell
 * paints instead of nothing (skip link, a nav skeleton on routes that
 * have a nav, and an `aria-busy` page skeleton; see LoadingShell.tsx),
 * and the device-scope read starts alongside the flag read.
 */

const CHROME_FLAG_KEYS = [
  "flag.global.keyboard_shortcuts",
  "flag.global.site_info_hint",
  "flag.global.about_modal",
  "flag.global.accessibility_toggles",
  "flag.taskcenter.polling",
  "flag.taskcenter.auto_dismiss",
  "flag.taskcenter.resume_cards",
] as const;

export default function AppChrome({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  return (
    <LocaleProvider>
      <RouteTitle />
      {pathname === "/login" ? children : <ChromeTree>{children}</ChromeTree>}
    </LocaleProvider>
  );
}

function ChromeTree({ children }: { children: ReactNode }) {
  const tFooter = useTranslations("footer");
  const tRegions = useTranslations("layout_regions");
  const pathname = usePathname();
  const bundle = useFlagBundle(CHROME_FLAG_KEYS);
  const { failedToLoad } = useFlagBundleStatus();
  const settled = Boolean(bundle || failedToLoad);
  const on = (key: (typeof CHROME_FLAG_KEYS)[number]) =>
    failedToLoad || !bundle ? true : bundle[key];

  return (
    <>
      {/* Banner landmark wraps the skip-link so no content sits outside
        a landmark region (axe "region" rule). */}
      <header aria-label={tFooter("skip_landmark")} className="app-banner">
        <a className="skip-link" href="#main-content">
          {tFooter("skip_to_content")}
        </a>
      </header>
      {/* Device scope sits ABOVE the page content and therefore above the
        Nav each page renders, which is what lets the picker and the
        surface it scopes read one shared value. It is mounted
        unconditionally rather than behind flag.nav.device_scope: the
        flag hides the *control*, and a hidden control must not also
        silently drop a scope the user already chose.

        It is also mounted ABOVE the flag hold, so its scope read runs
        alongside the flag bundle instead of after it. Every page loader
        waits for the scope before its own reads, so starting it late
        added a whole round trip to every page. */}
      <DeviceScopeProvider>
        {settled ? (
          <ChromeBody on={on}>{children}</ChromeBody>
        ) : (
          /* The bundle has not settled yet. Paint a neutral shell rather
             than nothing: the flag-gated chrome (and the page, whose
             providers seed from these flags at mount) still waits, but
             the user sees the page taking shape. The skeleton carries
             no flag-gated item, so nothing paints and then retracts. */
          <main className="app-main" id="main-content" tabIndex={-1}>
            {routeHasNav(pathname) && <NavSkeleton />}
            <PageSkeleton />
          </main>
        )}
      </DeviceScopeProvider>
      {/* Global overlay portals — dialogs that render outside the main
        landmark when open. The region wrapper keeps axe happy even
        when both overlays are flag-off. */}
      {settled && (
        <section aria-label={tRegions("global_overlays")}>
          {on("flag.global.keyboard_shortcuts") && <KeyboardShortcuts />}
          {on("flag.global.about_modal") && <AboutModal />}
        </section>
      )}
    </>
  );
}

/**
 * The providers, banners, page and footer widgets: everything that reads
 * the chrome flags at mount. Only rendered once the bundle has settled.
 */
function ChromeBody({
  children,
  on,
}: {
  children: ReactNode;
  on: (key: (typeof CHROME_FLAG_KEYS)[number]) => boolean;
}) {
  const pathname = usePathname();
  return (
    <TaskCenterProvider
      autoDismissEnabled={on("flag.taskcenter.auto_dismiss")}
      pollingEnabled={on("flag.taskcenter.polling")}
      resumeCardsEnabled={on("flag.taskcenter.resume_cards")}
    >
      <UserTasksProvider>
        <QueuedSearchProvider>
          <ImportQueueProvider>
            {/* Boots the client diagnostics module (long-task observer,
              fetch wrapper, import-event ring). Renders nothing —
              surface is read from the Diagnostics page. */}
            <ClientDiagnosticsBoot />
            {/* Path tracker. Writes pathname+search to sessionStorage on
              every navigation so downstream pages can render a "← Back
              to X" link (document.referrer alone is unreliable —
              Next's soft navigations don't update it). */}
            <NavigationHistoryTracker />
            <AdminTokenBridge />
            {/* Listens for menu-bar-driven events (Cmd+F search focus,
              Help → Copy Diagnostics). The actual menu items live
              in src-tauri/src/app_menu.rs; this component is the
              webview-side counterpart. */}
            <MenuActionsBridge />
            {/* Desktop only: hands external links to the system browser,
              which the webview cannot open itself. */}
            <ExternalLinkBridge />
            {/* Read-only notice — only renders when served from a
              non-local host without the admin-token cookie, i.e. when
              proxy.ts will 401 every write. */}
            <NonLocalReadOnlyBanner />
            {/* Focus preview banner — only renders when a preview is staged. */}
            <FocusPreviewBanner />
            {/* Update banner — polls /api/update-status; self-gated on
              cache state + user-dismissed flag. */}
            <UpdateBanner />
            {/* Cross-page flag-highlight handler — reads
              `?flag-highlight=<key>` and rings the gated element. */}
            <FlagHighlightHandler />
            <main className="app-main" id="main-content" tabIndex={-1}>
              {/* Pages without a nav (welcome, onboarding, help) have no
                drawer to hold the phone entry to the accessibility panel,
                so it sits above the content instead. CSS shows it only
                below 480px, where the panel's own button moves to the end
                of the page; the nav routes carry it in their drawer. */}
              {pathname !== "/" && !routeHasNav(pathname) && (
                <div className="a11y-top-entry">
                  <AccessibilityEntryButton
                    className="btn btn-secondary btn-sm a11y-top-entry-button"
                    testId="a11y-top-entry"
                  />
                </div>
              )}
              {children}
            </main>
            {/* Footer landmark (role="contentinfo") groups the bottom-
              right cluster (About, shortcuts, a11y) under one region.
              Widgets are flag-gated; the landmark always renders. */}
            <footer className="app-footer-landmark">
              {/* Dev menu — lazy-loaded only when dev-menu-on is enabled. */}
              <DevMenuGate />
              {/* Reposition the Next.js dev indicator above our cluster.
                Renders null in production. */}
              <NextDevIndicatorRepositioner />
              {on("flag.global.accessibility_toggles") && (
                <AccessibilityQuickToggles />
              )}
              {/* The site footer row: Privacy policy / Legal / Feedback on
                the left, the shortcut hint, label definitions and About on
                the right. In flow at the end of the page, so it never
                covers content. */}
              {(on("flag.global.keyboard_shortcuts") ||
                on("flag.global.site_info_hint")) && (
                <div className="site-footer">
                  {on("flag.global.site_info_hint") && <SiteInfoHint />}
                  {on("flag.global.keyboard_shortcuts") && <KeyboardHint />}
                </div>
              )}
            </footer>
          </ImportQueueProvider>
        </QueuedSearchProvider>
      </UserTasksProvider>
    </TaskCenterProvider>
  );
}
