import path from "node:path";
import { expect, test } from "@playwright/test";
import Database from "better-sqlite3";

/**
 * E2E coverage for the app detail page (`/apps/[id]`). Verifies that a
 * freshly-seeded app renders its privacy labels, snapshot timeline,
 * and profile-mismatch indicators correctly.
 *
 * The spec uses `/api/dev/seed-sample-data?source=canned` to populate
 * the DB with the offline canned sample apps (Instagram, Spotify,
 * Gmail, Notes, Calendar, Weather). Canned mode is deterministic and
 * doesn't hit Apple's iTunes Search — perfect for E2E. The canned
 * fixture writes canonical privacy-type identifiers
 * (`DATA_USED_TO_TRACK_YOU` / `DATA_LINKED_TO_YOU` /
 * `DATA_NOT_LINKED_TO_YOU`) and canonical CATEGORY_META category keys
 * (`CONTACT_INFO`, `LOCATION`, …) so the profile-mismatch logic
 * (`TYPE_IDENTIFIER_TO_TIER` × `profile[categoryKey]`) joins correctly
 * and surfaces the same mismatch badges a real scraped app would.
 *
 * The Strict privacy profile is set first so that mismatch badges
 * surface on apps like Instagram (which collects identifiers, location,
 * and contact info as third-party tracking data).
 */

const sameOriginHeaders = {
  origin: process.env.PLAYWRIGHT_BASE_URL ?? "http://127.0.0.1:3000",
};

const browserFlow = process.env.CODEX_SANDBOX ? test.skip : test;

// Only the disposable DB owned by playwright.config.ts. No route writes a
// sync that found nothing without reaching the App Store, so the quiet
// rows the fold case needs are seeded straight into the table, on both
// backends (same approach as dashboard-review-continuity.spec.ts).
function fixtureDb() {
  return new Database(path.join(process.cwd(), ".playwright-data/privacy.db"));
}

interface SeedResult {
  id: string;
  name: string;
  source: "canned" | "live";
  status: "inserted" | "skipped" | "error";
}

test.beforeEach(async ({ request }) => {
  // Reset apps + settings so each spec starts from a known state.
  // The reset endpoint rate-limits at 3 per 10 minutes — fine for the
  // single-spec count in this file.
  const resetRes = await request.post("/api/reset", {
    headers: sameOriginHeaders,
  });
  await expect(resetRes).toBeOK();

  // Reset wipes app_settings, so set focus + the privacy profile AFTER
  // the reset. Strict guarantees plenty of mismatches against the
  // canned Instagram fixture.
  const focus = await request.post("/api/focus", {
    headers: sameOriginHeaders,
    data: {
      audience: "self",
      monitor: true,
      cleanup: false,
      minimal: false,
      accessibility: true,
    },
  });
  await expect(focus).toBeOK();

  // Use the Strict preset's tier map so the profile is unambiguous and
  // matches what the unit / E2E preset specs already assume. Sets every
  // category to its strictest tolerable tier so collected categories
  // light up as mismatches.
  const profile = await request.put("/api/privacy-profile", {
    headers: sameOriginHeaders,
    data: {
      profile: {
        CONTACT_INFO: "not_linked",
        HEALTH_AND_FITNESS: "not_collected",
        FINANCIAL_INFO: "not_linked",
        LOCATION: "not_collected",
        SENSITIVE_INFO: "not_collected",
        CONTACTS: "not_collected",
        USER_CONTENT: "not_linked",
        BROWSING_HISTORY: "not_collected",
        SEARCH_HISTORY: "not_linked",
        IDENTIFIERS: "not_linked",
        PURCHASES: "not_linked",
        USAGE_DATA: "not_linked",
        DIAGNOSTICS: "not_linked",
        OTHER: "not_collected",
      },
    },
  });
  await expect(profile).toBeOK();

  // Accessibility profile so the Accessibility tab renders the
  // preference key + per-row chips. voice_control is deliberately a
  // feature the canned Instagram fixture does NOT declare, so the
  // "required but missing" rendering is exercised too.
  const a11yProfile = await request.put("/api/accessibility-profile", {
    headers: sameOriginHeaders,
    data: {
      profile: {
        voiceover: "required",
        voice_control: "required",
        captions: "nice",
      },
    },
  });
  await expect(a11yProfile).toBeOK();
});

