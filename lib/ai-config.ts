export const AI_PROVIDERS = [
  "disabled",
  "openai",
  "anthropic",
  "custom",
] as const;
export type AIProvider = (typeof AI_PROVIDERS)[number];

/**
 * Provider/model option entries carry both an English `label` / `desc`
 * fallback (kept for back-compat with surfaces that compose plain-text
 * strings server-side, like activity logs) and a `descKey` slot so the
 * settings UI can resolve a localised description via
 * `useTranslations('ai_options.<descKey>')`.
 *
 * Brand names ("OpenAI", "Anthropic", "GPT-6 Luna") stay in English in every
 * locale — they're proper nouns. Only the descriptive sentence varies
 * by locale. The "Disabled" provider label gets a localised fallback
 * via `provider_disabled_label` because it's a generic word, not a
 * brand.
 */
export const AI_PROVIDER_OPTIONS: {
  value: AIProvider;
  label: string;
  labelKey?: string;
  desc: string;
  descKey: string;
}[] = [
  {
    value: "disabled",
    label: "Disabled",
    labelKey: "provider_disabled_label",
    desc: "Do not generate AI privacy-policy summaries",
    descKey: "provider_disabled_desc",
  },
  {
    value: "openai",
    label: "OpenAI",
    desc: "Use OpenAI hosted models",
    descKey: "provider_openai_desc",
  },
  {
    value: "anthropic",
    label: "Anthropic",
    desc: "Use Claude models through Anthropic",
    descKey: "provider_anthropic_desc",
  },
  {
    value: "custom",
    label: "Own Model",
    labelKey: "provider_custom_label",
    desc: "Use Ollama or any OpenAI-compatible endpoint",
    descKey: "provider_custom_desc",
  },
];

// Model lists last reviewed 2026-12. Each list leads with the provider
// default. Hosted lists follow the providers' current families (OpenAI
// retires the GPT-4o / GPT-4.1 line on 2027-01-14; every Claude 3.x and
// Claude 4.0 model is already retired). The local list names Ollama tags
// small enough for a laptop. People can still type any model the endpoint
// serves, and Settings fetches the endpoint's own list when it can.
export const OPENAI_MODEL_OPTIONS = [
  {
    value: "gpt-6-luna",
    label: "GPT-6 Luna",
    desc: "Fastest and lowest cost",
    descKey: "openai_gpt_6_luna_desc",
  },
  {
    value: "gpt-6.1-terra",
    label: "GPT-6.1 Terra",
    desc: "Fast with stronger extraction",
    descKey: "openai_gpt_6_1_terra_desc",
  },
  {
    value: "gpt-6.2-sol",
    label: "GPT-6.2 Sol",
    desc: "Balanced quality and cost",
    descKey: "openai_gpt_6_2_sol_desc",
  },
  {
    value: "gpt-6.3-astra",
    label: "GPT-6.3 Astra",
    desc: "Strongest OpenAI model, highest cost",
    descKey: "openai_gpt_6_3_astra_desc",
  },
] as const;

export const ANTHROPIC_MODEL_OPTIONS = [
  {
    value: "claude-haiku-5-5",
    label: "Claude Haiku 5.5",
    desc: "Fastest and lowest cost",
    descKey: "anthropic_haiku_5_5_desc",
  },
  {
    value: "claude-sonnet-5-5",
    label: "Claude Sonnet 5.5",
    desc: "Balanced quality and speed",
    descKey: "anthropic_sonnet_5_5_desc",
  },
  {
    value: "claude-opus-5-5",
    label: "Claude Opus 5.5",
    desc: "Highest quality for long, dense policies",
    descKey: "anthropic_opus_5_5_desc",
  },
] as const;

export const CUSTOM_MODEL_OPTIONS = [
  {
    value: "gemma4:e4b",
    label: "gemma4:e4b",
    desc: "Recommended default, runs on most laptops",
    descKey: "custom_gemma4_e4b_desc",
  },
  {
    value: "qwen3.5:9b",
    label: "qwen3.5:9b",
    desc: "Strong summaries on 8 GB or more of GPU memory",
    descKey: "custom_qwen3_5_9b_desc",
  },
  {
    value: "gemma4:12b",
    label: "gemma4:12b",
    desc: "Higher quality, needs about 16 GB",
    descKey: "custom_gemma4_12b_desc",
  },
  {
    value: "ministral-3:8b",
    label: "ministral-3:8b",
    desc: "Compact Mistral model",
    descKey: "custom_ministral_3_8b_desc",
  },
  {
    value: "llama3.2:3b",
    label: "llama3.2:3b",
    desc: "Smallest option for low-memory machines",
    descKey: "custom_llama_3_2_3b_desc",
  },
  {
    value: "gpt-oss:20b",
    label: "gpt-oss:20b",
    desc: "Open-weight option for machines with more memory",
    descKey: "custom_gpt_oss_desc",
  },
] as const;

