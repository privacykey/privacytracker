import { expect, test } from "@playwright/test";

/**
 * E2E coverage for the notifications bell — DB row → badge count →
 * dropdown → auto-mark-as-read on open.
 *
 * Notifications are normally produced by the change-detection path
 * inside `lib/changelog.ts`, which only fires after the scraper sees
 * an actual diff against apps.apple.com. That round-trip can't be
 * mocked from a Playwright spec (server-side fetches are out of
 * reach), so we use the dev-mode seeding endpoint
 * `/api/dev/seed-notification` which calls `createNotification`
 * directly — same insert path the production code uses, just
 * triggered by an HTTP body instead of a real change diff.
 */

const sameOriginHeaders = {
  origin: process.env.PLAYWRIGHT_BASE_URL ?? "http://127.0.0.1:3000",
};

const browserFlow = process.env.CODEX_SANDBOX ? test.skip : test;

test.beforeEach(async ({ request }) => {
  const reset = await request.post("/api/reset", {
    headers: sameOriginHeaders,
  });
  await expect(reset).toBeOK();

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

  // Seed one canned app so the notification's app_id resolves to a
  // real row when the dropdown's notification item links into the
  // detail page (avoids a 404 from the link target). The notification
  // we'll seed below references this app.
  const seed = await request.post(
    "/api/dev/seed-sample-data?source=canned&limit=1",
    { headers: sameOriginHeaders }
  );
  await expect(seed).toBeOK();
});

browserFlow(
  "notifications bell: seed → badge shows 1 → opening clears the badge",
  async ({ page, request }) => {
    // Read back the seeded app id so the notification points at a real
    // row. /api/apps returns the rows flat (not wrapped in {apps: [...]});
    // we don't care which canned app it is — the first one is Instagram
    // by SAMPLE_APPS order.
    const appsRes = await request.get("/api/apps");
    await expect(appsRes).toBeOK();
    const apps = (await appsRes.json()) as Array<{ id: string; name: string }>;
    const firstApp = apps[0];
    expect(firstApp, "expected at least one seeded app").toBeDefined();

    // Seed a single notification via the dev endpoint.
    const seedNotif = await request.post("/api/dev/seed-notification", {
      headers: { ...sameOriginHeaders, "content-type": "application/json" },
      data: {
        appId: firstApp!.id,
        appName: firstApp!.name,
        changes: [
          {
            type: "category_added",
            description: `${firstApp!.name} now collects Health & Fitness data`,
          },
        ],
      },
    });
    await expect(seedNotif).toBeOK();

    // Land on the dashboard. The bell polls `/api/notifications` on
    // mount; the badge should reflect the unread row.
    await page.goto("/dashboard");

    const bell = page.locator(".notif-bell-btn");
    await expect(bell).toBeVisible();

    const badge = page.locator(".notif-badge");
    await expect(badge).toBeVisible();
    await expect(badge).toHaveText("1");

    // Click the bell — auto-mark-as-read POST fires (`{action:'mark_read'}`),
    // server flips read=1 across all rows, client setUnread(0) makes the
    // badge unmount.
    await bell.click();

    const dropdown = page.locator("#notif-dropdown");
    await expect(dropdown).toBeVisible();

    // The seeded notification's row appears inside the dropdown list.
    // We don't assert a specific class on the row — the bell's row
    // selectors vary by notification type — just look for the
    // change-summary text we seeded.
    await expect(dropdown).toContainText(/now collects Health & Fitness/);

    // Badge unmounts after auto-mark-as-read. The locator should
    // resolve to zero elements (not just invisible).
    await expect(badge).toHaveCount(0);
  }
);

