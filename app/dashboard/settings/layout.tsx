"use client";

import Link from "next/link";
import { useSelectedLayoutSegment } from "next/navigation";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import Nav from "../../components/Nav";
import RequireAppsGate from "../../components/RequireAppsGate";
import SettingsSidebar from "../../components/SettingsSidebar";
import { isSettingsGroup } from "../../components/settings/section-groups";

/**
 * Keep the apps check and the sidebar mounted while only the group changes.
 * Replacing them with the loading skeleton used to collapse the document,
 * reset the scroll position and discard the sidebar's filter on every click.
 */
export default function SettingsLayout({ children }: { children: ReactNode }) {
  const segment = useSelectedLayoutSegment();
  const t = useTranslations("settings");
  const group = segment && isSettingsGroup(segment) ? segment : null;
  const standalone = segment === "import-history";
  if (!(group || standalone)) {
    // The landing redirect and the other standalone editors own their chrome.
    return children;
  }

  return (
    <>
      <Nav />
      <RequireAppsGate>
        <div className="page-container">
          <div className="page-header">
            <div>
              {standalone && (
                <Link
                  aria-label={t("back_aria")}
                  className="page-header-back"
                  href="/dashboard/settings"
                >
                  {t("back_to_settings")}
                </Link>
              )}
              <h1 className="page-title">
                {standalone ? t("import_history_title") : t("page_title")}
              </h1>
              <p className="page-subtitle">
                {standalone ? t("import_history_subtitle") : t("page_subtitle")}
              </p>
            </div>
          </div>
          <div
            className={
              standalone
                ? "settings-layout settings-layout-standalone"
                : "settings-layout"
            }
          >
            {group && <SettingsSidebar currentGroup={group} />}
            {children}
          </div>
        </div>
      </RequireAppsGate>
    </>
  );
}
