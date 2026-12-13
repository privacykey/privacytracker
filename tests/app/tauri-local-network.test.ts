/**
 * Pins the macOS Local Network usage description in the desktop bundle.
 *
 * Since macOS 15 an app must be allowed under Privacy & Security → Local
 * Network before it can connect to a LAN address, so an "Own Model" AI
 * endpoint on another machine (llama.cpp, Ollama, LM Studio) answers "No
 * route to host" until the user allows it. The system prompt shows
 * NSLocalNetworkUsageDescription; Tauri merges src-tauri/Info.plist into
 * the bundle's own. tauri.conf.json must not point `infoPlist` elsewhere,
 * or this file stops being the one merged.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

const repoRoot = path.resolve(import.meta.dirname, "..", "..");

test("the desktop bundle explains its local network access", () => {
  const plist = readFileSync(
    path.join(repoRoot, "src-tauri", "Info.plist"),
    "utf8"
  );
  const match = plist.match(
    /<key>NSLocalNetworkUsageDescription<\/key>\s*<string>([^<]+)<\/string>/
  );
  assert.ok(match, "NSLocalNetworkUsageDescription is missing");
  assert.match(match[1], /model server/);

  const config = JSON.parse(
    readFileSync(path.join(repoRoot, "src-tauri", "tauri.conf.json"), "utf8")
  );
  assert.equal(config.bundle?.macOS?.infoPlist, undefined);
});
