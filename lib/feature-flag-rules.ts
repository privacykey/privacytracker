/**
 * Feature flag rules — v1
 *
 * Hand-authored rule tables that drive the feature-flag system described at
 * https://docs.privacytracker.privacykey.org/develop/feature-flags. Each flag has a hard default; some have
 * additional rules that activate based on the user's audience, goals, or
 * accessibility modifier.
 *
 * Resolution order (last layer wins):
 *   HARD_DEFAULTS[key]
 *   ← AUDIENCE_RULES[audience][key]
 *   ← GOAL_RULES[goal][key] for each active primary goal
 *   ← ACCESSIBILITY_RULES[key] (if goal.accessibility is on)
 *   ← user override (final word)
 *
 * Rules are sparse — most flags appear in zero or one table.
 *
 * To add a flag:
 *   1. Add its key to the FlagKey union below
 *   2. Add a HARD_DEFAULTS entry (mandatory)
 *   3. Add rules to the relevant tables only if its behaviour differs from default
 *
 * The companion file `lib/feature-flags.ts` (round 3) re-exports `FlagKey`
 * and provides the resolver itself.
 */

// ============================================================================
// Types
// ============================================================================

import {
  type FlagKey,
  type FlagValue,
  HARD_DEFAULTS,
} from "./feature-flag-defaults";

export { type FlagKey, type FlagValue, HARD_DEFAULTS };
export type Audience = "self" | "loved_one" | "guardian";
export type PrimaryGoal = "monitor" | "cleanup" | "minimal";
export type Modifier = "accessibility";

/**
 * Active focus state. Read from `app_settings` via the storage module.
 * `aiConfigured` is a derived flag (from `ai_provider`) used by tour-step
 * inclusion and a few rule conditions.
 */
export interface FocusState {
  aiConfigured: boolean;
  audience: Audience;
  goals: Set<PrimaryGoal | Modifier>;
}

// ============================================================================
// FlagKey — every registered flag. Deliberately no count here: the last
// one ("~204") sat stale for 20 keys. HARD_DEFAULTS is typed
// Record<FlagKey, FlagValue>, so union and defaults cannot drift from
// each other, and tests/app/feature-flag-wired.test.ts pins the set
// against actual consumers.
// ============================================================================

// ============================================================================
// AUDIENCE_RULES — moderate-weight overlay
// ============================================================================
//
// `self` is the baseline (no rules). `loved_one` elevates share/export. `guardian`
// trims power-user surfaces (carers rarely need them). `goal.cleanup` will
// re-enable some `guardian` hides — see GOAL_RULES.cleanup below.

export const AUDIENCE_RULES: Record<
  Audience,
  Partial<Record<FlagKey, FlagValue>>
