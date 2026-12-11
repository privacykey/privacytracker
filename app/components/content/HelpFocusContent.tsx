"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import PurposeCardScene from "@/app/components/PurposeCardScene";

/**
 * /help/focus — explainer for the two-axis focus system.
 * Fully localized via `help_focus_page.*`.
 */

interface SidebarSection {
  id: string;
  labelKey: "what_is" | "audiences" | "goals" | "accessibility" | "tour";
}

const SIDEBAR_SECTIONS: SidebarSection[] = [
  { id: "what-is", labelKey: "what_is" },
  { id: "audiences", labelKey: "audiences" },
  { id: "goals", labelKey: "goals" },
  { id: "accessibility", labelKey: "accessibility" },
  { id: "tour", labelKey: "tour" },
];

export default function HelpFocusContent() {
  const t = useTranslations("help_focus_page");
  const tSec = useTranslations("help_focus_page.sections");
  const tBody = useTranslations("help_focus_page.body");
  const tPurpose = useTranslations("focus_purpose");
  const tAnim = useTranslations("focus_purpose.animation");
  const sceneProps = {
    deleteLabel: tAnim("cleanup.delete"),
    helpDetail: tAnim("help.detail"),
    helpTitle: tAnim("help.title"),
    monitorChangeText: tAnim("monitor.change", {
      app: "ShoeDrop",
      label: tAnim("labels.location"),
    }),
    monitorTitle: tAnim("monitor.title"),
  };
  return (
    <div className="legal-page">
      <header className="legal-page-hero">
        <Link className="priv-back-link" href="/dashboard">
          {t("back_to_dashboard")}
        </Link>
        <p className="priv-eyebrow">{t("eyebrow")}</p>
        <h1 className="legal-page-title">{t("title")}</h1>
        <p className="legal-page-sub">
          {t.rich("subtitle", {
            strong: (chunks) => <strong>{chunks}</strong>,
          })}
        </p>
      </header>

      <div className="legal-layout">
        <aside aria-label={t("sidebar_aria")} className="legal-sidebar">
          <p className="legal-sidebar-title">{t("sidebar_jump")}</p>
          <ul className="legal-sidebar-list">
            {SIDEBAR_SECTIONS.map((s) => (
              <li key={s.id}>
                <a className="legal-sidebar-link" href={`#${s.id}`}>
                  <span>{tSec(s.labelKey)}</span>
                </a>
              </li>
            ))}
          </ul>
        </aside>

        <div className="legal-content">
          <section
            aria-labelledby="what-is-heading"
            className="legal-license-group"
            id="what-is"
          >
            <header className="legal-license-head">
              <h2 className="legal-license-name" id="what-is-heading">
                {tSec("what_is")}
              </h2>
              <p className="legal-license-blurb">{tBody("what_is_blurb")}</p>
            </header>
            <p>
              {tBody.rich("what_is_p1", {
                link: (chunks) => (
                  <Link href="/dashboard/settings/you#focus">{chunks}</Link>
                ),
              })}
            </p>
            <p>
              {tBody.rich("what_is_p2", {
                link: (chunks) => (
                  <Link href="/dashboard/settings/admin#feature-flags">
                    {chunks}
                  </Link>
                ),
              })}
            </p>
          </section>

          <section
            aria-labelledby="audiences-heading"
            className="legal-license-group"
            id="audiences"
          >
            <header className="legal-license-head">
              <h2 className="legal-license-name" id="audiences-heading">
                {tSec("audiences")}
              </h2>
              <p className="legal-license-blurb">{tBody("audiences_blurb")}</p>
            </header>
            <ul className="legal-bullets">
              <li>
                {tBody.rich("audience_self", {
                  strong: (chunks) => <strong>{chunks}</strong>,
                })}
              </li>
              <li>
                {tBody.rich("audience_loved_one", {
                  strong: (chunks) => <strong>{chunks}</strong>,
                })}
              </li>
              <li>
                {tBody.rich("audience_guardian", {
                  strong: (chunks) => <strong>{chunks}</strong>,
                })}
              </li>
            </ul>
          </section>

          <section
            aria-labelledby="goals-heading"
            className="legal-license-group"
            id="goals"
          >
            <header className="legal-license-head">
              <h2 className="legal-license-name" id="goals-heading">
                {tSec("goals")}
              </h2>
              <p className="legal-license-blurb">{tBody("goals_blurb")}</p>
            </header>
            <div className="help-focus-scenes">
              {(["monitor", "cleanup", "help"] as const).map((p) => (
                <figure className="help-focus-scene" key={p}>
                  <PurposeCardScene {...sceneProps} purpose={p} />
                  <figcaption>{tPurpose(`primary.${p}.title`)}</figcaption>
                </figure>
              ))}
            </div>
            <p>
              {tBody.rich("goals_intro", {
                strong: (chunks) => <strong>{chunks}</strong>,
                em: (chunks) => <em>{chunks}</em>,
                link: (chunks) => <a href="#audiences">{chunks}</a>,
              })}
            </p>
            <ul className="legal-bullets">
              <li>
                {tBody.rich("goal_monitor", {
                  strong: (chunks) => <strong>{chunks}</strong>,
                })}
              </li>
              <li>
                {tBody.rich("goal_cleanup", {
                  strong: (chunks) => <strong>{chunks}</strong>,
                })}
              </li>
              <li>
                {tBody.rich("goal_minimal", {
                  strong: (chunks) => <strong>{chunks}</strong>,
                })}
              </li>
            </ul>
          </section>

          <section
            aria-labelledby="accessibility-heading"
            className="legal-license-group"
            id="accessibility"
          >
            <header className="legal-license-head">
              <h2 className="legal-license-name" id="accessibility-heading">
                {tSec("accessibility")}
              </h2>
              <p className="legal-license-blurb">
                {tBody("accessibility_blurb")}
              </p>
            </header>
            <p>
              {tBody.rich("accessibility_p1", {
                strong: (chunks) => <strong>{chunks}</strong>,
              })}
            </p>
          </section>

          <section
            aria-labelledby="tour-heading"
            className="legal-license-group"
            id="tour"
          >
            <header className="legal-license-head">
              <h2 className="legal-license-name" id="tour-heading">
                {tSec("tour")}
              </h2>
              <p className="legal-license-blurb">{tBody("tour_blurb")}</p>
            </header>
            <p>
              <Link className="welcome-link" href="/dashboard?tour=1">
                {tBody("tour_replay_cta")}
              </Link>
            </p>
          </section>
        </div>
      </div>
    </div>
  );
}
