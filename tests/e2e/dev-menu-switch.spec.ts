import {
  type APIRequestContext,
  expect,
  type Page,
  test,
} from "@playwright/test";

/**
 * The "Dev menu trigger" switch against the mount-time read of
 * `/api/dev-menu-state`.
 *
 * The opt-in is stored twice: in localStorage (`dev-menu-on`), which the
 * chrome reads synchronously, and on the server, so it survives a desktop
 * relaunch on another port (a new origin with empty localStorage). Two
 * components read the server copy once when they mount, `DevMenu` in the
 * chrome and `DevOptionsFeatureFlagPanel` in Settings, and each turns the
 * opt-in on when the reply says `enabled: true`.
 *
 * The bug this pins: that reply was applied whenever it arrived. A click
 * on the switch that landed first was undone by it, because the reply had
 * been read before the click's POST. The switch and localStorage went
 * back to on while the server held off. `a11y.spec.ts` ("Settings → Admin
 * has no blocking violations and its switches are named") failed on
 * exactly that in its cleanup, now and then, whenever the click beat the
 * reply.
 *
 * So the specs hold the reads with `page.route`, act, then release a
 * reply that says what the server held when the page loaded. Three
 * outcomes are checked each time, because the two readers fail
 * separately: the switch (the panel's read), and localStorage plus the
 * chrome's trigger button (`DevMenu`'s read, which never touches the
 * switch).
 *
 * The first spec pins the behaviour the read exists for, so the fix
 * cannot be "never apply the reply".
 */

const sameOriginHeaders = {
  origin: process.env.PLAYWRIGHT_BASE_URL ?? "http://127.0.0.1:3000",
};

// Skip the browser flow inside CODEX_SANDBOX runs, like every other spec
// in this directory.
const browserFlow = process.env.CODEX_SANDBOX ? test.skip : test;

const ADMIN_URL = "/dashboard/settings/admin";
const STATE_URL = "/api/dev-menu-state";
const STORAGE_KEY = "dev-menu-on";

async function setServerState(request: APIRequestContext, enabled: boolean) {
  const res = await request.post(STATE_URL, {
    headers: sameOriginHeaders,
    data: { enabled },
  });
  await expect(res).toBeOK();
}

async function serverState(request: APIRequestContext): Promise<boolean> {
  const res = await request.get(STATE_URL);
  await expect(res).toBeOK();
  return ((await res.json()) as { enabled: boolean }).enabled;
}

function devMenuSwitch(page: Page) {
  return page.getByRole("switch", { name: "Dev menu trigger" });
}

function devMenuTrigger(page: Page) {
  return page.getByRole("button", { name: "Open dev menu" });
}

function storedOptIn(page: Page): Promise<string | null> {
  return page.evaluate((key) => localStorage.getItem(key), STORAGE_KEY);
}

/**
 * Hold every read of the state the page makes. Once released, each is
 * answered `enabled: true`: what the server held when the page loaded,
 * and by then no longer true. Writes go through untouched.
 */
async function holdStateReads(page: Page) {
  let open!: () => void;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  let asked = 0;
  let answered = 0;
  await page.route(`**${STATE_URL}`, async (route) => {
    if (route.request().method() !== "GET") {
      await route.continue();
      return;
    }
    asked += 1;
    await gate;
    await route.fulfill({ json: { enabled: true } });
    answered += 1;
  });
  return {
    /** Both readers ask on mount: `DevMenu` and the panel. */
    async bothAsked() {
      await expect
        .poll(() => asked, {
          message:
            "DevMenu and the panel should each have read the state on mount",
        })
        .toBeGreaterThanOrEqual(2);
    },
    /**
     * Deliver the held replies and wait until the page has dealt with
     * them. Nothing marks "a reply was read and dropped", so the page
     * makes a round trip of its own afterwards: a request sent after the
     * replies were delivered is answered after them, and the timer lets
     * React commit whatever they set.
     */
    async release() {
      open();
      await expect.poll(() => answered).toBe(asked);
      await page.evaluate(async () => {
        await fetch("/api/health").then((res) => res.text());
        await new Promise((resolve) => {
          setTimeout(resolve, 50);
        });
      });
    },
  };
}

/** Click the switch and wait for its write to land on the server. */
async function clickSwitchAndWaitForWrite(page: Page) {
  const written = page.waitForResponse(
    (res) => res.url().endsWith(STATE_URL) && res.request().method() === "POST"
  );
  await devMenuSwitch(page).click();
  expect((await written).ok()).toBe(true);
}

