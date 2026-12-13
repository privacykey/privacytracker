"use client";

/**
 * "Summarise with your MCP client": the switch for
 * `policy_mcp_submissions_enabled`, and how many policies are waiting for
 * the client. Rendered inside the AI Policy Summaries card, but not an AI
 * provider: it sits beside whichever provider is chosen, because the
 * `/api/policy/mcp/*` routes only hand out captures still owed a summary.
 *
 * Self-contained on purpose: it reads and writes `/api/policy/mcp` itself,
 * so `useAiSettings` and SettingsView need nothing for it.
 */

import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";

const PT_MCP_URL = "https://github.com/privacykey/pt-mcp";

interface McpState {
  enabled: boolean;
  waiting: number;
}

function readState(body: unknown): McpState | null {
  if (typeof body !== "object" || body === null) {
    return null;
  }
  const { enabled, waiting } = body as Record<string, unknown>;
  if (typeof enabled !== "boolean" || typeof waiting !== "number") {
    return null;
  }
  return { enabled, waiting };
}

export default function McpSummariesCard() {
  const t = useTranslations("settings.ai.mcp");
  const [state, setState] = useState<McpState | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/policy/mcp", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((body) => {
        if (!cancelled) {
          const next = readState(body);
          setState(next);
          setFailed(next === null);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setFailed(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const toggle = async (enabled: boolean) => {
    setSaving(true);
    setFailed(false);
    try {
      const res = await fetch("/api/policy/mcp", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled }),
      });
      const next = res.ok ? readState(await res.json()) : null;
      if (next) {
        setState(next);
      } else {
        setFailed(true);
      }
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="settings-subsection" id="ai-mcp-summaries">
      <header className="settings-subsection-header">
        <h3 className="settings-subsection-title">{t("title")}</h3>
        <p className="settings-subsection-desc">{t("desc")}</p>
      </header>

      <label className="settings-checkbox-row">
        <input
          checked={state?.enabled ?? false}
          className="settings-checkbox"
          disabled={state === null || saving}
          onChange={(event) => toggle(event.target.checked)}
          type="checkbox"
        />
        <span>
          {t("toggle_label")}
          <span
            className="settings-field-help"
            style={{ display: "block", marginTop: 4 }}
          >
            {state?.enabled
              ? t("waiting", { count: state.waiting })
              : t("toggle_help_off")}
          </span>
        </span>
      </label>

      {failed && (
        <p className="settings-field-help" role="alert">
          {t("load_failed")}
        </p>
      )}

      <p className="settings-field-help">
        {t.rich("setup_note", {
          link: (chunks) => (
            <a href={PT_MCP_URL} rel="noopener noreferrer" target="_blank">
              {chunks}
            </a>
          ),
          code: (chunks) => <code>{chunks}</code>,
        })}
      </p>
    </section>
  );
}
