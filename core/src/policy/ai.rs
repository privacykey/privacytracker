//! Phase 5, batch 3a: `lib/ai-config.ts` — the providers, their default
//! endpoints and models, which of them need a policy cut into chunks, and
//! the per-phase request timeouts — with the base-URL rules
//! `getAiRuntimeConfig` applies to what Settings stored.
use crate::jsnum::js_to_number;
use crate::jsstr::js_trim;
use serde_json::Value;

/// `normalizeAiProvider`: `ollama` is the custom provider, and anything
/// unknown is disabled.
pub fn normalize_ai_provider(value: &str) -> &'static str {
    match value {
        "openai" => "openai",
        "anthropic" => "anthropic",
        "custom" | "ollama" => "custom",
        _ => "disabled",
    }
}

/// `resolveDefaultBaseUrl`.
pub fn resolve_default_base_url(provider: &str) -> &'static str {
    match provider {
        "openai" => "https://api.openai.com/v1",
        "anthropic" => "https://api.anthropic.com",
        "custom" => "http://127.0.0.1:11434",
        _ => "",
    }
}

/// `resolveDefaultModel`.
pub fn resolve_default_model(provider: &str) -> &'static str {
    match provider {
        "openai" => "gpt-6-luna",
        "anthropic" => "claude-haiku-5-5",
        "custom" => "gemma4:e4b",
        _ => "",
    }
}

/// `RETIRED_OPENAI_MODELS`: OpenAI ids that are retired or shut down
/// within weeks, each with the model OpenAI names as its replacement.
const RETIRED_OPENAI_MODELS: &[(&str, &str)] = &[
    ("gpt-4o", "gpt-6-luna"),
    ("gpt-4o-mini", "gpt-6-luna"),
    ("gpt-4.1", "gpt-6-luna"),
    ("gpt-4.1-mini", "gpt-6-luna"),
    ("gpt-4.1-nano", "gpt-6-luna"),
    ("gpt-5", "gpt-6.2-sol"),
    ("gpt-5-mini", "gpt-6.1-terra"),
    ("gpt-5-nano", "gpt-6-luna"),
];

/// `RETIRED_ANTHROPIC_MODELS`: Anthropic ids that answer 404, each with the
/// current model of its tier.
const RETIRED_ANTHROPIC_MODELS: &[(&str, &str)] = &[
    ("claude-instant-1.2", "claude-haiku-5-5"),
    ("claude-2.0", "claude-opus-5-5"),
    ("claude-2.1", "claude-opus-5-5"),
    ("claude-3-haiku-20240307", "claude-haiku-5-5"),
    ("claude-3-5-haiku-latest", "claude-haiku-5-5"),
    ("claude-3-5-haiku-20241022", "claude-haiku-5-5"),
    ("claude-3-5-sonnet-latest", "claude-sonnet-5-5"),
    ("claude-3-5-sonnet-20240620", "claude-sonnet-5-5"),
    ("claude-3-5-sonnet-20241022", "claude-sonnet-5-5"),
    ("claude-3-7-sonnet-latest", "claude-sonnet-5-5"),
    ("claude-3-7-sonnet-20250219", "claude-sonnet-5-5"),
    ("claude-3-sonnet-20240229", "claude-sonnet-5-5"),
    ("claude-sonnet-4-0", "claude-sonnet-5-5"),
    ("claude-sonnet-4-20250514", "claude-sonnet-5-5"),
    ("claude-sonnet-4-5", "claude-sonnet-5-5"),
    ("claude-sonnet-4-5-20250929", "claude-sonnet-5-5"),
    ("claude-3-opus-latest", "claude-opus-5-5"),
    ("claude-3-opus-20240229", "claude-opus-5-5"),
    ("claude-opus-4-0", "claude-opus-5-5"),
    ("claude-opus-4-20250514", "claude-opus-5-5"),
    ("claude-opus-4-1", "claude-opus-5-5"),
    ("claude-opus-4-1-20250805", "claude-opus-5-5"),
];

/// `isOfficialApiRoot`: whether a base URL is the provider's own API (an
/// empty one means the default, which is). Compared as text, as Node does:
/// trimmed, lower-cased, trailing slashes and one `/v1` removed.
pub fn is_official_api_root(provider: &str, base_url: &str) -> bool {
    let lowered = js_trim(base_url).to_lowercase();
    let without_slashes = lowered.trim_end_matches('/');
    let root = without_slashes
        .strip_suffix("/v1")
        .unwrap_or(without_slashes);
    let official = match provider {
        "openai" => "https://api.openai.com",
        "anthropic" => "https://api.anthropic.com",
        _ => return false,
    };
    root.is_empty() || root == official
}