test.beforeEach(async ({ request }) => {
  // Developer Options is hidden under the simple view, so pin a focus
  // that shows it.
  const focus = await request.post("/api/focus", {
    headers: sameOriginHeaders,
    data: {
      audience: "self",
      monitor: true,
      cleanup: true,
      minimal: false,
      accessibility: true,
    },
  });
  await expect(focus).toBeOK();

  // Settings forwards to onboarding while the install has no apps.
  const seed = await request.post(
    "/api/dev/seed-sample-data?source=canned&limit=1",
    { headers: sameOriginHeaders }
  );
  await expect(seed).toBeOK();

  await setServerState(request, true);
});

test.afterEach(async ({ request }) => {
  // The state is in the suite's shared database, and a fresh browser
  // context restores it from there: left on, every later spec would get
  // the dev menu's trigger in its chrome. Written only when a spec left
  // it on: the route allows 30 writes a minute.
  if (await serverState(request)) {
    await setServerState(request, false);
  }
});

browserFlow(
  "dev menu switch: an origin with nothing stored takes the server's opt-in",
  async ({ page }) => {
    // A new browser context has empty localStorage, which is what a
    // desktop relaunch on another port looks like.
    await page.goto(ADMIN_URL);

    await expect(devMenuSwitch(page)).toHaveAttribute("aria-checked", "true");
    await expect(devMenuTrigger(page)).toBeVisible();
    expect(await storedOptIn(page)).toBe("true");
  }
);

browserFlow(
  "dev menu switch: a click made before the mount-time read answers is not undone by it",
  async ({ page, request }) => {
    // First load: nothing held, the server's opt-in is restored and
    // stored. This is the state a11y.spec.ts cleans up from.
    await page.goto(ADMIN_URL);
    await expect(devMenuSwitch(page)).toHaveAttribute("aria-checked", "true");
    expect(await storedOptIn(page)).toBe("true");

    // Second load: the switch comes up on from localStorage while both
    // reads are still out.
    const reads = await holdStateReads(page);
    await page.reload();
    await expect(devMenuSwitch(page)).toHaveAttribute("aria-checked", "true");
    await reads.bothAsked();

    await clickSwitchAndWaitForWrite(page);
    await expect(devMenuSwitch(page)).toHaveAttribute("aria-checked", "false");
    // The server has the click, so the replies about to arrive are stale.
    expect(await serverState(request)).toBe(false);

    await reads.release();

    await expect(devMenuSwitch(page)).toHaveAttribute("aria-checked", "false");
    await expect(devMenuTrigger(page)).toHaveCount(0);
    expect(await storedOptIn(page)).toBeNull();
    expect(await serverState(request)).toBe(false);
  }
);

browserFlow(
  "dev menu switch: turning it off in one tab is not undone by another tab's pending read",
  async ({ page, request }) => {
    await page.goto(ADMIN_URL);
    await expect(devMenuSwitch(page)).toHaveAttribute("aria-checked", "true");
    expect(await storedOptIn(page)).toBe("true");

    // A second tab of the same origin, still loading.
    const loadingTab = await page.context().newPage();
    const reads = await holdStateReads(loadingTab);
    await loadingTab.goto(ADMIN_URL);
    await expect(devMenuSwitch(loadingTab)).toHaveAttribute(
      "aria-checked",
      "true"
    );
    await reads.bothAsked();

    // The click is in the first tab; the second hears of it through the
    // `storage` event.
    await clickSwitchAndWaitForWrite(page);
    await expect(devMenuSwitch(page)).toHaveAttribute("aria-checked", "false");
    await expect(devMenuSwitch(loadingTab)).toHaveAttribute(
      "aria-checked",
      "false"
    );

    await reads.release();

    // Applied, the stale reply would turn the second tab back on and
    // write localStorage, and that write would turn the first tab back on
    // as well.
    await expect(devMenuSwitch(loadingTab)).toHaveAttribute(
      "aria-checked",
      "false"
    );
    await expect(devMenuTrigger(loadingTab)).toHaveCount(0);
    expect(await storedOptIn(loadingTab)).toBeNull();
    await expect(devMenuSwitch(page)).toHaveAttribute("aria-checked", "false");
    await expect(devMenuTrigger(page)).toHaveCount(0);
    expect(await serverState(request)).toBe(false);
  }
);