> = {
  // ----- self: baseline, no overrides
  self: {},

  // ----- loved_one: recommender — elevate sharing, exporting, comparing
  loved_one: {
    "flag.appgrid.review_queue.enabled": "on",
    "flag.page.shortlist": "on",
    "flag.global.social_share": "on", // share modal — recommenders share findings
    "flag.shortlist.actions.print": "on", // print recommendations to hand over
    "flag.shortlist.actions.export": "on", // export to share
    "flag.settings.admin.export": "on", // CSV export elevated
    "flag.settings.admin.export.audit_bundle": "on", // audit bundle is THE recommender feature
    "flag.settings.admin.export.audit_pdf": "on", // deferred-to-v0.1.0 but flagged-on for that audience
    "flag.legal.audit_bundle_note": "on", // privacy-policy paragraph re bundle sharing
    "flag.page.compare": "on", // compare side-by-side recommendations
    "flag.detail.tabs.compare": "on", // compare tab in App Detail
    "flag.onboarding.method.import_audit_bundle": "on", // (for the loved_one's RECIPIENT — same flag covers both ends)
    "flag.detail.annotations_sidebar": "on", // recommender writes notes — sidebar expanded
    "flag.dashboard.annotation_banner": "on", // banner showing annotation count post-import
    "flag.appgrid.card.annotation_highlight": "on", // gold border on annotated cards
    "flag.notifications.quiet_hours": "on", // loved_one default 21:00-08:00 (window in app_settings)
    "flag.devopts.feature_flag_presets": "off", // not relevant for recommender workflow
  },

  // ----- guardian: carer — trim power-user surfaces by default
  guardian: {
    "flag.appgrid.review_queue.enabled": "on",
    "flag.dashboard.callout.guardian": "on",
    "flag.global.keyboard_shortcuts": "off", // carers rarely know keyboard shortcuts
    "flag.global.info_tooltips": "off", // less hover help needed in simpler workflow
    "flag.global.label_hints": "off", // animated label hints muted for carer workflow
    "flag.devopts.ai.debug_logging": "off", // diagnostic noise
    "flag.settings.ai.debug_logging": "off", // diagnostic noise (settings copy)
    "flag.settings.policies.wayback_import": "off", // archive deep-dive isn't a carer concern
    "flag.detail.timeline.wayback_import": "off", // ditto, on the per-app timeline
    "flag.desktop.app_section": "off", // hide desktop config even on Tauri
    "flag.devopts.visible": "off", // hide dev opts entirely (search still finds it — §5.8)
    "flag.page.compare": "off", // recipe/research feature not for daily safety check
    "flag.page.privacy_map": "off", // category-explorer is power-user terrain
    "flag.page.manual_apps": "off", // sideload tracking — niche for carers
    "flag.taskcenter.widget": "off", // background-job widget too technical
    "flag.notifications.resume.enabled": "off", // 'resumed after restart' is debug-y for carers
    "flag.detail.policy.safety_summary": "on", // NEW: 'is this safe for them?' summary pinned at top
    "flag.guardian.age_rating": "on", // child age band vs app age ratings
    "flag.dashboard.callout.age_rating": "on", // 'apps above the child's range' callout
    "flag.detail.policy.run_log_strip": "off", // diagnostic
    "flag.detail.policy.run_log_details": "off", // diagnostic
    "flag.detail.policy.chunk_notes": "off", // per-chunk debug
    "flag.detail.annotations_sidebar": "off", // not relevant for carer workflow
    "flag.dashboard.annotation_banner": "off", // ditto
    "flag.appgrid.card.annotation_highlight": "off", // ditto
    "flag.notifications.quiet_hours": "on", // guardian default 22:00-07:00 (window in app_settings)
    "flag.devopts.feature_flag_presets": "off", // not relevant for carer workflow
  },
};

// ============================================================================
// GOAL_RULES — primary goal overlays
// ============================================================================
//
// Multiple goal tiles can be active (e.g. monitor AND cleanup). Goals are
// applied in the order [monitor, cleanup, minimal] — minimal ("Keep it
// minimal") changes presentation alongside the selected goals;
// the order is fixed for determinism. `goal.accessibility` is a separate
// modifier — see ACCESSIBILITY_RULES below.

export const GOAL_RULES: Record<
  PrimaryGoal,
  Partial<Record<FlagKey, FlagValue>>
