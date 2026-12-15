/**
 * A policy URL the resolve gate refuses fails there: no browser retry and
 * no Wayback fallback, which would send the refused URL to archive.org.
 * The private-address message once contained "network", which the retry
 * classifier matches, and the fallback ran for every intranet host.
 */

import assert from "node:assert/strict";
import { promises as dnsPromises } from "node:dns";
import test from "node:test";
import {
  fetchPrivacyPolicySource,
  isRetryableFetchError,
} from "../../lib/privacy-policy";

test("the resolve gate's refusals are not retryable", () => {
  assert.equal(
    isRetryableFetchError(
      new Error(
        "Blocked URL: host intranet.example resolves to a private address"
      )
    ),
    false
  );
  assert.equal(
    isRetryableFetchError(new Error("Could not resolve host gone.example")),
    false
  );
  // The generic transport failures still are.
  assert.equal(isRetryableFetchError(new Error("fetch failed")), true);
});

test("a refused policy host makes no outbound request", async () => {
  const prevSkip =
    process.env.PRIVACYTRACKER_SKIP_DNS_REBINDING_CHECK_FOR_TESTS;
  process.env.PRIVACYTRACKER_SKIP_DNS_REBINDING_CHECK_FOR_TESTS = "0";
  const originalLookup = dnsPromises.lookup;
  const originalFetch = global.fetch;
  (dnsPromises as { lookup: unknown }).lookup = async (host: string) => {
    if (host === "intranet-policy.corp.example") {
      return [{ address: "10.0.0.5", family: 4 }];
    }
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), {
      code: "ENOTFOUND",
    });
  };
  const calls: string[] = [];
  global.fetch = (async (url: Parameters<typeof fetch>[0]) => {
    calls.push(String(url));
    return new Response('{"archived_snapshots":{}}', {
      headers: { "content-type": "application/json" },
      status: 200,
    });
  }) as typeof fetch;
  try {
    for (const [host, expected] of [
      [
        "intranet-policy.corp.example",
        /^Blocked URL: host intranet-policy\.corp\.example resolves to a private address$/,
      ],
      ["gone.example", /^Could not resolve host gone\.example$/],
    ] as const) {
      calls.length = 0;
      await assert.rejects(
        fetchPrivacyPolicySource(`https://${host}/secret/privacy`),
        { message: expected }
      );
      assert.deepEqual(calls, [], `${host} reached the network`);
    }
  } finally {
    global.fetch = originalFetch;
    (dnsPromises as { lookup: unknown }).lookup = originalLookup;
    process.env.PRIVACYTRACKER_SKIP_DNS_REBINDING_CHECK_FOR_TESTS = prevSkip;
  }
});
