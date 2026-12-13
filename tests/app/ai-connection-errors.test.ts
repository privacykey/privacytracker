import assert from "node:assert/strict";
import { createServer } from "node:net";
import test from "node:test";
import {
  connectionFailureMessage,
  endpointHost,
  isTransportFailure,
  statusFailureMessage,
  transportErrorText,
} from "../../lib/ai-connection-errors";

const LAN = "http://192.168.0.183:8080/v1";

/** A loopback port with nothing listening on it. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  assert.ok(address && typeof address === "object");
  return address.port;
}

test("a refused connection carries undici's cause code", async () => {
  const port = await closedPort();
  const error = await fetch(`http://127.0.0.1:${port}/v1/models`).then(
    () => null,
    (e: unknown) => e
  );
  const text = transportErrorText(error);
  assert.equal(text, "fetch failed (ECONNREFUSED)");
  assert.equal(isTransportFailure(text), true);
  assert.match(
    connectionFailureMessage(text, `http://127.0.0.1:${port}/v1`),
    new RegExp(`^Connection refused by 127\\.0\\.0\\.1:${port}: `)
  );
});

test("an error without a cause is its message", () => {
  assert.equal(
    transportErrorText(new TypeError("fetch failed")),
    "fetch failed"
  );
  assert.equal(transportErrorText("plain"), "plain");
  assert.equal(transportErrorText(null), "null");
});

test("each transport failure names the host and what to check", () => {
  const say = (text: string) => connectionFailureMessage(text, LAN);
  assert.match(
    say("fetch failed (EHOSTUNREACH)"),
    /^No route to 192\.168\.0\.183:8080\..*Local Network/
  );
  assert.match(say("fetch failed (ENETUNREACH)"), /^No route to /);
  assert.match(
    say("fetch failed (UND_ERR_CONNECT_TIMEOUT)"),
    /^Timed out reaching 192\.168\.0\.183:8080\./
  );
  assert.match(
    say("The operation was aborted due to timeout"),
    /^Timed out reaching /
  );
  assert.match(say("fetch failed (ECONNREFUSED)"), /--host 0\.0\.0\.0/);
  assert.match(say("fetch failed (ECONNRESET)"), /closed the connection/);
  assert.equal(
    say("fetch failed (ENOTFOUND)"),
    "Hostname not found — check the base URL."
  );
  assert.equal(
    say("fetch failed (DEPTH_ZERO_SELF_SIGNED_CERT)"),
    "TLS/SSL error — check the base URL and certificates."
  );
  assert.equal(
    say("fetch failed (EPIPE)"),
    "Could not reach 192.168.0.183:8080."
  );
  assert.equal(say("fetch failed"), "Could not reach 192.168.0.183:8080.");
  // Anything else is left as it is: a blocked URL, a body over the cap.
  assert.equal(
    say("Blocked URL: invalid_url — x"),
    "Blocked URL: invalid_url — x"
  );
});

test("only a request that got no HTTP answer is a transport failure", () => {
  assert.equal(isTransportFailure("fetch failed"), true);
  assert.equal(isTransportFailure("fetch failed (EHOSTUNREACH)"), true);
  assert.equal(
    isTransportFailure("The operation was aborted due to timeout"),
    true
  );
  assert.equal(isTransportFailure("HTTP 404"), false);
  assert.equal(
    isTransportFailure("Unexpected token 't', \"timeout\" is not valid JSON"),
    false
  );
});

test("a custom endpoint's 404 and 401 are spelled out", () => {
  assert.match(
    statusFailureMessage(404, "custom", LAN),
    /^Reached 192\.168\.0\.183:8080, but http:\/\/192\.168\.0\.183:8080\/v1\/models answered 404\. Is this an OpenAI-compatible server\?/
  );
  assert.match(statusFailureMessage(401, "custom", LAN), /wants an API key/);
  assert.match(statusFailureMessage(403, "custom", LAN), /wants an API key/);
  assert.equal(
    statusFailureMessage(404, "openai", LAN),
    "Not found — double-check the base URL."
  );
  assert.equal(
    statusFailureMessage(401, "anthropic", LAN),
    "Unauthorized — check your API key."
  );
  assert.equal(
    statusFailureMessage(500, "custom", LAN),
    "Endpoint returned HTTP 500."
  );
});

test("the host is URL.host: the port only when it is not the default", () => {
  assert.equal(
    endpointHost("http://192.168.0.183:8080/v1"),
    "192.168.0.183:8080"
  );
  assert.equal(endpointHost("http://gpu.lan:80/v1"), "gpu.lan");
  assert.equal(endpointHost("https://api.openai.com/v1"), "api.openai.com");
  assert.equal(endpointHost("http://[::1]:11434/v1"), "[::1]:11434");
  assert.equal(endpointHost("not a url"), "not a url");
});