> = {
  // ----- monitor: tracking + comprehension (was "understand")
  monitor: {
    "flag.detail.policy.ai_summary": "on", // AI summaries are the comprehension lever
    "flag.detail.policy.lens_grid": "on", // lens cards expose policy stance
    "flag.detail.charts.category_trend": "on", // historical trends matter for tracking
    "flag.dashboard.callout.understand_only": "on", // 'new to privacy labels?' link (off when declutter ALSO on; see understand_declutter)
    "flag.notifications.bell": "on", // already on by default; explicit for clarity
    "flag.taskcenter.widget": "on", // already on by default; explicit
    "flag.detail.timeline.live_rows": "on", // explicit — tracking surface
    "flag.detail.timeline.wayback_rows": "on", // historical context for comprehension
    "flag.detail.labels.trust_card": "on", // how much weight to give a self-declared label
  },

  // ----- cleanup: action — remove worst offenders, re-enable some guardian hides (was "declutter")
  cleanup: {
    "flag.appgrid.review_queue.enabled": "on",
    "flag.page.shortlist": "on",
    "flag.dashboard.risk_section": "on", // already on; declutter emphasises (component reads goals)
    "flag.dashboard.callout.declutter": "on", // declutter-specific callout
    "flag.dashboard.callout.understand_only": "off", // suppress the understand-only callout when declutter is also on
    "flag.dashboard.callout.understand_declutter": "on", // combined-goals callout (the 'hygiene' case)
    // Decluttering means deciding which apps to remove based on what
    // they collect. Showing the privacy-profile setup step in onboarding
    // gives the user a way to define their tolerances up-front, which
    // then drives the mismatch flags the dashboard surfaces. The HARD_DEFAULTS
    // comment for `flag.onboarding.privacy_profile_setup` has long
    // promised this rule lives under declutter — it does now.
    "flag.onboarding.privacy_profile_setup": "on", // see HARD_DEFAULTS comment
    "flag.appgrid.card.risk_pill": "on", // risk visibility front-and-centre
    "flag.appgrid.card.profile_badge": "on", // mismatch visibility for delete decisions
    "flag.appgrid.card.risk_chips": "on", // breakdown chips
    "flag.appgrid.filter.risk_buttons": "on", // filter to the worst offenders
    "flag.appgrid.filter.profile_mismatch": "on", // mismatch filter
    "flag.dashboard.profile_mismatch_section": "on", // re-enable when guardian hid it
    "flag.detail.labels.profile_mismatch_badges": "on", // on App Detail too
    "flag.detail.policy.ai_summary": "on", // helps justify a delete
    "flag.detail.policy.lens_grid": "on", // see WHY an app is risky
    // Re-enable surfaces guardian would otherwise hide (per §4 'moderate re-enable')
    "flag.page.compare": "on", // declutterers compare to pick winners
    "flag.detail.tabs.compare": "on", // compare tab back on
  },

  // Minimal reduces dashboard density and diagnostic chrome, never goals,
  // notifications, review actions, comparison or the tools those goals enable.
  minimal: {
    "flag.global.info_tooltips": "off",
    "flag.global.label_hints": "off",
    "flag.devopts.visible": "off",
    "flag.detail.policy.run_log_strip": "off",
    "flag.detail.policy.run_log_details": "off",
    "flag.detail.policy.chunk_notes": "off",
    "flag.appgrid.card.risk_chips": "off",
    "flag.dashboard.activity_section": "off",
    "flag.dashboard.glance_section": "off",
    "flag.dashboard.risk_tier_legend": "off",
    "flag.detail.timeline.trigger_pills": "off",
    "flag.detail.timeline.version_chip": "off",
  },
};

// ============================================================================
// ACCESSIBILITY_RULES — modifier (combines with any primary goal)
// ============================================================================
//
// `goal.accessibility` wins LOCALLY when combined with `goal.minimal` —
// accessibility elevations override minimal's hides for these specific flags.

export const ACCESSIBILITY_RULES: Partial<Record<FlagKey, FlagValue>> = {
  "flag.detail.a11y.panel": "on", // expanded (was 'collapsed' by default)
  "flag.detail.a11y.preference_highlights": "on", // teal borders even under minimal
  "flag.appgrid.filter.accessibility": "on", // accessibility filter row visible
  "flag.onboarding.accessibility_profile_setup": "on", // auto-show onboarding a11y step
  "flag.notifications.types.accessibility_changes": "on", // turn on the a11y-changes notification type
  "flag.global.accessibility_toggles": "on", // floating quick-toggles panel (already on; explicit)
};

// ============================================================================
// FLAG_DEPENDENCIES — child auto-off when its parent is hidden
// ============================================================================
//
// If a parent is hidden (`parentHidesDependents` below), the dependent flag
// is treated as 'off' regardless of its own resolution. User overrides on
// the dependent flag still win — the dependency only suppresses defaults.
// Cycles are forbidden; the registry checks at startup.

