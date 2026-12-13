import assert from "node:assert/strict";
import test from "node:test";
import {
  AI_TIMEOUT_MAX_MS,
  AI_TIMEOUT_MIN_MS,
  anthropicEffortFor,
  anthropicOutputSchema,
  defaultAiTimeoutMs,
  getAiModelOptions,
  isOfficialApiRoot,
  isProviderDefaultModel,
  normalizeAiProvider,
  providerLikelyNeedsChunking,
  providerRequiresApiKey,
  providerSupportsApiKey,
  providerUsesChatCompletions,
  resolveAiTimeoutMs,
  resolveDefaultBaseUrl,
  resolveDefaultModel,
  upgradeRetiredModel,
} from "../../lib/ai-config";

test("AI provider helpers normalise legacy and unknown provider values", () => {
  assert.equal(normalizeAiProvider("openai"), "openai");
  assert.equal(normalizeAiProvider("ollama"), "custom");
  assert.equal(normalizeAiProvider("unexpected-provider"), "disabled");
  assert.equal(normalizeAiProvider(null), "disabled");
});

test("AI provider defaults describe endpoint, model, key, and transport behavior", () => {
  assert.equal(resolveDefaultBaseUrl("openai"), "https://api.openai.com/v1");
  assert.equal(resolveDefaultBaseUrl("anthropic"), "https://api.anthropic.com");
  assert.equal(resolveDefaultBaseUrl("custom"), "http://127.0.0.1:11434");
  assert.equal(resolveDefaultBaseUrl("disabled"), "");

  assert.equal(resolveDefaultModel("openai"), "gpt-6-luna");
  assert.equal(resolveDefaultModel("anthropic"), "claude-haiku-5-5");
  assert.equal(resolveDefaultModel("custom"), "gemma4:e4b");
  assert.equal(resolveDefaultModel("disabled"), "");

  assert.equal(providerRequiresApiKey("openai"), true);
  assert.equal(providerRequiresApiKey("anthropic"), true);
  assert.equal(providerRequiresApiKey("custom"), false);
  assert.equal(providerSupportsApiKey("disabled"), false);

  assert.equal(providerUsesChatCompletions("openai"), true);
  assert.equal(providerUsesChatCompletions("custom"), true);
  assert.equal(providerUsesChatCompletions("anthropic"), false);
});

test("AI model option lists are scoped by provider and lead with the default", () => {
  assert.deepEqual(getAiModelOptions("disabled"), []);
  for (const provider of ["openai", "anthropic", "custom"] as const) {
    const options = getAiModelOptions(provider);
    assert.equal(options[0]?.value, resolveDefaultModel(provider));
    assert.equal(
      new Set(options.map((option) => option.value)).size,
      options.length
    );
  }
  assert.ok(
    getAiModelOptions("anthropic").some(
      (option) => option.value === "claude-sonnet-5-5"
    )
  );
});

test("no listed model is one a provider has retired", () => {
  for (const provider of ["openai", "anthropic", "custom"] as const) {
    for (const option of getAiModelOptions(provider)) {
      assert.equal(upgradeRetiredModel(provider, option.value), option.value);
    }
  }
});

test("retired Anthropic models are called as their successor", () => {
  assert.equal(
    upgradeRetiredModel("anthropic", "claude-3-5-haiku-latest"),
    "claude-haiku-5-5"
  );
  assert.equal(
    upgradeRetiredModel("anthropic", " claude-3-7-sonnet-latest "),
    "claude-sonnet-5-5"
  );
  assert.equal(
    upgradeRetiredModel("anthropic", "claude-opus-4-20250514"),
    "claude-opus-5-5"
  );
  assert.equal(
    upgradeRetiredModel("anthropic", "claude-sonnet-4-5-20250929"),
    "claude-sonnet-5-5"
  );
  assert.equal(
    upgradeRetiredModel("anthropic", "claude-sonnet-4-5"),
    "claude-sonnet-5-5"
  );
  assert.equal(
    upgradeRetiredModel("anthropic", "my-proxy-model"),
    "my-proxy-model"
  );
  // Object prototype names miss, as they do in the Rust table.
  for (const name of ["constructor", "__proto__", "toString"]) {
    assert.equal(upgradeRetiredModel("anthropic", name), name);
  }
  assert.equal(
    upgradeRetiredModel("custom", "claude-3-5-haiku-latest"),
    "claude-3-5-haiku-latest"
  );
});