/**
 * Model ids a provider has retired (or shuts down within weeks), mapped to
 * the current model the provider names as the replacement. A retired id
 * answers 404, so a stored one can never be what the user wants; the
 * summariser and Settings read it as its successor. Only against the
 * provider's own API: a proxy or gateway may still serve the old id.
 * Mirrored by `upgrade_retired_model` in core/src/policy/ai.rs.
 */
// Maps, not object literals: a stored model of "constructor" or
// "__proto__" must miss, as it does in the Rust tables.
const RETIRED_OPENAI_MODELS: ReadonlyMap<string, string> = new Map(
  Object.entries({
    "gpt-4o": "gpt-6-luna",
    "gpt-4o-mini": "gpt-6-luna",
    "gpt-4.1": "gpt-6-luna",
    "gpt-4.1-mini": "gpt-6-luna",
    "gpt-4.1-nano": "gpt-6-luna",
    "gpt-5": "gpt-6.2-sol",
    "gpt-5-mini": "gpt-6.1-terra",
    "gpt-5-nano": "gpt-6-luna",
  })
);

const RETIRED_ANTHROPIC_MODELS: ReadonlyMap<string, string> = new Map(
  Object.entries({
    "claude-instant-1.2": "claude-haiku-5-5",
    "claude-2.0": "claude-opus-5-5",
    "claude-2.1": "claude-opus-5-5",
    "claude-3-haiku-20240307": "claude-haiku-5-5",
    "claude-3-5-haiku-latest": "claude-haiku-5-5",
    "claude-3-5-haiku-20241022": "claude-haiku-5-5",
    "claude-3-5-sonnet-latest": "claude-sonnet-5-5",
    "claude-3-5-sonnet-20240620": "claude-sonnet-5-5",
    "claude-3-5-sonnet-20241022": "claude-sonnet-5-5",
    "claude-3-7-sonnet-latest": "claude-sonnet-5-5",
    "claude-3-7-sonnet-20250219": "claude-sonnet-5-5",
    "claude-3-sonnet-20240229": "claude-sonnet-5-5",
    "claude-sonnet-4-0": "claude-sonnet-5-5",
    "claude-sonnet-4-20250514": "claude-sonnet-5-5",
    "claude-sonnet-4-5": "claude-sonnet-5-5",
    "claude-sonnet-4-5-20250929": "claude-sonnet-5-5",
    "claude-3-opus-latest": "claude-opus-5-5",
    "claude-3-opus-20240229": "claude-opus-5-5",
    "claude-opus-4-0": "claude-opus-5-5",
    "claude-opus-4-20250514": "claude-opus-5-5",
    "claude-opus-4-1": "claude-opus-5-5",
    "claude-opus-4-1-20250805": "claude-opus-5-5",
  })
);

const OFFICIAL_API_ROOTS = {
  openai: "https://api.openai.com",
  anthropic: "https://api.anthropic.com",
} as const;

/**
 * Whether a base URL is the provider's own API (an empty one means the
 * default, which is). Compared as text, the same way on both backends:
 * trimmed, lower-cased, trailing slashes and one `/v1` removed.
 */
export function isOfficialApiRoot(
  provider: "openai" | "anthropic",
  baseUrl: string | undefined
): boolean {
  const root = (baseUrl ?? "")
    .trim()
    .toLowerCase()
    .replace(/\/+$/, "")
    .replace(/\/v1$/, "");
  return root === "" || root === OFFICIAL_API_ROOTS[provider];
}

/** The model to call for a stored one: its successor when it is retired. */
export function upgradeRetiredModel(
  provider: AIProvider,
  model: string,
  baseUrl?: string
): string {
  if (provider !== "anthropic" && provider !== "openai") {
    return model;
  }
  if (!isOfficialApiRoot(provider, baseUrl)) {
    return model;
  }
  const table =
    provider === "anthropic" ? RETIRED_ANTHROPIC_MODELS : RETIRED_OPENAI_MODELS;
  return table.get(model.trim()) ?? model;
}

/**
 * The `output_config.effort` a Claude call sends: `medium` for the 5.x
 * family, which all accept it (Sonnet 5.5 would otherwise run at `high`),
 * and none for anything else, since Haiku 4.5 and older reject the field.
 * Mirrored by `anthropic_effort_for` in core/src/policy/ai.rs.
 */
