/**
 * Client-safe notification preferences. Defines the bell's notification
 * types, their default on/off state, defensive parsers shared by the API
 * route and settings view, and the bell's filter. No db/fs imports — safe
 * to import from client components.
 *
 * Storage (see app/api/notification-prefs/route.ts): `labelChanges` and
 * `policyUpdates` are the `flag.notifications.types.*` flags; the other
 * types are a JSON blob under `notification_prefs` in app_settings, shape
 * `{ [NotificationTypeKey]: boolean }`. Missing keys fall back to
 * DEFAULT_NOTIFICATION_PREFS so new types start with their default
 * without a migration.
 */

export const NOTIFICATION_TYPE_KEYS = [
  "labelChanges",
  "profileMismatch",
  "policyUpdates",
  "versionUpdates",
  "importCompleted",
  "manualAppsPrompt",
  "aiTimeout",
  "jobResumed",
  "parserFallthrough",
] as const;

export type NotificationTypeKey = (typeof NOTIFICATION_TYPE_KEYS)[number];

export interface NotificationTypeMeta {
  /** Default on/off when the user hasn't explicitly toggled the type. */
  defaultOn: boolean;
  description: string;
  /** Human-readable example shown as a hint in the settings view. */
  example: string;
  key: NotificationTypeKey;
  label: string;
}

export const NOTIFICATION_TYPE_META: Record<
  NotificationTypeKey,
  NotificationTypeMeta
> = {
  labelChanges: {
    key: "labelChanges",
    label: "App label changes",
    description:
      "When a tracked app adds, removes, or changes a privacy label on the App Store.",
    example:
      'e.g. "Instagram now collects Health & Fitness data (Linked to You)."',
    defaultOn: true,
  },
  profileMismatch: {
    key: "profileMismatch",
    label: "Privacy profile mismatches",
    description:
      "When a tracked app starts collecting data at a tier beyond what your privacy profile allows.",
    example: 'e.g. "TikTok just started exceeding your privacy profile."',
    defaultOn: true,
  },
  policyUpdates: {
    key: "policyUpdates",
    label: "Privacy policy updates",
    description:
      "When the developer\u2019s linked privacy policy text changes since the last sync. Off by default: a changed policy then stays on the app\u2019s History timeline without a review marker, bell notification or webhook post.",
    example:
      'e.g. "Spotify\u2019s privacy policy has been updated \u2014 new section on third-party sharing."',
    defaultOn: false,
  },
  versionUpdates: {
    key: "versionUpdates",
    label: "App version updates",
    description:
      "When Apple reports a new App Store version for a tracked app, useful for cross-referencing a release with a privacy-label change. Off by default: the new version still shows on the app\u2019s page and in the Activity log, and nothing reaches the bell, the badge or a webhook until you turn this on.",
    example:
      'e.g. "Instagram updated from v287.0 to v288.0 (released 14 Apr 2026)."',
    // An app update is not a privacy change, and the row read as one in the
    // bell, on the Dock badge and in the desktop toast. Gated where the row
    // is written (`versionUpdateNotificationsEnabled` in lib/notifications.ts),
    // so off means not recorded, not hidden.
    defaultOn: false,
  },
  importCompleted: {
    key: "importCompleted",
    label: "Import finished",
    description:
      "A one-shot confirmation each time a bulk import finishes, including partial/queued runs.",
    example: 'e.g. "Imported 42 of 50 from ios-apps.csv \u00b7 8 queued."',
    defaultOn: true,
  },
  manualAppsPrompt: {
    key: "manualAppsPrompt",
    label: "Unmatched import rows",
    description:
      "A 24h-debounced nudge after an import to review rows that didn\u2019t match an App Store listing (e.g. TestFlight or web clips).",
    example:
      'e.g. "3 rows didn\u2019t match the App Store \u2014 track them under Manual apps."',
    defaultOn: true,
  },
  aiTimeout: {
    key: "aiTimeout",
    label: "AI policy summary timeouts",
    description:
      "When an AI-powered privacy-policy summary call aborts because it exceeded the configured timeout.",
    example: 'e.g. "AI direct summary call aborted after 60s (limit: 60s)."',
    defaultOn: true,
  },
  jobResumed: {
    key: "jobResumed",
    label: "Background job resumed",
    description:
      // Read-side only: `flag.notifications.resume.enabled` is the
      // separate write-side gate that decides whether these rows exist.
      "When a bulk sync, Wayback import or policy sync is picked back up after the server restarted mid-run, or a lock left behind by one is cleared. Turning this off hides the card; the job still resumes.",
    example: 'e.g. "Wayback import resumed: 12 of 40 apps still to process."',
    defaultOn: true,
  },
  parserFallthrough: {
    key: "parserFallthrough",
    label: "Privacy-label parser warnings",
    description:
      "When the App Store page parser cannot read an app\u2019s privacy labels, usually because Apple changed the page format. Turning this off means no fresh label data lands and nothing says so.",
    example:
      'e.g. "Privacy labels couldn\u2019t be parsed for 3 apps in this batch."',
    defaultOn: true,
  },
};