test("the Anthropic schema drops unsupported bounds and keeps property names", () => {
  const schema = {
    type: "object",
    additionalProperties: false,
    properties: {
      pattern: { type: "string", maxLength: 20 },
      items: {
        type: "array",
        minItems: 3,
        maxItems: 6,
        items: { type: "string" },
      },
      optional: {
        type: "array",
        minItems: 1,
        items: { type: "integer", minimum: 0 },
      },
    },
    required: ["pattern", "items", "optional"],
  };
  assert.deepEqual(anthropicOutputSchema(schema), {
    type: "object",
    additionalProperties: false,
    properties: {
      pattern: { type: "string" },
      items: { type: "array", items: { type: "string" } },
      optional: { type: "array", minItems: 1, items: { type: "integer" } },
    },
    required: ["pattern", "items", "optional"],
  });
});

test("AI timeout defaults and overrides account for slow local models", () => {
  assert.equal(providerLikelyNeedsChunking("custom", "anything"), true);
  assert.equal(providerLikelyNeedsChunking("openai", "gpt-4.1-mini"), false);
  assert.equal(providerLikelyNeedsChunking("openai", "qwen2.5:7b"), true);

  assert.equal(defaultAiTimeoutMs("openai", "gpt-4.1-mini", "direct"), 90_000);
  assert.equal(defaultAiTimeoutMs("openai", "gpt-4.1-mini", "merge"), 120_000);
  assert.equal(defaultAiTimeoutMs("custom", "gemma3n:e4b", "chunk"), 180_000);
  assert.equal(defaultAiTimeoutMs("custom", "gemma3n:e4b", "merge"), 360_000);

  assert.equal(
    resolveAiTimeoutMs(undefined, "openai", "gpt-4.1-mini", "direct"),
    90_000
  );
  assert.equal(
    resolveAiTimeoutMs("55000.9", "openai", "gpt-4.1-mini", "direct"),
    55_000
  );
  assert.equal(
    resolveAiTimeoutMs("not-a-number", "openai", "gpt-4.1-mini", "direct"),
    90_000
  );
  assert.equal(
    resolveAiTimeoutMs("1", "openai", "gpt-4.1-mini", "direct"),
    AI_TIMEOUT_MIN_MS
  );
  assert.equal(
    resolveAiTimeoutMs("999999999", "custom", "gemma3n:e4b", "merge"),
    AI_TIMEOUT_MAX_MS
  );
});

test("a former default counts as the default when switching provider", () => {
  assert.equal(isProviderDefaultModel("openai", "gpt-4.1-mini"), true);
  assert.equal(isProviderDefaultModel("custom", "gemma3n:e4b"), true);
  assert.equal(
    isProviderDefaultModel("anthropic", resolveDefaultModel("anthropic")),
    true
  );
  assert.equal(isProviderDefaultModel("openai", "gemma3n:e4b"), false);
  assert.equal(isProviderDefaultModel("custom", "my-model"), false);
  assert.equal(isProviderDefaultModel("disabled", ""), false);
});

test("retired models are remapped only against the provider's own API", () => {
  assert.equal(
    upgradeRetiredModel("openai", "gpt-5-mini", "https://api.openai.com/v1"),
    "gpt-6.1-terra"
  );
  assert.equal(upgradeRetiredModel("openai", "gpt-4.1-mini"), "gpt-6-luna");
  assert.equal(
    upgradeRetiredModel(
      "anthropic",
      "claude-sonnet-4-5",
      "https://API.anthropic.com/"
    ),
    "claude-sonnet-5-5"
  );
  assert.equal(
    upgradeRetiredModel(
      "anthropic",
      "claude-sonnet-4-5",
      "https://gateway.example/v1"
    ),
    "claude-sonnet-4-5"
  );
  assert.equal(
    upgradeRetiredModel("openai", "gpt-4.1-mini", "http://192.168.0.10:4000"),
    "gpt-4.1-mini"
  );
  assert.equal(isOfficialApiRoot("openai", ""), true);
  assert.equal(isOfficialApiRoot("anthropic", "https://api.openai.com"), false);
});

test("only the Claude 5 family is sent an effort", () => {
  for (const model of [
    "claude-haiku-5-5",
    "claude-sonnet-5",
    "claude-opus-5-5",
    "claude-fable-5-2",
  ]) {
    assert.equal(anthropicEffortFor(model), "medium", model);
  }
  for (const model of [
    "claude-haiku-4-5",
    "claude-sonnet-50",
    "claude-opus-4-8",
    "gpt-6-luna",
    "",
  ]) {
    assert.equal(anthropicEffortFor(model), null, model);
  }
});