/**
 * Tri-state flags are the ones whose hard default is 'collapsed': 'on'
 * shows the surface expanded, 'collapsed' shows it not expanded, 'off'
 * hides it. Clients read them raw (`!== "off"` to decide whether to
 * render). Every other flag is two-state, and clients read anything but
 * 'on' as off.
 */
export function isTriStateFlag(key: FlagKey): boolean {
  return HARD_DEFAULTS[key] === "collapsed";
}

/**
 * Whether a parent resolved to `value` turns its dependents 'off' (step 6
 * of `computeFlag`). It does exactly when the parent itself is hidden:
 * 'off' for a tri-state parent, anything but 'on' for a two-state one. A
 * 'collapsed' tri-state parent is on screen, so its dependents keep their
 * own value. `flag.detail.a11y.panel` and
 * `flag.detail.policy.run_log_strip` are the tri-state parents today;
 * under the old `!== "on"` test their dependents (the accessibility
 * preference highlights and the run log's full trace) were off for every
 * focus that left the parent at its 'collapsed' default.
 *
 * `core/src/server/flags.rs` (`parent_hides_dependents`) mirrors this.
 */
export function parentHidesDependents(
  parent: FlagKey,
  value: FlagValue
): boolean {
  return isTriStateFlag(parent) ? value === "off" : value !== "on";
}