/**
 * Synthetic `type` tags that mean "a background job was interrupted and
 * picked back up", or "a lock one left behind was cleared". One switch
 * covers all six because they are one idea to the user, and because the
 * write-side gate (`flag.notifications.resume.enabled`) groups them the
 * same way.
 */
const JOB_RESUME_TYPES: ReadonlySet<string> = new Set([
  "sync_resumed",
  "wayback_resumed",
  "policy_resumed",
  "sync_stale_cleared",
  "wayback_stale_cleared",
  "policy_stale_cleared",
]);

export type NotificationPrefs = Partial<Record<NotificationTypeKey, boolean>>;

/** Default preferences with every known type enabled. */
export const DEFAULT_NOTIFICATION_PREFS: Record<NotificationTypeKey, boolean> =
  NOTIFICATION_TYPE_KEYS.reduce(
    (acc, key) => {
      acc[key] = NOTIFICATION_TYPE_META[key].defaultOn;
      return acc;
    },
    {} as Record<NotificationTypeKey, boolean>
  );

const KEY_SET: Set<string> = new Set(NOTIFICATION_TYPE_KEYS);

/**
 * Defensive parse for settings pulled from app_settings. Unknown keys
 * and non-boolean values are dropped. Returns `{}` for unrecoverable
 * shapes; never throws.
 */
export function parseStoredPrefs(
  raw: string | null | undefined
): NotificationPrefs {
  if (!raw) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {};
  }

  const out: NotificationPrefs = {};
  for (const [key, value] of Object.entries(
    parsed as Record<string, unknown>
  )) {
    if (!KEY_SET.has(key)) {
      continue;
    }
    if (typeof value !== "boolean") {
      continue;
    }
    out[key as NotificationTypeKey] = value;
  }
  return out;
}

/** Keep only known keys + boolean values; drop the rest. */
export function sanitizePrefs(input: unknown): NotificationPrefs {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return {};
  }
  const out: NotificationPrefs = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (!KEY_SET.has(key)) {
      continue;
    }
    if (typeof value !== "boolean") {
      continue;
    }
    out[key as NotificationTypeKey] = value;
  }
  return out;
}

/**
 * Merge stored prefs with defaults so every known key has a concrete
 * boolean. Single source of truth for "is this notification type
 * currently enabled?" on both server and client.
 */
export function resolvePrefs(
  stored: NotificationPrefs | null | undefined
): Record<NotificationTypeKey, boolean> {
  const base = { ...DEFAULT_NOTIFICATION_PREFS };
  if (!stored) {
    return base;
  }
  for (const key of NOTIFICATION_TYPE_KEYS) {
    if (typeof stored[key] === "boolean") {
      base[key] = stored[key] as boolean;
    }
  }
  return base;
}

/**
 * Resolve a notification's type-key from the `change_summary` JSON payload.
 * Returns a NotificationTypeKey so callers can look up the user pref via
 * `resolvedPrefs[key]`. Synthetic types (ai_timeout, manual_apps_prompt,
 * etc.) are checked first; label-change payloads with a policy entry
 * classify as `policyUpdates`; everything else falls back to `labelChanges`.
 *
 * Every synthetic writer in lib/notifications.ts must have a branch here.
 * One without falls to `labelChanges` and is then hidden by a switch that
 * has nothing to do with it — the read-side half of the bug that left the
 * resume cards and the parser warning governed by label changes.
 */
