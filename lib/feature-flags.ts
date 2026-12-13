/**
 * Feature flag system — resolver + registry (server-safe; no React imports).
 * Companion to `lib/feature-flag-rules.ts` (rule tables).
 * Server: import `resolveFlag` here + `getResolverContextFromDb` from
 * `lib/feature-flags-server.ts`. Client: use `lib/use-flag-bundle.ts`,
 * which reads resolved values over `GET /api/feature-flags` — the
 * resolver context below is NEVER primed in the browser, so anything
 * resolving against it there gets hard defaults and nothing else.
 * See https://docs.privacytracker.privacykey.org/develop/feature-flags
 */

import {
  ACCESSIBILITY_RULES,
  AUDIENCE_RULES,
  type Audience,
  activeGoalsFrom,
  FLAG_DEPENDENCIES,
  type FlagKey,
  type FlagValue,
  type FocusState,
  GOAL_RULES,
  HARD_DEFAULTS,
  type Modifier,
  type PrimaryGoal,
  parentHidesDependents,
  TOUR_STEPS,
} from "./feature-flag-rules";

// ============================================================================
// Resolver context
// ============================================================================
// `FocusState` lives in `feature-flag-rules.ts`; reads come via
// `lib/feature-flag-storage.ts`'s `getActiveFocus()`.

export interface ResolverContext {
  focus: FocusState;
  /** Whether the kill-switch is currently OFF (skip rules, return HARD_DEFAULTS only) */
  killSwitchOff: boolean;
  /** Override row from feature_flag_overrides, keyed by flag_key. Quarantined rows are filtered out. */
  overrides: Map<FlagKey, FlagValue>;
  /** 'desktop' on Tauri builds, undefined on web. Forces flag.desktop.app_section on. */
  runtimeEnvironment?: "desktop";
}

// ============================================================================
// Resolver
// ============================================================================
// Synchronous; suitable for both server and client components. Cache is built
// once per ResolverContext and invalidated when context fields change.

export interface ResolverCache {
  context: ResolverContext;
  values: Map<FlagKey, FlagValue>;
}

let activeCache: ResolverCache | null = null;

/**
 * Resolve a single flag. Falls back to the cached context populated by
 * `setResolverContext()` when `ctx` is omitted.
 */
export function resolveFlag(key: FlagKey, ctx?: ResolverContext): FlagValue {
  const context = ctx ?? requireContext();

  // Kill-switch short-circuit — every flag becomes its hard default.
  if (context.killSwitchOff) {
    return HARD_DEFAULTS[key];
  }

  // Reuse cached value if context matches.
  if (
    activeCache &&
    activeCache.context.focus === context.focus &&
    activeCache.context.overrides === context.overrides &&
    activeCache.context.killSwitchOff === context.killSwitchOff &&
    activeCache.context.runtimeEnvironment === context.runtimeEnvironment
  ) {
    const cached = activeCache.values.get(key);
    if (cached !== undefined) {
      return cached;
    }
  } else {
    activeCache = { context, values: new Map() };
  }

  const value = computeFlag(key, context, undefined, activeCache.values);
  activeCache.values.set(key, value);
  return value;
}

/**
 * Resolve the FOCUS-ONLY value of a flag — what the audience/goal rules alone
 * yield, ignoring the user's own override of THIS key while keeping every other
 * override in place (so a dependency parent's override still applies). This is
 * the baseline a feature toggle compares against to decide whether flipping it
 * should WRITE an override (the desired value diverges from focus) or CLEAR one
 * (the desired value already matches focus). See FeatureToggleRow.tsx.
 */
export function resolveFocusBaseline(
  key: FlagKey,
  ctx: ResolverContext
): FlagValue {
  if (ctx.killSwitchOff) {
    return HARD_DEFAULTS[key];
  }
  // Fast path when this key has no override: identical to resolveFlag.
  if (!ctx.overrides.has(key)) {
    return resolveFlag(key, ctx);
  }
  // Reuse activeCache.values for dependency parent lookups without cloning
  // ctx.overrides or evicting the active cache.
  const memo =
    activeCache &&
    activeCache.context.focus === ctx.focus &&
    activeCache.context.overrides === ctx.overrides &&
    activeCache.context.killSwitchOff === ctx.killSwitchOff &&
    activeCache.context.runtimeEnvironment === ctx.runtimeEnvironment
      ? activeCache.values
      : undefined;
  return computeFlag(key, ctx, key, memo);
}