browserFlow(
  "app detail: seeded sample app renders hero, categories, timeline, and mismatch flags",
  async ({ page, request }) => {
    // Seed offline canned sample apps. Returns a list of SeedAppResult
    // objects we can pick from to choose a stable app to navigate to.
    const seedRes = await request.post(
      "/api/dev/seed-sample-data?source=canned",
      { headers: sameOriginHeaders }
    );
    await expect(seedRes).toBeOK();
    const seedBody = (await seedRes.json()) as {
      apps?: SeedResult[];
      results?: SeedResult[];
    };
    // The endpoint historically used `results` but newer revisions wrap
    // it as `apps`; handle both shapes so the spec doesn't break on a
    // shape rename in the seeding path.
    const seeded = seedBody.apps ?? seedBody.results ?? [];
    const instagram = seeded.find((s) => s.name === "Instagram");
    expect(
      instagram,
      "expected Instagram to land in the seeded apps"
    ).toBeDefined();
    expect(
      instagram?.id,
      "seed result must include the synthetic app id"
    ).toBeTruthy();

    await page.goto(`/apps/${instagram!.id}`);

    // Hero: app name h1.
    await expect(page.locator("h1.detail-hero-name")).toHaveText("Instagram");

    // Privacy labels: at least one category card per Instagram fixture
    // tier (tracking + linked + not-linked = three privacy_types). Each
    // privacy_type renders multiple category cards underneath; we only
    // assert at least one card exists rather than counting them, because
    // the canned fixture is allowed to evolve without breaking the spec.
    await expect(page.locator(".category-card").first()).toBeVisible();

    // At least one category should be flagged as a mismatch. Instagram
    // collects identifiers / location / contact info as third-party
    // tracking data; the Strict profile doesn't tolerate any of those at
    // 'tracking', so the mismatch badge MUST surface for at least one of
    // them. Asserting "at least one" rather than a specific category
    // means a fixture tweak (e.g. dropping a category from the canned
    // Instagram fixture) doesn't break the spec.
    await expect(page.locator(".category-card-mismatch").first()).toBeVisible();

    // ── Change review panel ──────────────────────────────────────────
    // The canned seed leaves changes_acknowledged_at at 0, so the
    // history rows' diffs surface as unacknowledged and the "What's
    // changed" panel must render, along with the hero badge that links
    // to it.
    await expect(page.locator("#what-changed")).toBeVisible();
    await expect(page.locator(".change-badge-link")).toBeVisible();
    await expect(page.locator(".change-review-event").first()).toBeVisible();

    // ── Privacy-type accordion toggle ────────────────────────────────
    // The header toggle is a real <button> carrying aria-expanded /
    // aria-controls (the PR #137 a11y contract, with the InfoTooltip as
    // a SIBLING rather than a nested control). Collapse and re-expand
    // the first section to pin that the button drives the panel. The
    // clicks are polled because this is the page's first interaction —
    // React may not have attached handlers yet on a cold server (same
    // `toPass` pattern as the onboarding specs).
    const firstToggle = page.locator(".inline-header-toggle").first();
    const bodiesBefore = await page.locator(".accordion-body").count();
    await expect(firstToggle).toHaveAttribute("aria-expanded", "true");
    await expect(async () => {
      await firstToggle.click();
      await expect(firstToggle).toHaveAttribute("aria-expanded", "false", {
        timeout: 500,
      });
    }).toPass({ timeout: 10_000 });
    await expect(page.locator(".accordion-body")).toHaveCount(bodiesBefore - 1);
    await expect(async () => {
      await firstToggle.click();
      await expect(firstToggle).toHaveAttribute("aria-expanded", "true", {
        timeout: 500,
      });
    }).toPass({ timeout: 10_000 });
    await expect(page.locator(".accordion-body")).toHaveCount(bodiesBefore);

    // ── Accessibility tab ────────────────────────────────────────────
    // The canned Instagram fixture declares 5 canonical features, so
    // the panel renders declared AND not-declared rows, and the saved
    // accessibility profile (see beforeEach) adds the preference key +
    // per-row chips — including voice_control as "required but not
    // declared". Tab activations are polled too (selecting a selected
    // tab is a no-op, so re-clicking is safe).
    await expect(async () => {
      await page.locator("#tab-accessibility").click();
      await expect(page.locator(".a11y-summary-card")).toBeVisible({
        timeout: 500,
      });
    }).toPass({ timeout: 10_000 });
    await expect(
      page.locator(".a11y-feature-row.is-declared").first()
    ).toBeVisible();
    await expect(
      page.locator(".a11y-feature-row.is-missing").first()
    ).toBeVisible();
    await expect(page.locator(".a11y-profile-key")).toBeVisible();
    await expect(
      page.locator(".a11y-feature-row.preference-missing").first()
    ).toBeVisible();

    // ── AI Policy tab ────────────────────────────────────────────────
    // The canned seed persists the fixture's hand-written summary as a
    // ready privacy_policy_analyses row, so the panel must render fully
    // populated: overview, highlights, the lens grid, the rating-shift
    // strip (previous summary flipped data_retention), and the
    // recent-change banner (two seeded policy versions, current one 9
    // days old — inside the default 90-day window).
    await expect(async () => {
      await page.locator("#tab-policy").click();
      await expect(page.locator(".policy-summary-overview")).toBeVisible({
        timeout: 500,
      });
    }).toPass({ timeout: 10_000 });
    await expect(page.locator(".policy-highlight-pill").first()).toBeVisible();
    await expect(page.locator(".policy-lens-card").first()).toBeVisible();
    await expect(page.locator(".policy-change-strip")).toBeVisible();
    await expect(page.locator(".policy-diff-alert")).toBeVisible();
    await expect(page.locator(".policy-ai-disclaimer")).toBeVisible();

    // Timeline lives behind the Changelog tab — click it to activate
    // the panel before asserting. The canned seed writes a baseline
    // snapshot plus 1–2 back-dated history rows, so at least one
    // .timeline-item should render once the tab is active.
    await expect(async () => {
      await page.locator("#tab-changelog").click();
      await expect(page.locator(".timeline-item").first()).toBeVisible({
        timeout: 500,
      });
    }).toPass({ timeout: 10_000 });

    // Keyboard navigation follows the visible tabs, wraps, and keeps
    // selection in sync with focus.
    const tablist = page.getByRole("tablist", { name: "App detail sections" });
    const tabs = tablist.getByRole("tab");
    await page.locator("#tab-changelog").focus();
    await page.keyboard.press("Home");
    await expect(page.locator("#tab-privacy")).toBeFocused();
    await expect(page.locator("#tab-privacy")).toHaveAttribute(
      "aria-selected",
      "true"
    );
    await page.keyboard.press("ArrowRight");
    await expect(page.locator("#tab-accessibility")).toBeFocused();
    await expect(page.locator("#tab-accessibility")).toHaveAttribute(
      "aria-selected",
      "true"
    );
    await page.keyboard.press("End");
    await expect(tabs.last()).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(tabs.first()).toBeFocused();
    await page.keyboard.press("ArrowLeft");
    await expect(tabs.last()).toBeFocused();

    // ── Provenance footer ────────────────────────────────────────────
    // Renders on every detail page — without an import-history row it
    // degrades to the "imported on <firstSeen>" line with a link into
    // Import History.
    await expect(page.locator(".app-detail-footer")).toBeVisible();
  }
);