/// `upgradeRetiredModel`: the model to call for a stored one, its successor
/// when the provider has retired it. Only against the provider's own API: a
/// proxy or gateway may still serve the old id.
pub fn upgrade_retired_model(provider: &str, model: &str, base_url: &str) -> String {
    let table = match provider {
        "anthropic" => RETIRED_ANTHROPIC_MODELS,
        "openai" => RETIRED_OPENAI_MODELS,
        _ => return model.to_string(),
    };
    if !is_official_api_root(provider, base_url) {
        return model.to_string();
    }
    let key = js_trim(model);
    table
        .iter()
        .find(|(retired, _)| *retired == key)
        .map_or_else(|| model.to_string(), |(_, current)| (*current).to_string())
}

/// `anthropicEffortFor`: `medium` for the Claude 5.x family, which all
/// accept `output_config.effort`, and none for older models, which reject it.
pub fn anthropic_effort_for(model: &str) -> Option<&'static str> {
    let rest = js_trim(model).strip_prefix("claude-")?;
    let after_family = ["opus-", "sonnet-", "haiku-", "fable-", "mythos-"]
        .iter()
        .find_map(|family| rest.strip_prefix(family))?;
    let after_major = after_family.strip_prefix('5')?;
    match after_major.chars().next() {
        None | Some('-') | Some('.') => Some("medium"),
        _ => None,
    }
}

/// `anthropicOutputSchema`: the response schema without the keys
/// Anthropic's structured outputs reject (numeric and string bounds, and
/// any array bound but a `minItems` of 0 or 1). Key order is kept.
pub fn anthropic_output_schema(schema: &Value) -> Value {
    const UNSUPPORTED: &[&str] = &[
        "maxItems",
        "minimum",
        "maximum",
        "exclusiveMinimum",
        "exclusiveMaximum",
        "multipleOf",
        "minLength",
        "maxLength",
        "pattern",
    ];
    match schema {
        Value::Array(items) => Value::Array(items.iter().map(anthropic_output_schema).collect()),
        Value::Object(map) => Value::Object(
            map.iter()
                .filter(|(key, value)| {
                    if UNSUPPORTED.contains(&key.as_str()) {
                        return false;
                    }
                    if key.as_str() == "minItems" {
                        return value.as_f64().is_some_and(|n| n == 0.0 || n == 1.0);
                    }
                    true
                })
                .map(|(key, value)| {
                    let cleaned = if SCHEMA_NAME_MAPS.contains(&key.as_str()) {
                        anthropic_schema_map(value)
                    } else {
                        anthropic_output_schema(value)
                    };
                    (key.clone(), cleaned)
                })
                .collect(),
        ),
        other => other.clone(),
    }
}

/// `SCHEMA_NAME_MAPS`: keys whose value maps names to schemas, so the names
/// are kept even when they spell a keyword.
const SCHEMA_NAME_MAPS: &[&str] = &["properties", "$defs", "definitions"];

/// `anthropicSchemaMap`.
fn anthropic_schema_map(value: &Value) -> Value {
    match value {
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(name, schema)| (name.clone(), anthropic_output_schema(schema)))
                .collect(),
        ),
        other => anthropic_output_schema(other),
    }
}

/// `providerRequiresApiKey`.
pub fn provider_requires_api_key(provider: &str) -> bool {
    provider == "openai" || provider == "anthropic"
}

/// `providerLikelyNeedsChunking`: every custom endpoint, and any model
/// whose name says it is one of the small open families.
pub fn provider_likely_needs_chunking(provider: &str, model: &str) -> bool {
    if provider == "custom" {
        return true;
    }
    let lowered = model.to_lowercase();
    [
        "llama",
        "mistral",
        "ministral",
        "qwen",
        "phi",
        "gemma",
        "mixtral",
        "gpt-oss",
    ]
    .iter()
    .any(|family| lowered.contains(family))
}

/// `AiTimeoutPhase`: which budget a call spends.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TimeoutPhase {
    Direct,
    Chunk,
    Merge,
}

impl TimeoutPhase {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Direct => "direct",
            Self::Chunk => "chunk",
            Self::Merge => "merge",
        }
    }
    /// `AI_TIMEOUT_SETTING_KEYS[phase]`.
    pub fn setting_key(self) -> &'static str {
        match self {
            Self::Direct => "ai_timeout_direct_ms",
            Self::Chunk => "ai_timeout_chunk_ms",
            Self::Merge => "ai_timeout_merge_ms",
        }
    }
}

pub const AI_TIMEOUT_MIN_MS: f64 = 10_000.0;
pub const AI_TIMEOUT_MAX_MS: f64 = 15.0 * 60_000.0;