function computeFlag(
  key: FlagKey,
  ctx: ResolverContext,
  ignoreOverrideFor?: FlagKey,
  memo?: Map<FlagKey, FlagValue>
): FlagValue {
  if (ignoreOverrideFor !== key && memo) {
    const cached = memo.get(key);
    if (cached !== undefined) {
      return cached;
    }
  }

  // 1. Hard default.
  let value: FlagValue = HARD_DEFAULTS[key];

  // 2. Audience rule.
  const audienceRule = AUDIENCE_RULES[ctx.focus.audience][key];
  if (audienceRule !== undefined) {
    value = audienceRule;
  }

  // 3. Goal rules — apply each active goal in fixed order [monitor, cleanup, minimal].
  for (const goal of ["monitor", "cleanup", "minimal"] as const) {
    if (ctx.focus.goals.has(goal)) {
      const goalRule = GOAL_RULES[goal][key];
      if (goalRule !== undefined) {
        value = goalRule;
      }
    }
  }

  // 4. Accessibility modifier — wins locally even when minimal hides things.
  if (ctx.focus.goals.has("accessibility")) {
    const a11yRule = ACCESSIBILITY_RULES[key];
    if (a11yRule !== undefined) {
      value = a11yRule;
    }
  }

  // 5. Runtime environment override — force desktop-only affordances on
  //    when running in Tauri.
  if (
    key === "flag.desktop.app_section" &&
    ctx.runtimeEnvironment === "desktop"
  ) {
    value = "on";
  }
  if (
    key === "flag.onboarding.method.configurator" &&
    ctx.runtimeEnvironment === "desktop"
  ) {
    value = "on";
  }

  // 6. Dependency check — dependents collapse to 'off' when the parent is
  //    hidden: 'off', or, for a two-state parent, anything but 'on'. A
  //    tri-state parent at 'collapsed' is shown, so it doesn't count
  //    (`parentHidesDependents`). Runs BEFORE the user override so an
  //    explicit override of 'on' can break the chain (intentional
  //    power-user escape hatch).
  const parent = FLAG_DEPENDENCIES[key];
  if (parent) {
    const parentValue = computeFlag(parent, ctx, ignoreOverrideFor, memo); // recurse — DAG is enforced at registry time
    if (parentHidesDependents(parent, parentValue)) {
      value = "off";
    }
  }

  // 7. User override — absolute final word, overrides every layer including dependency.
  if (ignoreOverrideFor !== key) {
    const override = ctx.overrides.get(key);
    if (override !== undefined) {
      value = override;
    }
    if (memo) {
      memo.set(key, value);
    }
  }

  return value;
}

/**
 * Resolve focus state from the four `flag.focus.goal.*` keys + audience key.
 * Takes a `read` callback so callers can mock storage in tests.
 */
export function getFocusState(read: (key: string) => string): FocusState {
  const audience = (read("flag.focus.audience") || "self") as Audience;
  const goals = activeGoalsFrom({
    monitor: read("flag.focus.goal.monitor") === "true",
    cleanup: read("flag.focus.goal.cleanup") === "true",
    minimal: read("flag.focus.goal.minimal") === "true",
    accessibility: read("flag.focus.goal.accessibility") === "true",
  });
  const aiConfigured =
    read("ai_provider") !== "" && read("ai_provider") !== "disabled";
  return { audience, goals, aiConfigured };
}

/**
 * Build a full resolver context. Pass the result to `resolveFlag` to skip
 * the cache lookup indirection.
 */
export function getResolverContext(
  read: (key: string) => string,
  overrides: Map<FlagKey, FlagValue>
): ResolverContext {
  const focus = getFocusState(read);
  const killSwitchOff =
    (overrides.get("flag.devopts.feature_flag_system.enabled") ??
      HARD_DEFAULTS["flag.devopts.feature_flag_system.enabled"]) === "off";
  const runtimeEnvironment =
    read("runtime_environment") === "desktop" ? "desktop" : undefined;
  return { focus, overrides, killSwitchOff, runtimeEnvironment };
}

// Server-side context helper is in `lib/feature-flags-server.ts`.

function requireContext(): ResolverContext {
  if (!activeCache) {
    throw new Error(
      "resolveFlag called without a ResolverContext and no cached context exists. " +
        "Call setResolverContext() at app startup or pass ctx explicitly."
    );
  }
  return activeCache.context;
}

/**
 * Set the active resolver context. Invalidates the cache and notifies
 * subscribers. Called by the React provider at the top of the tree.
 */
export function setResolverContext(ctx: ResolverContext) {
  activeCache = { context: ctx, values: new Map() };
}

// ============================================================================
// enabledFor* helpers — direct audience/goal checks for components that
// branch on focus state without declaring a one-off flag.
// ============================================================================

export function enabledForAudience(
  audience: Audience,
  ctx?: ResolverContext
): boolean {
  const context = ctx ?? requireContext();
  return context.focus.audience === audience;
}

export function enabledForGoal(
  goal: PrimaryGoal | Modifier,
  ctx?: ResolverContext
): boolean {
  const context = ctx ?? requireContext();
  return context.focus.goals.has(goal);
}

// Client-side focus reads go through `GET /api/focus`; there is no
// `useFocus` hook (see the cache-accessor note above).

// ============================================================================
// Override mutators — in-memory cache mutation. Persistence to SQLite lives
// in `lib/feature-flag-storage.ts`.
// ============================================================================

/** Set (with `value`) or clear (with `undefined`) an override. */
export function setOverride(key: FlagKey, value: FlagValue | undefined) {
  if (!activeCache) {
    return;
  }
  const newOverrides = new Map(activeCache.context.overrides);
  if (value === undefined) {
    newOverrides.delete(key);
  } else {
    newOverrides.set(key, value);
  }
  setResolverContext({ ...activeCache.context, overrides: newOverrides });
}

/** Clear all overrides from the in-memory cache. */
export function resetAllOverrides() {
  if (!activeCache) {
    return;
  }
  setResolverContext({ ...activeCache.context, overrides: new Map() });
}

// ============================================================================
// Re-exports from rules — convenience for callers
// ============================================================================

export type { Audience, FlagKey, FlagValue, FocusState, Modifier, PrimaryGoal };
export { activeGoalsFrom, TOUR_STEPS };
