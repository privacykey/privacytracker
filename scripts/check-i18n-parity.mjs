#!/usr/bin/env node
/**
 * Sanity check that locales/*.json are key-for-key AND placeholder/tag-for-tag
 * with locales/en.json, and catches untranslated English prose pasted verbatim
 * into non-English bundles.
 *
 * Run: `node scripts/check-i18n-parity.mjs` (`pnpm lint:i18n`).
 */

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const localesDir = join(__dirname, "..", "locales");

/** Recursively flatten a nested object into a Map of dotted key -> value. */
function flatten(obj, prefix = "", out = new Map()) {
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      flatten(v, path, out);
    } else {
      out.set(path, v);
    }
  }
  return out;
}

/**
 * Parse ICU MessageFormat strings recursively and return all argument variable
 * names (`{var}` and `{var, plural|select|..., ...}`), properly distinguishing
 * plural/select branch bodies (`=1 {once}`) from real placeholders.
 */
function extractPlaceholders(msg, vars = new Set()) {
  if (typeof msg !== "string") {
    return vars;
  }
  let i = 0;
  const len = msg.length;
  while (i < len) {
    if (msg[i] === "'" && msg[i + 1] === "'") {
      i += 2;
      continue;
    }
    if (msg[i] !== "{") {
      i++;
      continue;
    }
    // Find matching closing brace for this ICU argument.
    let depth = 1;
    let j = i + 1;
    while (j < len && depth > 0) {
      if (msg[j] === "{") {
        depth++;
      } else if (msg[j] === "}") {
        depth--;
      }
      j++;
    }
    const inner = msg.slice(i + 1, j - 1);
    const commaIdx = inner.indexOf(",");
    if (commaIdx === -1) {
      const name = inner.trim();
      if (/^[a-zA-Z0-9_]+$/.test(name)) {
        vars.add(name);
      }
    } else {
      const name = inner.slice(0, commaIdx).trim();
      if (/^[a-zA-Z0-9_]+$/.test(name)) {
        vars.add(name);
      }
      const rest = inner.slice(commaIdx + 1);
      const secondComma = rest.indexOf(",");
      const kind = (
        secondComma === -1 ? rest : rest.slice(0, secondComma)
      ).trim();
      if (
        secondComma !== -1 &&
        (kind === "plural" || kind === "select" || kind === "selectordinal")
      ) {
        // Walk each `selector {body}` branch and recurse on `body`.
        const branches = rest.slice(secondComma + 1);
        let b = 0;
        while (b < branches.length) {
          const open = branches.indexOf("{", b);
          if (open === -1) {
            break;
          }
          let bDepth = 1;
          let k = open + 1;
          while (k < branches.length && bDepth > 0) {
            if (branches[k] === "{") {
              bDepth++;
            } else if (branches[k] === "}") {
              bDepth--;
            }
            k++;
          }
          extractPlaceholders(branches.slice(open + 1, k - 1), vars);
          b = k;
        }
      }
    }
    i = j;
  }
  return vars;
}

/** Extract rich-text tag names (e.g. `<strong>`, `<link>`, `<code>`). */
function extractTags(msg) {
  const tags = new Set();
  if (typeof msg !== "string") {
    return tags;
  }
  for (const m of msg.matchAll(/<([a-zA-Z][a-zA-Z0-9_-]*)(?:\s[^>]*)?>/g)) {
    tags.add(m[1]);
  }
  return tags;
}

/**
 * Heuristic detector for multi-word English prose copied verbatim into a
 * non-English locale (4+ ASCII alphabetic words after stripping placeholders
 * and tags). Short technical labels ("App Store", "Base URL", "Microsoft Teams")
 * and model names ("Anthropic Claude Sonnet 4.6") don't trip it.
 */
function looksLikeUntranslatedSentence(enVal, targetVal) {
  if (typeof enVal !== "string" || enVal !== targetVal) {
    return false;
  }
  const stripped = enVal
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/\{[^}]*\}/g, " ")
    .replace(/<[^>]*>/g, " ")
    .trim();
  const words = stripped.match(/[A-Za-z]{2,}/g) ?? [];
  return words.length >= 5;
}