/// `defaultAiTimeoutMs`: a hosted model gets ninety seconds, two minutes to
/// merge; a model that needs chunks gets three minutes, six to merge.
pub fn default_ai_timeout_ms(provider: &str, model: &str, phase: TimeoutPhase) -> u64 {
    let slow = provider_likely_needs_chunking(provider, model);
    match (slow, phase) {
        (false, TimeoutPhase::Merge) => 120_000,
        (false, _) => 90_000,
        (true, TimeoutPhase::Merge) => 6 * 60_000,
        (true, _) => 3 * 60_000,
    }
}

/// `resolveAiTimeoutMs`: the stored setting as `Number` reads it, floored
/// and clamped to ten seconds through fifteen minutes; the default when it
/// is missing, empty or not finite.
pub fn resolve_ai_timeout_ms(raw: &str, provider: &str, model: &str, phase: TimeoutPhase) -> u64 {
    let fallback = default_ai_timeout_ms(provider, model, phase);
    if raw.is_empty() {
        return fallback;
    }
    let parsed = js_to_number(&Value::String(raw.to_string()));
    if !parsed.is_finite() {
        return fallback;
    }
    parsed.floor().clamp(AI_TIMEOUT_MIN_MS, AI_TIMEOUT_MAX_MS) as u64
}

/// `AiRuntimeConfig`.
#[derive(Debug, Clone)]
pub struct AiConfig {
    /// `openai`, `anthropic` or `custom`.
    pub provider: &'static str,
    pub api_key: String,
    pub base_url: String,
    pub model: String,
    pub label: String,
}

/// The label `getAiRuntimeConfig` gives each provider.
pub fn provider_label(provider: &str) -> &'static str {
    match provider {
        "openai" => "OpenAI",
        "anthropic" => "Anthropic",
        _ => "Custom AI endpoint",
    }
}

/// `/^https?:\/\//i`.
fn has_http_scheme(s: &str) -> bool {
    let starts = |prefix: &str| {
        s.get(..prefix.len())
            .is_some_and(|head| head.eq_ignore_ascii_case(prefix))
    };
    starts("http://") || starts("https://")
}

/// `/\/v1$/i`.
fn ends_with_v1(s: &str) -> bool {
    s.len() >= 3
        && s.get(s.len() - 3..)
            .is_some_and(|tail| tail.eq_ignore_ascii_case("/v1"))
}

/// `shouldAppendOpenAiPath`: a bare origin gets `/v1`; a path, or a URL
/// that does not parse, is left alone.
pub fn should_append_openai_path(base_url: &str) -> bool {
    if ends_with_v1(base_url) {
        return false;
    }
    url::Url::parse(base_url).is_ok_and(|u| u.path() == "/" || u.path().is_empty())
}

/// `normalizeBaseUrl`: trimmed, given a scheme when it has none (plain
/// http for a custom endpoint), trailing slashes dropped, and `/v1`
/// appended to a bare OpenAI-compatible origin.
pub fn normalize_base_url(value: &str, provider: &str) -> String {
    let trimmed = js_trim(value);
    if trimmed.is_empty() {
        return String::new();
    }
    let with_protocol = if has_http_scheme(trimmed) {
        trimmed.to_string()
    } else {
        let scheme = if provider == "custom" {
            "http"
        } else {
            "https"
        };
        format!("{scheme}://{trimmed}")
    };
    let mut normalized = with_protocol.trim_end_matches('/').to_string();
    if (provider == "custom" || provider == "openai") && should_append_openai_path(&normalized) {
        normalized.push_str("/v1");
    }
    normalized
}

