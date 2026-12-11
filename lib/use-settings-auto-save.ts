"use client";

/**
 * Client hook that wraps a settings POST in a validate → POST → toast
 * lifecycle.
 *
 * Returns `{ save, error, saving }`:
 *   - `save(value)` POSTs and resolves to 'ok' | 'invalid' | 'error'
 *   - `error` is the latest sync-validation error (null when valid)
 *   - `saving` is true while a save is in flight
 *
 * Validation failures show an inline error (no toast). Success shows
 * a green pill; network/server failures show a red pill with reason.
 */

import { useCallback, useRef, useState } from "react";
import { pushSettingsToast } from "../app/components/SettingsAutoSaveToast";

export type AutoSaveResult = "ok" | "invalid" | "error";

export interface AutoSaveCallOptions {
  /** Pass `keepalive: true` when flushing a pending debounced save on unmount. */
  keepalive?: boolean;
}

export interface AutoSaveOptions<T> {
  /** Build the request body from the value. Defaults to `{ value }`. */
  buildBody?: (value: T) => unknown;
  /** Endpoint to POST to. */
  endpoint: string;
  /** HTTP method, defaults to POST. */
  method?: "POST" | "PATCH" | "PUT";
  /** Optional callback fired after the toast. */
  onSaved?: (value: T, response: unknown) => void;
  /** Toast message on success. Defaults to "Saved". */
  successMessage?: string | ((value: T) => string);
  /** Optional Task Center label override. Falls back to `successMessage`. */
  taskLabel?: string | ((value: T) => string);
  /** Sync validator. Return `null` for valid, a string for the inline error. */
  validate?: (value: T) => string | null;
}

export function useSettingsAutoSave<T>(opts: AutoSaveOptions<T>) {
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // Keep latest options in a ref so `save` maintains a stable callback
  // identity across renders instead of churning downstream hooks/effects.
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const save = useCallback(
    async (
      value: T,
      callOpts?: AutoSaveCallOptions
    ): Promise<AutoSaveResult> => {
      const current = optsRef.current;
      // Validate up front — no toast on validation failures, inline only.
      if (current.validate) {
        const v = current.validate(value);
        if (v) {
          setError(v);
          return "invalid";
        }
      }
      setError(null);

      setSaving(true);
      try {
        const body = current.buildBody ? current.buildBody(value) : { value };
        const res = await fetch(current.endpoint, {
          method: current.method ?? "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          keepalive: callOpts?.keepalive,
        });
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          let reason = `HTTP ${res.status}`;
          try {
            const parsed = JSON.parse(text) as { error?: string };
            if (parsed?.error) {
              reason = parsed.error;
            }
          } catch {
            if (text) {
              reason = text.slice(0, 200);
            }
          }
          pushSettingsToast({
            kind: "error",
            message: `Couldn't save — ${reason}`,
            taskLabel:
              typeof current.taskLabel === "function"
                ? current.taskLabel(value)
                : current.taskLabel,
          });
          return "error";
        }

        const responseBody = await res.json().catch(() => null);

        const successMsg =
          typeof current.successMessage === "function"
            ? current.successMessage(value)
            : (current.successMessage ?? "Saved");
        pushSettingsToast({
          kind: "success",
          message: successMsg,
          taskLabel:
            typeof current.taskLabel === "function"
              ? current.taskLabel(value)
              : current.taskLabel,
        });

        current.onSaved?.(value, responseBody);
        return "ok";
      } catch (err) {
        const reason = err instanceof Error ? err.message : "connection";
        pushSettingsToast({
          kind: "error",
          message: `Couldn't save — ${reason}`,
        });
        return "error";
      } finally {
        setSaving(false);
      }
    },
    []
  );

  const clearError = useCallback(() => setError(null), []);

  return { save, error, saving, clearError };
}