export function anthropicEffortFor(model: string): "medium" | null {
  return /^claude-(?:opus|sonnet|haiku|fable|mythos)-5(?:[-.]|$)/.test(
    model.trim()
  )
    ? "medium"
    : null;
}

/**
 * The response schema as Anthropic's structured outputs accept it. They
 * reject numeric and string bounds and any array bound other than a
 * `minItems` of 0 or 1, so those keys are dropped; the prompt still states
 * the counts, and the summary normaliser enforces them. Mirrored by
 * `anthropic_output_schema` in core/src/policy/ai.rs.
 */
export function anthropicOutputSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) {
    return schema.map((item) => anthropicOutputSchema(item));
  }
  if (!schema || typeof schema !== "object") {
    return schema;
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (UNSUPPORTED_ANTHROPIC_SCHEMA_KEYS.has(key)) {
      continue;
    }
    if (key === "minItems" && !(value === 0 || value === 1)) {
      continue;
    }
    out[key] = SCHEMA_NAME_MAPS.has(key)
      ? anthropicSchemaMap(value)
      : anthropicOutputSchema(value);
  }
  return out;
}

/** Keys whose value maps names to schemas: the names are never keywords. */
const SCHEMA_NAME_MAPS = new Set(["properties", "$defs", "definitions"]);

function anthropicSchemaMap(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return anthropicOutputSchema(value);
  }
  const out: Record<string, unknown> = {};
  for (const [name, schema] of Object.entries(value)) {
    out[name] = anthropicOutputSchema(schema);
  }
  return out;
}

const UNSUPPORTED_ANTHROPIC_SCHEMA_KEYS = new Set([
  "maxItems",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minLength",
  "maxLength",
  "pattern",
]);

export function normalizeAiProvider(value: unknown): AIProvider {
  if (value === "ollama") {
    return "custom";
  }
  return AI_PROVIDERS.find((provider) => provider === value) ?? "disabled";
}

export function getAiModelOptions(provider: AIProvider) {
  if (provider === "openai") {
    return OPENAI_MODEL_OPTIONS;
  }
  if (provider === "anthropic") {
    return ANTHROPIC_MODEL_OPTIONS;
  }
  if (provider === "custom") {
    return CUSTOM_MODEL_OPTIONS;
  }
  return [];
}

export function resolveDefaultBaseUrl(provider: AIProvider): string {
  if (provider === "openai") {
    return "https://api.openai.com/v1";
  }
  if (provider === "anthropic") {
    return "https://api.anthropic.com";
  }
  if (provider === "custom") {
    return "http://127.0.0.1:11434";
  }
  return "";
}

/**
 * The base URL a provider call is made against: a scheme added when none
 * is given (`http` for a local endpoint, `https` otherwise), trailing
 * slashes removed, and `/v1` appended to a bare host for the two
 * OpenAI-compatible providers. Same rule as `normalizeBaseUrl` in
 * lib/privacy-policy.ts, which builds the runtime config from settings.
 */
export function normalizeAiBaseUrl(
  value: string,
  provider: Exclude<AIProvider, "disabled">
): string {
  const trimmed = value.trim();
  if (!trimmed) {
    return "";
  }

  const defaultProtocol = provider === "custom" ? "http" : "https";
  const withProtocol = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : `${defaultProtocol}://${trimmed}`;
  let normalized = withProtocol.replace(/\/+$/, "");

  if (
    (provider === "custom" || provider === "openai") &&
    shouldAppendOpenAiPath(normalized)
  ) {
    normalized = `${normalized}/v1`;
  }

  return normalized;
}

function shouldAppendOpenAiPath(baseUrl: string): boolean {
  if (/\/v1$/i.test(baseUrl)) {
    return false;
  }

  try {
    const parsed = new URL(baseUrl);
    return parsed.pathname === "/" || parsed.pathname === "";
  } catch {
    return false;
  }
}

// Models an earlier release used as a provider's default. A stored one is
// still the user's (loading keeps it), but when the user switches provider
// it is treated as the default it was, so it doesn't follow them across.
const FORMER_DEFAULT_MODELS: Readonly<Record<string, readonly string[]>> = {
  openai: ["gpt-4.1-mini"],
  anthropic: ["claude-3-5-haiku-latest"],
  custom: ["gemma3n:e4b"],
};

