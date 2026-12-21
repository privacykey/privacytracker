/**
 * Plain-language copy for a failed privacy-policy check on the History
 * timeline.
 *
 * Both backends store a failed fetch as an English description and the raw
 * error as its detail ("Privacy policy rescrape failed at example.com." /
 * "Blocked URL: host example.com did not resolve to a public address"),
 * which read like a security block and never translated. The timeline now
 * renders these rows from what the entry says instead, the way it already
 * renders Wayback attempts from their structured fields, so rows stored
 * before this change read the same way.
 *
 * The reason comes from the error message. The resolve gate's two refusals
 * (`assertResolvedHostAllowed` in lib/security.ts, `preflight` in
 * core/src/outbound.rs) say whether a host could not be looked up or points
 * to a private network; before they were split both said "did not resolve
 * to a public address", which is read here as unreachable, by far the more
 * likely cause.
 *
 * Pure and client-safe.
 */

import type { ChangeEntry } from "./changelog-types";
import { isPolicyEntry } from "./timeline-fold";

/** Why a policy check failed, as far as its stored message says. */
export type PolicyFailureReason =
  | "unreachable"
  | "private_address"
  | "timeout"
  | "other";

export interface PolicyFailureCopy {
  /**
   * The stored detail lines, for a reason the copy cannot put plainly: the
   * raw message is then the most useful thing to show.
   */
  details: string[];
  /** The host the description names, or null when it names none. */
  host: string | null;
  /** `failed`: the fetch itself failed. `unusable`: a page came back unusable. */
  kind: "failed" | "unusable";
  reason: PolicyFailureReason;
}

const FAILED = /^Privacy policy rescrape failed at (.+)\.$/;
const UNUSABLE = /^Privacy policy rescrape couldn't be used at (.+)\.$/;
/** `safeUrlLabel`'s fallback when the URL would not parse: not a host. */
const NO_HOST_LABEL = "Privacy Policy";

const UNREACHABLE =
  /^Could not resolve host \S+$|^Blocked URL: host \S+ did not resolve to a public address$|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|socket hang up|^fetch failed$/i;
const PRIVATE_ADDRESS = /^Blocked URL: host \S+ resolves to a private address$/;
const TIMEOUT = /timeout|timed out|ETIMEDOUT/i;
/** A server that answered: its status is the reason, whatever the URL says. */
const HTTP_STATUS = /\bHTTP \d{3}\b/;

export function classifyPolicyFailure(
  message: string | undefined
): PolicyFailureReason {
  const text = (message ?? "").trim();
  if (!text) {
    return "other";
  }
  if (PRIVATE_ADDRESS.test(text)) {
    return "private_address";
  }
  if (HTTP_STATUS.test(text)) {
    return "other";
  }
  if (UNREACHABLE.test(text)) {
    return "unreachable";
  }
  if (TIMEOUT.test(text)) {
    return "timeout";
  }
  return "other";
}

/** The event identifies the failure even if the description is unfamiliar. */
export function isPolicyFailure(
  entry: Pick<ChangeEntry, "category" | "type" | "policy_event">
): boolean {
  return isPolicyEntry(entry) && entry.policy_event === "error";
}

/**
 * The copy for `entry` when it records a failed policy check, else null
 * (any other entry renders as it always has).
 */
export function describePolicyFailure(
  entry: Pick<
    ChangeEntry,
    "category" | "type" | "policy_event" | "description" | "details"
  >
): PolicyFailureCopy | null {
  if (!isPolicyFailure(entry)) {
    return null;
  }
  const description = entry.description ?? "";
  const details = (entry.details ?? []).filter(
    (line) => typeof line === "string" && line.trim() !== ""
  );
  const unusable = UNUSABLE.exec(description);
  const failed = unusable ? null : FAILED.exec(description);
  const label = (unusable ?? failed)?.[1] ?? null;
  const host = label && label !== NO_HOST_LABEL ? label : null;
  if (unusable) {
    // A page came back but could not be used (too short, not text). Its
    // stored reason is specific already; only the headline changes.
    return { kind: "unusable", host, reason: "other", details };
  }
  return {
    kind: "failed",
    host,
    reason: classifyPolicyFailure(details[0]),
    details,
  };
}

/** Shared by History, the cross-app feed and the change review panel. */
export function formatPolicyFailure(
  entry: ChangeEntry,
  t: (key: string, values?: Record<string, string>) => string
): { title: string; details: string[] } | null {
  const failure = describePolicyFailure(entry);
  if (!failure) {
    return null;
  }
  const { host, kind, reason, details } = failure;
  if (kind === "unusable") {
    return {
      title: host
        ? t("policy_check_unusable_title", { host })
        : t("policy_check_unusable_title_no_host"),
      details,
    };
  }
  const title = host
    ? t("policy_check_failed_title", { host })
    : t("policy_check_failed_title_no_host");
  if (reason === "other") {
    return { title, details };
  }
  const reasonKeys = {
    unreachable: "policy_check_reason_unreachable",
    private_address: "policy_check_reason_private_address",
    timeout: "policy_check_reason_timeout",
  };
  return { title, details: [t(reasonKeys[reason])] };
}