export const FLAG_DEPENDENCIES: Partial<Record<FlagKey, FlagKey>> = {
  "flag.appgrid.actions.compare_mode": "flag.page.compare",
  // Timeline sub-flags depend on parent rows
  "flag.detail.timeline.wayback_toggle": "flag.detail.timeline.wayback_rows",
  "flag.detail.timeline.wayback_import": "flag.detail.timeline.wayback_rows",
  "flag.detail.timeline.matches_live_sync_badge":
    "flag.detail.timeline.wayback_rows",
  "flag.detail.timeline.policy_diff_toggle": "flag.detail.timeline.live_rows",
  "flag.detail.timeline.policy_preview_toggle":
    "flag.detail.timeline.live_rows",
  "flag.detail.timeline.trigger_pills": "flag.detail.timeline.live_rows",
  "flag.detail.timeline.version_chip": "flag.detail.timeline.live_rows",
  "flag.detail.timeline.review_snapshot_chips":
    "flag.detail.timeline.review_rows",

  // Policy tab sub-flags depend on the panel
  "flag.detail.policy.rescrape_button": "flag.detail.policy.panel",
  "flag.detail.policy.summarise_button": "flag.detail.policy.panel",
  "flag.detail.policy.rescrape_summarise_button": "flag.detail.policy.panel",
  "flag.detail.policy.preview_toggle": "flag.detail.policy.panel",
  "flag.detail.policy.run_log_strip": "flag.detail.policy.panel",
  "flag.detail.policy.run_log_details": "flag.detail.policy.run_log_strip",
  "flag.detail.policy.fallback_references": "flag.detail.policy.panel",
  "flag.detail.policy.wayback_backup_link": "flag.detail.policy.panel",
  "flag.detail.policy.source_policy_link": "flag.detail.policy.panel",
  "flag.detail.policy.recent_change_banner": "flag.detail.policy.panel",
  "flag.detail.policy.whats_new": "flag.detail.policy.panel",
  // AI summary sub-flags chain off ai_summary
  "flag.detail.policy.ai_summary_disclaimer": "flag.detail.policy.ai_summary",
  "flag.detail.policy.highlights": "flag.detail.policy.ai_summary",
  "flag.detail.policy.lens_grid": "flag.detail.policy.ai_summary",
  "flag.detail.policy.safety_summary": "flag.detail.policy.ai_summary",
  "flag.detail.policy.change_strip": "flag.detail.policy.ai_summary",
  "flag.detail.policy.chunk_notes": "flag.detail.policy.ai_summary",

  // Guardian age-rating: the dashboard callout chains off the master
  "flag.dashboard.callout.age_rating": "flag.guardian.age_rating",

  // A11y panel sub-flags
  "flag.detail.a11y.preference_highlights": "flag.detail.a11y.panel",

  // Review panel sub-flags
  "flag.detail.review.mark_reviewed": "flag.detail.review.panel",
  "flag.detail.review.dismiss": "flag.detail.review.panel",
  "flag.detail.review.snooze_menu": "flag.detail.review.panel",

  // Task center sub-flags
  "flag.taskcenter.auto_dismiss": "flag.taskcenter.widget",
  "flag.taskcenter.resume_cards": "flag.taskcenter.widget",
  "flag.taskcenter.polling": "flag.taskcenter.widget",

  // Notification bell sub-flags
  "flag.notifications.bell.polling": "flag.notifications.bell",

  // Review queue sub-flags chain off the master
  "flag.appgrid.review_queue.bulk_select": "flag.appgrid.review_queue.enabled",
  "flag.appgrid.review_queue.cfgutil_uninstall":
    "flag.appgrid.review_queue.enabled",

  // Stats viz depend on the page
  "flag.stats.viz.heatmap": "flag.page.stats",
  "flag.stats.viz.timeline": "flag.page.stats",
  "flag.stats.viz.radar": "flag.page.stats",
  "flag.stats.viz.sankey": "flag.page.stats",
  "flag.stats.viz.small_multiples": "flag.page.stats",
  "flag.stats.viz.compare": "flag.page.stats",
  "flag.stats.viz.category_bars": "flag.page.stats",
  "flag.stats.viz.accessibility_bars": "flag.page.stats",
  "flag.stats.recent_changes.filter": "flag.page.stats",
  "flag.stats.off_profile_card": "flag.page.stats",

  // Shortlist actions depend on the page
  "flag.shortlist.actions.remove": "flag.page.shortlist",
  "flag.shortlist.actions.preview": "flag.page.shortlist",
  "flag.shortlist.actions.share": "flag.page.shortlist",
  "flag.shortlist.actions.export": "flag.page.shortlist",
  "flag.shortlist.actions.print": "flag.page.shortlist",
  "flag.shortlist.actions.reset": "flag.page.shortlist",
  "flag.shortlist.actions.undo": "flag.page.shortlist",
  "flag.shortlist.detailed_view": "flag.page.shortlist",
  "flag.shortlist.live_badge_prefetch": "flag.page.shortlist",
  "flag.shortlist.profile_mismatch_pill": "flag.page.shortlist",
  "flag.shortlist.installed_grouping": "flag.page.shortlist",

  // Onboarding sub-method flags depend on choose_method
  "flag.onboarding.method.manual_entry": "flag.onboarding.step.choose_method",
  "flag.onboarding.method.file_upload": "flag.onboarding.step.choose_method",
  "flag.onboarding.method.configurator": "flag.onboarding.step.choose_method",
  "flag.onboarding.method.screenshot_ocr": "flag.onboarding.step.choose_method",
  "flag.onboarding.method.live_text_help": "flag.onboarding.step.choose_method",
  "flag.onboarding.method.restore_backup": "flag.onboarding.step.choose_method",
  "flag.onboarding.method.import_audit_bundle":
    "flag.onboarding.step.choose_method",

  // Goals picker sub-options depend on the picker
  "flag.onboarding.goals_picker.minimal_option": "flag.onboarding.goals_picker",
  "flag.onboarding.goals_picker.accessibility_modifier":
    "flag.onboarding.goals_picker",
  "flag.onboarding.audience_picker.skip": "flag.onboarding.audience_picker",

  // Confirm-step sub-toggle
  "flag.onboarding.confirm.hide_tracked_toggle":
    "flag.onboarding.step.confirm_matches",
  "flag.onboarding.import.rate_limit_handoff":
    "flag.onboarding.step.import_progress",
  "flag.onboarding.ai.summarize_on_import": "flag.onboarding.step.ai_summaries",
};

