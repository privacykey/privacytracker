/**
 * Lightweight vignette key registry. Imported synchronously by DataLabelHint
 * so pages that render hint triggers don't eagerly pull in all 56 SVG scene
 * components (~308 KB) until a user actually opens a popover.
 */

export type VignetteIdentifier =
  | "CONTACT_INFO"
  | "HEALTH_AND_FITNESS"
  | "FINANCIAL_INFO"
  | "LOCATION"
  | "SENSITIVE_INFO"
  | "CONTACTS"
  | "USER_CONTENT"
  | "BROWSING_HISTORY"
  | "SEARCH_HISTORY"
  | "IDENTIFIERS"
  | "PURCHASES"
  | "USAGE_DATA"
  | "DIAGNOSTICS"
  | "OTHER";

export type VignetteSeverity =
  | "DATA_USED_TO_TRACK_YOU"
  | "DATA_LINKED_TO_YOU"
  | "DATA_NOT_LINKED_TO_YOU";

const ALL_SEVERITIES = new Set<VignetteSeverity>([
  "DATA_USED_TO_TRACK_YOU",
  "DATA_LINKED_TO_YOU",
  "DATA_NOT_LINKED_TO_YOU",
]);

export const REGISTERED_CAPTIONS: Partial<
  Record<VignetteIdentifier, Set<VignetteSeverity>>
> = {
  CONTACT_INFO: ALL_SEVERITIES,
  HEALTH_AND_FITNESS: ALL_SEVERITIES,
  FINANCIAL_INFO: ALL_SEVERITIES,
  LOCATION: ALL_SEVERITIES,
  SENSITIVE_INFO: ALL_SEVERITIES,
  CONTACTS: ALL_SEVERITIES,
  USER_CONTENT: ALL_SEVERITIES,
  BROWSING_HISTORY: ALL_SEVERITIES,
  SEARCH_HISTORY: ALL_SEVERITIES,
  IDENTIFIERS: ALL_SEVERITIES,
  PURCHASES: ALL_SEVERITIES,
  USAGE_DATA: ALL_SEVERITIES,
  DIAGNOSTICS: ALL_SEVERITIES,
  OTHER: ALL_SEVERITIES,
};

export function isRegistered(identifier: string, severity: string): boolean {
  const set = REGISTERED_CAPTIONS[identifier as VignetteIdentifier];
  return set?.has(severity as VignetteSeverity) ?? false;
}