browserFlow(
  "app detail: a run of quiet checks folds into one row that opens on click",
  async ({ page, request }) => {
    const seedRes = await request.post(
      "/api/dev/seed-sample-data?source=canned",
      { headers: sameOriginHeaders }
    );
    await expect(seedRes).toBeOK();
    const seedBody = (await seedRes.json()) as {
      apps?: SeedResult[];
      results?: SeedResult[];
    };
    const instagram = (seedBody.apps ?? seedBody.results ?? []).find(
      (s) => s.name === "Instagram"
    );
    expect(
      instagram?.id,
      "expected Instagram among the seeded apps"
    ).toBeTruthy();
    const appId = instagram!.id;

    // Newer than everything the seed wrote: a label change, then four quiet
    // checks above it (three scheduled syncs that found the labels as they
    // were and one failed policy fetch with no category or recognisable
    // description). The change row fences the run off
    // from the seed's own newest row, which is itself a quiet sync, so the
    // fold holds exactly these four whatever the canned fixture does. All
    // carry the newest snapshot so the rest of the page (since-install,
    // label trust) reads as before.
    const base = Date.now();
    const db = fixtureDb();
    try {
      const latest = db
        .prepare(
          "SELECT snapshot_json FROM privacy_snapshots WHERE app_id = ? ORDER BY scraped_at DESC LIMIT 1"
        )
        .get(appId) as { snapshot_json: string } | undefined;
      const snapshotJson = latest?.snapshot_json ?? "[]";
      const insert = db.prepare(
        "INSERT INTO privacy_snapshots(id,app_id,scraped_at,snapshot_json,changes_detected,changes_summary,source,triggered_by) VALUES (?,?,?,?,?,?,'live',?)"
      );
      insert.run(
        "fold-boundary-change",
        appId,
        base + 500,
        snapshotJson,
        1,
        JSON.stringify([
          {
            type: "added",
            category: "privacy-label",
            description: "Added Location under Data Used to Track You",
          },
          // A genuine label change can share a feed snapshot with a failed check.
          {
            type: "modified",
            category: "privacy-policy",
            policy_event: "error",
            description: "Policy lookup failed",
            details: ["  ", "HTTP 503", ""],
          },
        ]),
        "scheduled"
      );
      for (let i = 1; i <= 3; i += 1) {
        insert.run(
          `quiet-sync-${i}`,
          appId,
          base + i * 1000,
          snapshotJson,
          0,
          "[]",
          "scheduled"
        );
      }
      insert.run(
        "quiet-policy-error",
        appId,
        base + 4000,
        snapshotJson,
        0,
        JSON.stringify([
          {
            type: "policy",
            // The type alone identifies a policy check. An unfamiliar
            // description supplies no host, but the detail still has a reason.
            description: "Privacy policy rescrape failed",
            details: ["fetch failed"],
            policy_event: "error",
          },
        ]),
        null
      );
    } finally {
      db.close();
    }

    await page.goto(`/apps/${appId}`);
    await expect(page.locator("h1.detail-hero-name")).toHaveText("Instagram");
    // The review panel shows the real label change alongside the failure.
    // A failed check has no policy diff to open.
    const review = page
      .locator(".change-review-event")
      .filter({
        hasText: "Added Location under Data Used to Track You",
      })
      .filter({ hasText: "HTTP 503" });
    const failedCheck = review.locator(".change-review-item").filter({
      hasText: "Couldn't check the privacy policy.",
    });
    await expect(failedCheck.locator(".change-review-icon")).toHaveText("⚠");
    await expect(failedCheck.locator(".change-review-details")).toHaveText(
      "HTTP 503"
    );
    await expect(failedCheck.getByRole("button")).toHaveCount(0);

    await expect(async () => {
      await page.locator("#tab-changelog").click();
      await expect(page.locator(".timeline-fold")).toBeVisible({
        timeout: 500,
      });
    }).toPass({ timeout: 10_000 });

    // One fold for the four rows, red because a check failed. The label
    // change directly below it keeps its own card, as do the seed's rows.
    const fold = page.locator(".timeline-fold");
    await expect(fold).toHaveCount(1);
    await expect(fold).toHaveClass(/timeline-fold-failed/);
    await expect(fold).toHaveAttribute("data-fold-count", "4");
    await expect(
      page.locator(".timeline > .timeline-fold + .timeline-item")
    ).toHaveCount(1);
    await expect(
      page.locator(".timeline > .timeline-item").first()
    ).toBeVisible();

    // The control is a real button named by the summary (the chevron is
    // hidden from assistive tech), closed on arrival.
    const toggle = fold.getByRole("button", {
      name: /^Checked 4 times on .+, no change, 1 check failed$/,
    });
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(fold.locator(".timeline-item")).toHaveCount(0);

    // Opening it renders the four rows with their usual markup: the plain
    // dots the shape toggle restyles, and the failed policy fetch's card.
    await expect(async () => {
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-expanded", "true", {
        timeout: 500,
      });
    }).toPass({ timeout: 10_000 });
    await expect(fold.locator(".timeline-item")).toHaveCount(4);
    await expect(fold.locator(".timeline-dot.no-changes")).toHaveCount(4);
    await expect(
      fold.locator(".timeline-change-icon.policy-error")
    ).toHaveCount(1);

    await expect(
      fold.getByText("⚠ Privacy policy check failed", { exact: true })
    ).toBeVisible();
    await expect(
      fold.getByText("Couldn't check the privacy policy.", { exact: true })
    ).toBeVisible();
    await expect(
      fold.getByText(
        "The site couldn't be reached. We'll try again at the next sync."
      )
    ).toBeVisible();

    // And closes again.
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(fold.locator(".timeline-item")).toHaveCount(0);

    const mixedRow = page.locator(".timeline > .timeline-item").first();
    await expect(mixedRow.getByText("HTTP 503", { exact: true })).toBeVisible();

    await page.goto("/changelog");
    const failure = page.locator(".changelog-row").filter({
      hasText: "Couldn't check the privacy policy.",
    });
    await expect(failure.locator(".policy-error")).toBeVisible();
    await expect(failure.locator(".changelog-row-details li")).toHaveText([
      "HTTP 503",
    ]);
  }
);