// ============================================================================
// TOUR_STEPS — goal-driven coachmark tour pool (react-joyride)
// ============================================================================
//
// Tour pulls from this pool on launch and includes only steps whose
// `includedWhen` predicate returns true for the user's current state. See
// https://docs.privacytracker.privacykey.org/develop/feature-flags.
//
// `i18nKey` resolves through next-intl with `{possessive}` interpolation so
// audience copy adapts ('your apps' / 'their apps' / 'your child's apps').

export interface TourStepDef {
  /** i18n key for the step body */
  i18nKey: string;
  id: string;
  /** Whether this step is included for the given state */
  includedWhen: (state: TourState) => boolean;
  /** CSS selector or react-joyride target */
  target: string;
}

export interface TourState {
  /** Whether the AI provider is configured (separate from `flag.settings.ai.enabled`) */
  aiConfigured: boolean;
  audience: Audience;
  goals: Set<PrimaryGoal | Modifier>;
}

const has = (state: TourState, goal: PrimaryGoal | Modifier) =>
  state.goals.has(goal);

export const TOUR_STEPS: TourStepDef[] = [
  {
    id: "task_list",
    target: '[data-tour="task-list"]',
    i18nKey: "tour.task_list",
    includedWhen: () => true, // tasks panel is the new entry point
  },
  {
    id: "focus_card",
    target: '[data-tour="focus-card"]',
    i18nKey: "tour.focus_card",
    includedWhen: () => true, // every audience sees this
  },
  {
    id: "app_card",
    target: '[data-tour="app-card-first"]',
    i18nKey: "tour.app_card",
    includedWhen: () => true, // every audience sees this
  },
  {
    id: "bell",
    target: '[data-tour="notification-bell"]',
    i18nKey: "tour.bell",
    includedWhen: (s) => has(s, "monitor"), // tracking surface
  },
  {
    id: "severity_pill",
    target: '[data-tour="severity-pill-first"]',
    i18nKey: "tour.severity_pill",
    includedWhen: (s) => has(s, "cleanup"), // declutter cares about risk
  },
  {
    id: "compare",
    target: '[data-tour="compare-button"]',
    i18nKey: "tour.compare",
    includedWhen: (s) => has(s, "cleanup"), // declutterers compare to pick winners
  },
  {
    id: "timeline",
    target: '[data-tour="timeline"]',
    i18nKey: "tour.timeline",
    includedWhen: (s) => has(s, "monitor"), // timeline = tracking
  },
  {
    id: "ai_summary",
    target: '[data-tour="ai-summary"]',
    i18nKey: "tour.ai_summary",
    includedWhen: (s) => has(s, "monitor") && s.aiConfigured, // only if user has an AI provider
  },
  {
    id: "a11y_filter",
    target: '[data-tour="accessibility-filter"]',
    i18nKey: "tour.a11y_filter",
    includedWhen: (s) => has(s, "accessibility"), // a11y modifier
  },
  {
    id: "resync",
    target: '[data-tour="resync-button"]',
    i18nKey: "tour.resync",
    includedWhen: () => true, // every audience sees this
  },
  {
    id: "export",
    target: '[data-tour="export-button"]',
    i18nKey: "tour.export",
    includedWhen: (s) => s.audience === "loved_one", // recommender-only step
  },
];

// ============================================================================
// Helpers (used by lib/feature-flags.ts in round 3)
// ============================================================================

/**
 * Compute the active goals as a Set, given the four focus boolean keys.
 * Caller is responsible for reading the keys from app_settings.
 */
export function activeGoalsFrom(input: {
  monitor: boolean;
  cleanup: boolean;
  minimal: boolean;
  accessibility: boolean;
}): Set<PrimaryGoal | Modifier> {
  const goals = new Set<PrimaryGoal | Modifier>();
  if (input.monitor) {
    goals.add("monitor");
  }
  if (input.cleanup) {
    goals.add("cleanup");
  }
  if (input.minimal) {
    goals.add("minimal");
  }
  if (input.accessibility) {
    goals.add("accessibility");
  }
  return goals;
}