/** Read + flatten a locale bundle, throwing a useful error on bad JSON. */
function loadLocale(file) {
  const path = join(localesDir, file);
  let raw;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (e) {
    throw new Error(`Couldn't read ${file}: ${e.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`Couldn't parse ${file}: ${e.message}`);
  }
  return flatten(parsed);
}

const localeFiles = readdirSync(localesDir).filter((f) => f.endsWith(".json"));
if (!localeFiles.includes("en.json")) {
  console.error("No locales/en.json found — nothing to compare against.");
  process.exit(2);
}

const enMap = loadLocale("en.json");
const targets = localeFiles.filter((f) => f !== "en.json");

let problems = 0;

for (const file of targets) {
  const langMap = loadLocale(file);

  const missing = [...enMap.keys()].filter((k) => !langMap.has(k)).sort();
  const extra = [...langMap.keys()].filter((k) => !enMap.has(k)).sort();
  const placeholderMismatches = [];
  const tagMismatches = [];
  const untranslated = [];

  for (const [key, enVal] of enMap.entries()) {
    if (!langMap.has(key)) {
      continue;
    }
    const langVal = langMap.get(key);
    const enVars = extractPlaceholders(enVal);
    const langVars = extractPlaceholders(langVal);
    const missingVars = [...enVars].filter((v) => !langVars.has(v)).sort();
    const extraVars = [...langVars].filter((v) => !enVars.has(v)).sort();
    if (missingVars.length > 0 || extraVars.length > 0) {
      placeholderMismatches.push({ key, missingVars, extraVars });
    }

    const enTags = extractTags(enVal);
    const langTags = extractTags(langVal);
    const missingTags = [...enTags].filter((t) => !langTags.has(t)).sort();
    const extraTags = [...langTags].filter((t) => !enTags.has(t)).sort();
    if (missingTags.length > 0 || extraTags.length > 0) {
      tagMismatches.push({ key, missingTags, extraTags });
    }

    if (looksLikeUntranslatedSentence(enVal, langVal)) {
      untranslated.push(key);
    }
  }

  const issueCount =
    missing.length +
    extra.length +
    placeholderMismatches.length +
    tagMismatches.length +
    untranslated.length;

  if (issueCount === 0) {
    console.log(`✓ ${file} — ${enMap.size} keys, parity with en.json`);
    continue;
  }

  problems += issueCount;
  console.log(`\n✗ ${file} — out of parity`);
  if (missing.length > 0) {
    console.log(
      `  ${missing.length} key(s) present in en.json but missing here:`
    );
    for (const k of missing) {
      console.log(`    - ${k}`);
    }
  }
  if (extra.length > 0) {
    console.log(
      `  ${extra.length} key(s) present here but absent from en.json:`
    );
    for (const k of extra) {
      console.log(`    + ${k}`);
    }
  }
  if (placeholderMismatches.length > 0) {
    console.log(
      `  ${placeholderMismatches.length} ICU placeholder mismatch(es):`
    );
    for (const m of placeholderMismatches) {
      console.log(
        `    ~ ${m.key} (missing: [${m.missingVars.join(", ")}], extra: [${m.extraVars.join(", ")}])`
      );
    }
  }
  if (tagMismatches.length > 0) {
    console.log(`  ${tagMismatches.length} rich-text tag mismatch(es):`);
    for (const m of tagMismatches) {
      console.log(
        `    ~ ${m.key} (missing: [${m.missingTags.join(", ")}], extra: [${m.extraTags.join(", ")}])`
      );
    }
  }
  if (untranslated.length > 0) {
    console.log(
      `  ${untranslated.length} likely untranslated English sentence(s):`
    );
    for (const k of untranslated.sort()) {
      console.log(`    ! ${k}`);
    }
  }
}

if (problems > 0) {
  console.log(
    `\nFound ${problems} parity issue(s). Fix or delete the affected keys before merging.`
  );
  process.exit(1);
}

console.log(
  `\nAll ${targets.length} target locale(s) at parity with en.json (${enMap.size} keys each).`
);