/// `anthropicApiRoot`: one trailing `/v1` (or `/v1/`) removed, then any
/// trailing slashes.
pub fn anthropic_api_root(base_url: &str) -> String {
    let without_version = [4, 3]
        .into_iter()
        .find_map(|n| {
            let cut = base_url.len().checked_sub(n)?;
            let tail = base_url.get(cut..)?;
            (tail.eq_ignore_ascii_case("/v1/") || tail.eq_ignore_ascii_case("/v1"))
                .then(|| &base_url[..cut])
        })
        .unwrap_or(base_url);
    without_version.trim_end_matches('/').to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn retired_anthropic_models_are_called_as_their_successor() {
        assert_eq!(
            upgrade_retired_model("anthropic", "claude-3-5-haiku-latest", ""),
            "claude-haiku-5-5"
        );
        assert_eq!(
            upgrade_retired_model("anthropic", "claude-opus-4-20250514", ""),
            "claude-opus-5-5"
        );
        assert_eq!(
            upgrade_retired_model("anthropic", "claude-sonnet-4-5-20250929", ""),
            "claude-sonnet-5-5"
        );
        assert_eq!(
            upgrade_retired_model("anthropic", "claude-sonnet-5-5", ""),
            "claude-sonnet-5-5"
        );
        for name in ["constructor", "__proto__", "toString"] {
            assert_eq!(upgrade_retired_model("anthropic", name, ""), name);
        }
        assert_eq!(
            upgrade_retired_model("custom", "claude-3-5-haiku-latest", ""),
            "claude-3-5-haiku-latest"
        );
    }

    #[test]
    fn retired_models_are_remapped_only_against_the_providers_own_api() {
        assert_eq!(
            upgrade_retired_model("openai", "gpt-5-mini", "https://api.openai.com/v1"),
            "gpt-6.1-terra"
        );
        assert_eq!(
            upgrade_retired_model(
                "anthropic",
                "claude-sonnet-4-5",
                "https://API.anthropic.com/"
            ),
            "claude-sonnet-5-5"
        );
        assert_eq!(
            upgrade_retired_model(
                "anthropic",
                "claude-sonnet-4-5",
                "https://gateway.example/v1"
            ),
            "claude-sonnet-4-5"
        );
        assert_eq!(
            upgrade_retired_model("openai", "gpt-4.1-mini", "http://192.168.0.10:4000"),
            "gpt-4.1-mini"
        );
    }

    #[test]
    fn only_the_claude_5_family_is_sent_an_effort() {
        for model in [
            "claude-haiku-5-5",
            "claude-sonnet-5",
            "claude-opus-5-5",
            "claude-fable-5-2",
        ] {
            assert_eq!(anthropic_effort_for(model), Some("medium"), "{model}");
        }
        for model in [
            "claude-haiku-4-5",
            "claude-sonnet-50",
            "claude-opus-4-8",
            "gpt-6-luna",
            "",
        ] {
            assert_eq!(anthropic_effort_for(model), None, "{model}");
        }
    }

    #[test]
    fn anthropic_schema_drops_unsupported_bounds_and_keeps_names() {
        let schema = json!({
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "pattern": {"type": "string", "maxLength": 20},
                "items": {"type": "array", "minItems": 3, "maxItems": 6, "items": {"type": "string"}},
                "optional": {"type": "array", "minItems": 1, "items": {"type": "integer", "minimum": 0}},
            },
            "required": ["pattern", "items", "optional"],
        });
        assert_eq!(
            anthropic_output_schema(&schema),
            json!({
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "pattern": {"type": "string"},
                    "items": {"type": "array", "items": {"type": "string"}},
                    "optional": {"type": "array", "minItems": 1, "items": {"type": "integer"}},
                },
                "required": ["pattern", "items", "optional"],
            })
        );
    }

    #[test]
    fn base_urls_follow_node() {
        assert_eq!(
            normalize_base_url("  localhost:11434///  ", "custom"),
            "http://localhost:11434/v1"
        );
        assert_eq!(
            normalize_base_url("https://llm.example.net/openai/V1", "custom"),
            "https://llm.example.net/openai/V1"
        );
        assert_eq!(
            normalize_base_url("api.openai.com", "openai"),
            "https://api.openai.com/v1"
        );
        assert_eq!(
            normalize_base_url("https://api.anthropic.com/v1/", "anthropic"),
            "https://api.anthropic.com/v1"
        );
        assert_eq!(
            anthropic_api_root("https://api.anthropic.com/v1"),
            "https://api.anthropic.com"
        );
        assert_eq!(
            anthropic_api_root("https://proxy.test/V1/"),
            "https://proxy.test"
        );
        assert_eq!(
            anthropic_api_root("https://proxy.test//"),
            "https://proxy.test"
        );
    }

    #[test]
    fn timeouts_clamp_and_fall_back() {
        let direct = TimeoutPhase::Direct;
        assert_eq!(
            resolve_ai_timeout_ms("", "openai", "gpt-4.1", direct),
            90_000
        );
        assert_eq!(
            resolve_ai_timeout_ms("5000", "openai", "gpt-4.1", direct),
            10_000
        );
        assert_eq!(
            resolve_ai_timeout_ms("soon", "custom", "x", direct),
            180_000
        );
        assert_eq!(
            resolve_ai_timeout_ms("  ", "openai", "gpt-4.1", direct),
            10_000
        );
        assert_eq!(
            resolve_ai_timeout_ms("1e9", "openai", "gpt-4.1", TimeoutPhase::Merge),
            900_000
        );
        assert_eq!(
            resolve_ai_timeout_ms("12345.9", "openai", "gpt-4.1", direct),
            12_345
        );
        assert_eq!(
            default_ai_timeout_ms("anthropic", "mistral-large", TimeoutPhase::Merge),
            360_000
        );
    }
}