export function classifyNotificationType(
  entries: Array<{ type?: string }> | null | undefined
): NotificationTypeKey {
  if (!entries || entries.length === 0) {
    return "labelChanges";
  }
  const firstType = entries[0]?.type;
  if (firstType === "ai_timeout") {
    return "aiTimeout";
  }
  if (firstType === "manual_apps_prompt") {
    return "manualAppsPrompt";
  }
  if (firstType === "import_completed") {
    return "importCompleted";
  }
  if (firstType === "profile_mismatch") {
    return "profileMismatch";
  }
  if (firstType === "version_update") {
    return "versionUpdates";
  }
  if (typeof firstType === "string" && JOB_RESUME_TYPES.has(firstType)) {
    return "jobResumed";
  }
  if (firstType === "parser_fallthrough") {
    return "parserFallthrough";
  }
  // Any policy entry → classify the whole notification as a policy update
  // (only affects the user's on/off toggle; bell still renders the full list).
  if (
    entries.some((e) => e?.type === "policy" || e?.type === "policy_summary")
  ) {
    return "policyUpdates";
  }
  return "labelChanges";
}

/**
 * What a bell row is about, for the pill on the row and for the sublines
 * that must not count an app update as "1 change detected". Finer than
 * `classifyNotificationType`, whose keys are the user's switches: a
 * label-change row is told apart from a policy or an accessibility one by
 * its entries' categories, and a row with no entries is a system notice.
 */
export type NotificationKind =
  | "version_update"
  | "age_rating"
  | "privacy_labels"
  | "privacy_policy"
  | "accessibility"
  | "profile_mismatch"
  | "import"
  | "unmatched"
  | "ai_timeout"
  | "job_resumed"
  | "parser_warning"
  | "system";

const SYNTHETIC_KINDS: ReadonlyMap<string, NotificationKind> = new Map([
  ["version_update", "version_update"],
  ["profile_mismatch", "profile_mismatch"],
  ["import_completed", "import"],
  ["manual_apps_prompt", "unmatched"],
  ["ai_timeout", "ai_timeout"],
  ["parser_fallthrough", "parser_warning"],
]);

export function describeNotificationKind(
  entries:
    | ReadonlyArray<{ category?: string; type?: string }>
    | null
    | undefined
): NotificationKind {
  if (!entries || entries.length === 0) {
    return "system";
  }
  const firstType = entries[0]?.type;
  if (typeof firstType === "string") {
    if (JOB_RESUME_TYPES.has(firstType)) {
      return "job_resumed";
    }
    const synthetic = SYNTHETIC_KINDS.get(firstType);
    if (synthetic) {
      return synthetic;
    }
  }
  if (
    entries.every(
      (e) =>
        e?.category === "privacy-policy" ||
        e?.type === "policy" ||
        e?.type === "policy_summary"
    )
  ) {
    return "privacy_policy";
  }
  if (entries.every((e) => e?.category === "accessibility")) {
    return "accessibility";
  }
  // An App Store age-rating change rides on the same diff as label changes
  // but says nothing about privacy, so a rating-only row is its own kind.
  if (entries.every((e) => e?.category === "age-rating")) {
    return "age_rating";
  }
  return "privacy_labels";
}

/**
 * The bell's per-type filter. Keeps the rows whose classified type is on
 * in `prefs` and counts the unread rows it keeps and hides, so the badge
 * follows the list. Hidden rows stay in the database, so turning a type
 * back on shows them again.
 */
export function filterNotificationsByPrefs<
  T extends {
    change_summary?: Array<{ type?: string }> | null;
    read: number;
  },
>(
  notifications: readonly T[],
  prefs: Record<NotificationTypeKey, boolean>
): { hiddenUnread: number; visible: T[]; visibleUnread: number } {
  const visible: T[] = [];
  let visibleUnread = 0;
  let hiddenUnread = 0;
  for (const n of notifications) {
    if (prefs[classifyNotificationType(n.change_summary ?? [])]) {
      visible.push(n);
      if (n.read === 0) {
        visibleUnread += 1;
      }
    } else if (n.read === 0) {
      hiddenUnread += 1;
    }
  }
  return { hiddenUnread, visible, visibleUnread };
}

