/**
 * A failed privacy-policy check renders in plain language on the History
 * timeline (lib/policy-event-copy.ts), from the entry as both backends
 * store it, so rows written before the change read the same way.
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyPolicyFailure,
  describePolicyFailure,
  formatPolicyFailure,
} from "../../lib/policy-event-copy";

function failed(detail: string, host = "service.vic.gov.au") {
  return {
    type: "policy" as const,
    category: "privacy-policy" as const,
    description: `Privacy policy rescrape failed at ${host}.`,
    details: [detail],
    policy_event: "error" as const,
  };
}

test("the resolve gate's messages map to their reasons", () => {
  assert.equal(
    classifyPolicyFailure("Could not resolve host service.vic.gov.au"),
    "unreachable"
  );
  assert.equal(
    classifyPolicyFailure(
      "Blocked URL: host intranet.example resolves to a private address"
    ),
    "private_address"
  );
  // The single message both cases used to share reads as unreachable.
  assert.equal(
    classifyPolicyFailure(
      "Blocked URL: host service.vic.gov.au did not resolve to a public address"
    ),
    "unreachable"
  );
  assert.equal(classifyPolicyFailure("fetch failed"), "unreachable");
  assert.equal(
    classifyPolicyFailure("The operation was aborted due to timeout"),
    "timeout"
  );
  assert.equal(classifyPolicyFailure("HTTP 404"), "other");
  // A server that answered is not unreachable, whatever its URL says.
  assert.equal(
    classifyPolicyFailure(
      "Wayback fetch failed (HTTP 404) for https://www.timeout.com/privacy"
    ),
    "other"
  );
  assert.equal(
    classifyPolicyFailure("HTTP 500 fetching https://enotfound.example/"),
    "other"
  );
  assert.equal(
    classifyPolicyFailure("Blocked URL: invalid_url — ftp://x"),
    "other"
  );
  assert.equal(classifyPolicyFailure(undefined), "other");
});

test("a failed fetch names its host and reason", () => {
  assert.deepEqual(
    describePolicyFailure(
      failed(
        "Blocked URL: host service.vic.gov.au did not resolve to a public address"
      )
    ),
    {
      kind: "failed",
      host: "service.vic.gov.au",
      reason: "unreachable",
      details: [
        "Blocked URL: host service.vic.gov.au did not resolve to a public address",
      ],
    }
  );
  // safeUrlLabel's fallback is not a host.
  assert.equal(
    describePolicyFailure(failed("HTTP 500", "Privacy Policy"))?.host,
    null
  );
});

test("unknown descriptions give a failed check no host but keep its reason", () => {
  for (const description of [
    "",
    "Policy lookup failed",
    "Privacy policy rescrape failed at .",
  ]) {
    assert.deepEqual(
      describePolicyFailure({ ...failed("fetch failed"), description }),
      {
        kind: "failed",
        host: null,
        reason: "unreachable",
        details: ["fetch failed"],
      }
    );
  }
});

test("type-only errors use the first nonblank reason even without a known description", () => {
  const entry = {
    type: "policy" as const,
    policy_event: "error" as const,
    description: "Policy lookup failed",
    details: ["  ", "fetch failed"],
  };
  assert.deepEqual(
    formatPolicyFailure(entry, (key) => key),
    {
      title: "policy_check_failed_title_no_host",
      details: ["policy_check_reason_unreachable"],
    }
  );
});

test("category-only errors preserve nonblank details for an unknown reason", () => {
  const entry = {
    ...failed("HTTP 404"),
    type: "modified" as const,
    description: "Policy lookup failed",
    details: ["  ", "HTTP 404", "", "Fetched via direct."],
  };
  assert.deepEqual(
    formatPolicyFailure(entry, (key) => key),
    {
      title: "policy_check_failed_title_no_host",
      details: ["HTTP 404", "Fetched via direct."],
    }
  );
  assert.deepEqual(
    formatPolicyFailure(failed("  "), (key) => key)?.details,
    []
  );
});

test("an unusable page keeps its stored reason", () => {
  const copy = describePolicyFailure({
    type: "policy",
    category: "privacy-policy",
    description: "Privacy policy rescrape couldn't be used at example.com.",
    details: ["Source rejected: too_short", "Fetched via direct."],
    policy_event: "error",
  });
  assert.equal(copy?.kind, "unusable");
  assert.equal(copy?.host, "example.com");
  assert.equal(copy?.reason, "other");
});

test("anything but a failed policy check renders as before", () => {
  for (const entry of [
    { ...failed("fetch failed"), policy_event: "first" as const },
    { ...failed("fetch failed"), policy_event: "changed" as const },
    {
      type: "policy" as const,
      policy_event: "same" as const,
      description: "Policy checked",
    },
    {
      type: "modified" as const,
      category: "accessibility" as const,
      policy_event: "error" as const,
      description: "Lookup failed",
    },
    {
      type: "added" as const,
      category: "privacy-label" as const,
      description: "Added",
      details: ["fetch failed"],
    },
  ]) {
    assert.equal(describePolicyFailure(entry), null);
  }
});
