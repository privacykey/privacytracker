/**
 * The nav's Apps badge count.
 *
 * The badge used to take a different number from each page (the
 * dashboard's App Store-only triage total, the grid's total plus every
 * custom app, nothing at all elsewhere). It now reads one store whose
 * count is the grid's "N apps tracked" headline, so these pin that rule.
 * The store itself (lib/use-nav-app-count.ts) is client-only; the same
 * number on every page is pinned by tests/e2e/device-scope.spec.ts.
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  type DeviceScope,
  SCOPE_ALL,
  scopeIncludesManualApps,
  trackedAppCount,
} from "../../lib/device-scope";

const phoneOnly: DeviceScope = {
  v: 1,
  mode: "subset",
  deviceIds: ["phone"],
  includeUnattached: false,
};
const phoneAndUnattached: DeviceScope = {
  ...phoneOnly,
  includeUnattached: true,
};
const unattachedOnly: DeviceScope = {
  v: 1,
  mode: "subset",
  deviceIds: [],
  includeUnattached: true,
};

test("the unrestricted scope counts App Store and custom apps", () => {
  assert.equal(scopeIncludesManualApps(SCOPE_ALL), true);
  assert.equal(trackedAppCount(201, 5, SCOPE_ALL), 206);
});

test("a scope without the unattached bucket leaves custom apps out", () => {
  assert.equal(scopeIncludesManualApps(phoneOnly), false);
  assert.equal(trackedAppCount(12, 5, phoneOnly), 12);
});

test("a scope with the unattached bucket keeps custom apps", () => {
  assert.equal(trackedAppCount(12, 5, phoneAndUnattached), 17);
  assert.equal(trackedAppCount(0, 5, unattachedOnly), 5);
});