/**
 * The three things a notification can be about, as the user thinks of
 * them. A privacy change is something an app now declares or does
 * differently; an app update is Apple shipping a new version, which says
 * nothing about privacy on its own; activity is this install's own work
 * (imports, background jobs, parser and AI warnings). Settings, the bell
 * and the Stats feed all group and filter by these, so an app update can
 * never sit in a list looking like a privacy change.
 */
export const NOTIFICATION_GROUP_KEYS = [
  "privacy",
  "app_updates",
  "activity",
] as const;

export type NotificationGroup = (typeof NOTIFICATION_GROUP_KEYS)[number];

export const NOTIFICATION_TYPE_GROUP: Record<
  NotificationTypeKey,
  NotificationGroup
> = {
  labelChanges: "privacy",
  profileMismatch: "privacy",
  policyUpdates: "privacy",
  versionUpdates: "app_updates",
  importCompleted: "activity",
  manualAppsPrompt: "activity",
  aiTimeout: "activity",
  jobResumed: "activity",
  parserFallthrough: "activity",
};

/**
 * Line icon per group (names from `app/components/icons/icon-paths.ts`),
 * always rendered beside a text label and decorative (`aria-hidden`), so a
 * group reads without relying on colour. Kept as plain names so this
 * module stays free of React.
 */
export const NOTIFICATION_GROUP_ICONS = {
  privacy: "shield",
  app_updates: "package",
  activity: "activity",
} as const satisfies Record<NotificationGroup, string>;

/** The switches in a group, in `NOTIFICATION_TYPE_KEYS` order. */
export function notificationTypesInGroup(
  group: NotificationGroup
): NotificationTypeKey[] {
  return NOTIFICATION_TYPE_KEYS.filter(
    (key) => NOTIFICATION_TYPE_GROUP[key] === group
  );
}

const KIND_GROUP: Record<NotificationKind, NotificationGroup> = {
  privacy_labels: "privacy",
  privacy_policy: "privacy",
  accessibility: "privacy",
  profile_mismatch: "privacy",
  version_update: "app_updates",
  // A store-listing change like a new version, not a privacy change. Its
  // switch is still `labelChanges` (`classifyNotificationType`), because
  // the rating rides on the label diff; only its grouping differs.
  age_rating: "app_updates",
  import: "activity",
  unmatched: "activity",
  ai_timeout: "activity",
  job_resumed: "activity",
  parser_warning: "activity",
  system: "activity",
};

/** Which group a bell / Recent Changes row belongs to. */
export function notificationKindGroup(
  kind: NotificationKind
): NotificationGroup {
  return KIND_GROUP[kind];
}

/**
 * Whole-set shortcuts for Settings → Notifications. Every preset names a
 * value for every type, so `matchNotificationPreset` can show which one is
 * active and any single edit reads as "Custom". `recommended` is the
 * shipped defaults by construction, so it can never drift from them.
 */
export const NOTIFICATION_PRESET_KEYS = [
  "recommended",
  "privacy_only",
  "privacy_and_updates",
  "everything",
] as const;

export type NotificationPresetKey = (typeof NOTIFICATION_PRESET_KEYS)[number];

function presetFromGroups(
  on: ReadonlySet<NotificationGroup>
): Record<NotificationTypeKey, boolean> {
  const out = {} as Record<NotificationTypeKey, boolean>;
  for (const key of NOTIFICATION_TYPE_KEYS) {
    out[key] = on.has(NOTIFICATION_TYPE_GROUP[key]);
  }
  return out;
}

export const NOTIFICATION_PRESETS: Record<
  NotificationPresetKey,
  Record<NotificationTypeKey, boolean>
> = {
  recommended: { ...DEFAULT_NOTIFICATION_PREFS },
  privacy_only: presetFromGroups(new Set(["privacy"])),
  privacy_and_updates: presetFromGroups(new Set(["privacy", "app_updates"])),
  everything: presetFromGroups(new Set(NOTIFICATION_GROUP_KEYS)),
};

/** The preset `prefs` equals exactly, or null for a custom mix. */
export function matchNotificationPreset(
  prefs: Record<NotificationTypeKey, boolean>
): NotificationPresetKey | null {
  for (const preset of NOTIFICATION_PRESET_KEYS) {
    const values = NOTIFICATION_PRESETS[preset];
    if (NOTIFICATION_TYPE_KEYS.every((key) => prefs[key] === values[key])) {
      return preset;
    }
  }
  return null;
}