/** Whether a model is the provider's default, now or in an earlier release. */
export function isProviderDefaultModel(
  provider: AIProvider,
  model: string
): boolean {
  const trimmed = model.trim();
  if (provider === "disabled") {
    return false;
  }
  return (
    trimmed === resolveDefaultModel(provider) ||
    (Object.hasOwn(FORMER_DEFAULT_MODELS, provider) &&
      FORMER_DEFAULT_MODELS[provider].includes(trimmed))
  );
}

export function resolveDefaultModel(provider: AIProvider): string {
  if (provider === "openai") {
    return "gpt-6-luna";
  }
  if (provider === "anthropic") {
    return "claude-haiku-5-5";
  }
  // gemma4:e4b = Google's Gemma 4 at "Effective 4B" params. Small enough for
  // common laptop GPUs, strong enough to hold up through the chunk-merge step
  // that emits the full lens schema.
  if (provider === "custom") {
    return "gemma4:e4b";
  }
  return "";
}

export function providerRequiresApiKey(provider: AIProvider): boolean {
  return provider === "openai" || provider === "anthropic";
}

export function providerSupportsApiKey(provider: AIProvider): boolean {
  return provider !== "disabled";
}

export function providerUsesChatCompletions(
  provider: Exclude<AIProvider, "disabled">
): boolean {
  return provider === "openai" || provider === "custom";
}

export function providerLikelyNeedsChunking(
  provider: Exclude<AIProvider, "disabled">,
  model: string
): boolean {
  if (provider === "custom") {
    return true;
  }

  const lowered = model.toLowerCase();
  return /llama|mistral|ministral|qwen|phi|gemma|mixtral|gpt-oss/.test(lowered);
}

// ── Per-phase AI request timeouts ────────────────────────────────────────
// The original implementation hardcoded 90s for every AI call. In practice
// the chunk-merge call is both larger (all chunk notes concatenated) and
// heavier (it must emit the full final-summary schema with 8 lenses), so it
// was the one consistently blowing past 90s on local models. We now expose
// three knobs so power users on slow local hardware can raise the merge
// budget without affecting the faster phases.
export type AiTimeoutPhase = "direct" | "chunk" | "merge";

export const AI_TIMEOUT_PHASES: AiTimeoutPhase[] = ["direct", "chunk", "merge"];

export const AI_TIMEOUT_SETTING_KEYS: Record<AiTimeoutPhase, string> = {
  direct: "ai_timeout_direct_ms",
  chunk: "ai_timeout_chunk_ms",
  merge: "ai_timeout_merge_ms",
};

// Bounds are deliberately generous so operators can tune for very slow CPU
// inference setups without having to patch the code, while still blocking
// nonsense values (negative / infinite / wall-clock-hostile timeouts).
export const AI_TIMEOUT_MIN_MS = 10_000; // 10s
export const AI_TIMEOUT_MAX_MS = 15 * 60_000; // 15 min

/**
 * Default per-phase timeout. Hosted providers (OpenAI/Anthropic) are
 * typically sub-10s per call, so 90s is plenty and we keep the legacy
 * behaviour. Local/chunkable models need materially more headroom — and
 * the merge specifically needs ~2× a chunk since it emits more tokens.
 */
export function defaultAiTimeoutMs(
  provider: Exclude<AIProvider, "disabled">,
  model: string,
  phase: AiTimeoutPhase
): number {
  const slow = providerLikelyNeedsChunking(provider, model);
  if (!slow) {
    // Hosted-provider defaults. Match legacy behaviour for direct/chunk;
    // bump merge a little because even GPT-4.1 occasionally takes 60s+
    // generating all 8 lenses under strict schema mode.
    if (phase === "merge") {
      return 120_000;
    }
    return 90_000;
  }

  // Local / chunkable defaults.
  if (phase === "merge") {
    return 6 * 60_000; // 6 min
  }
  return 3 * 60_000; // 3 min
}

/**
 * Parse a stored setting string into a clamped ms value, or return the
 * appropriate default when the setting is missing / unparseable / out of
 * bounds. Keeps the call sites at the AI-call layer a single line.
 */
export function resolveAiTimeoutMs(
  rawSetting: string | null | undefined,
  provider: Exclude<AIProvider, "disabled">,
  model: string,
  phase: AiTimeoutPhase
): number {
  const fallback = defaultAiTimeoutMs(provider, model, phase);
  if (!rawSetting) {
    return fallback;
  }

  const parsed = Number(rawSetting);
  if (!Number.isFinite(parsed)) {
    return fallback;
  }

  const clamped = Math.min(
    AI_TIMEOUT_MAX_MS,
    Math.max(AI_TIMEOUT_MIN_MS, Math.floor(parsed))
  );
  return clamped;
}