browserFlow(
  "notifications bell: rows name their kind, and Clear all empties the list",
  async ({ page, request }) => {
    const appsRes = await request.get("/api/apps");
    await expect(appsRes).toBeOK();
    const apps = (await appsRes.json()) as Array<{ id: string; name: string }>;
    const firstApp = apps[0];
    expect(firstApp, "expected at least one seeded app").toBeDefined();

    const seedNotif = await request.post("/api/dev/seed-notification", {
      headers: { ...sameOriginHeaders, "content-type": "application/json" },
      data: {
        appId: firstApp!.id,
        appName: firstApp!.name,
        changes: [
          {
            type: "added",
            category: "privacy-label",
            description: `${firstApp!.name} now collects Location data`,
          },
        ],
      },
    });
    await expect(seedNotif).toBeOK();

    await page.goto("/dashboard");
    await page.locator(".notif-bell-btn").click();
    const dropdown = page.locator("#notif-dropdown");
    await expect(dropdown).toBeVisible();

    // A label-change row is labelled as one; an app update would say
    // "App update" here instead of counting itself as a change.
    await expect(dropdown.locator(".notif-item")).toHaveCount(1);
    await expect(dropdown.locator(".notif-kind")).toHaveText(/Privacy labels$/);

    // Clear all takes two clicks: the first names the count it is about
    // to delete, the second deletes.
    await dropdown.getByRole("button", { name: "Clear all" }).click();
    const confirm = dropdown.getByRole("button", {
      name: "Clear 1 notification?",
    });
    await expect(confirm).toBeVisible();
    await confirm.click();

    await expect(dropdown.locator(".notif-item")).toHaveCount(0);
    await expect(dropdown).toContainText("No changes detected yet");

    const listed = await request.get("/api/notifications");
    await expect(listed).toBeOK();
    const body = (await listed.json()) as {
      notifications: unknown[];
      unreadCount: number;
    };
    expect(body.notifications).toHaveLength(0);
    expect(body.unreadCount).toBe(0);
  }
);

browserFlow(
  "notifications bell: an app update is labelled and filtered apart from a privacy change",
  async ({ page, request }) => {
    const appsRes = await request.get("/api/apps");
    await expect(appsRes).toBeOK();
    const apps = (await appsRes.json()) as Array<{ id: string; name: string }>;
    const firstApp = apps[0];
    expect(firstApp, "expected at least one seeded app").toBeDefined();

    // App updates are off by default; the bell hides their rows until the
    // type is on.
    const prefs = await request.put("/api/notification-prefs", {
      headers: { ...sameOriginHeaders, "content-type": "application/json" },
      data: { prefs: { versionUpdates: true } },
    });
    await expect(prefs).toBeOK();

    for (const changes of [
      [
        {
          type: "added",
          category: "privacy-label",
          description: `${firstApp!.name} now collects Location data`,
        },
      ],
      [
        {
          type: "version_update",
          description: `${firstApp!.name} updated from v1.0 to v1.1.`,
          previousVersion: "1.0",
          currentVersion: "1.1",
        },
      ],
    ]) {
      const seeded = await request.post("/api/dev/seed-notification", {
        headers: { ...sameOriginHeaders, "content-type": "application/json" },
        data: { appId: firstApp!.id, appName: firstApp!.name, changes },
      });
      await expect(seeded).toBeOK();
    }

    await page.goto("/dashboard");
    await page.locator(".notif-bell-btn").click();
    const dropdown = page.locator("#notif-dropdown");
    await expect(dropdown.locator(".notif-item")).toHaveCount(2);

    const update = dropdown.locator(".notif-item.notif-group-app_updates");
    await expect(update.locator(".notif-kind")).toHaveText(/App update$/);
    await expect(update).toContainText("Updated from v1.0 to v1.1");
    await expect(update).not.toContainText("change detected");
    await expect(
      dropdown.locator(".notif-item.notif-group-privacy .notif-kind")
    ).toHaveText(/Privacy labels$/);

    const filter = dropdown.getByRole("group", {
      name: "Show notifications about",
    });
    await filter.getByRole("button", { name: /App updates/ }).click();
    await expect(dropdown.locator(".notif-item")).toHaveCount(1);
    await expect(dropdown.locator(".notif-kind")).toHaveText(/App update$/);

    await filter.getByRole("button", { name: /Privacy changes/ }).click();
    await expect(dropdown.locator(".notif-item")).toHaveCount(1);
    await expect(dropdown.locator(".notif-kind")).toHaveText(/Privacy labels$/);

    // Each visit starts on All: opening marks every row read, so a filter
    // kept from last time would hide rows the user never saw.
    await page.locator(".notif-bell-btn").click();
    await expect(dropdown).toBeHidden();
    await page.locator(".notif-bell-btn").click();
    await expect(dropdown.locator(".notif-item")).toHaveCount(2);
    await expect(filter.getByRole("button", { name: /^All/ })).toHaveAttribute(
      "aria-pressed",
      "true"
    );
  }
);
