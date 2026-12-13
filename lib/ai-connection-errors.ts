/**
 * What `POST /api/ai/test` and `POST /api/ai/models` tell a person when an
 * AI endpoint cannot be reached or answers with an error status. Each
 * message names the host that was tried and what to check, because "Could
 * not reach the endpoint" leaves someone pointing at a llama.cpp, LM Studio
 * or vLLM box on their network with nothing to go on.
 *
 * The failure is read from text: undici's `fetch failed` with its
 * `cause.code` in brackets (`fetch failed (ECONNREFUSED)`), or a timeout's
 * or abort's own message. The Rust core reports the same text from its
 * transport (`transport_code` in core/src/outbound.rs) and words it with
 * `connection_failure_message` and `status_failure_message` in
 * core/src/server/routes_ai.rs; change the two together.
 *
 * Nothing here repeats the endpoint's response body: the routes stay
 * status-only so they cannot be used to read an internal service.
 */

/** The error's message, with undici's `cause.code` in brackets after it. */
export function transportErrorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
  const code = cause && typeof cause === "object" ? cause.code : undefined;
  return typeof code === "string" && code ? `${message} (${code})` : message;
}

/**
 * Whether the request never got an HTTP answer: no connection, or no reply
 * in time. Another request to the same host would fail the same way.
 */
export function isTransportFailure(text: string): boolean {
  return (
    text === "fetch failed" ||
    text.startsWith("fetch failed (") ||
    text === "The operation was aborted due to timeout"
  );
}

/** `host:port` of the base URL, as `URL.host` writes it. */
export function endpointHost(baseUrl: string): string {
  try {
    return new URL(baseUrl).host || baseUrl;
  } catch {
    return baseUrl;
  }
}

export function connectionFailureMessage(
  text: string,
  baseUrl: string
): string {
  const host = endpointHost(baseUrl);
  if (/aborted|timeout|etimedout/i.test(text)) {
    return `Timed out reaching ${host}. Check the address and that the server is up. For a machine on your network, also check its firewall allows connections to this port.`;
  }
  if (/econnrefused|refused/i.test(text)) {
    return `Connection refused by ${host}: nothing is listening on that port. Check the server is running and the port is right. A server on another machine must listen on the network, not only on 127.0.0.1 (llama.cpp: --host 0.0.0.0; Ollama: OLLAMA_HOST=0.0.0.0).`;
  }
  if (/ehostunreach|enetunreach/i.test(text)) {
    return `No route to ${host}. Check the machine is on and the address is right. On a Mac, also check that System Settings → Privacy & Security → Local Network allows privacytracker (or, for a dev server, the terminal running it).`;
  }
  if (/enotfound|getaddrinfo|eai_again/i.test(text)) {
    return "Hostname not found — check the base URL.";
  }
  if (/econnreset/i.test(text)) {
    return `${host} closed the connection. Check whether the server expects https:// rather than http:// (or the other way round).`;
  }
  if (/cert|ssl|tls|eproto/i.test(text)) {
    return "TLS/SSL error — check the base URL and certificates.";
  }
  if (/fetch failed/i.test(text)) {
    return `Could not reach ${host}.`;
  }
  return text;
}

/**
 * An error status from the model list. A custom endpoint gets the two
 * answers that mean the address or the key is wrong spelled out; the
 * hosted providers keep the short forms.
 */
export function statusFailureMessage(
  status: number,
  provider: string,
  baseUrl: string
): string {
  if (provider === "custom" && status === 404) {
    return `Reached ${endpointHost(baseUrl)}, but ${baseUrl}/models answered 404. Is this an OpenAI-compatible server? Ollama, llama.cpp, LM Studio, vLLM and LocalAI serve their API under /v1.`;
  }
  if (provider === "custom" && (status === 401 || status === 403)) {
    return `${endpointHost(baseUrl)} wants an API key. Tick “My endpoint requires an API key” and enter the key the server was started with.`;
  }
  if (status === 401) {
    return "Unauthorized — check your API key.";
  }
  if (status === 403) {
    return "Forbidden — API key does not have access to this endpoint.";
  }
  if (status === 404) {
    return "Not found — double-check the base URL.";
  }
  if (status === 429) {
    return "Rate limited — try again shortly.";
  }
  return `Endpoint returned HTTP ${status}.`;
}
