"use client";

/**
 * Desktop-only settings block.
 *
 * Rendered only when the page is loaded inside the Tauri webview — in the
 * Docker/web build the whole section no-ops via `if (!isDesktop()) return null`.
 *
 * Drop this component anywhere inside `SettingsView.tsx`'s main body:
 *
 *   import DesktopAppSection from './DesktopAppSection';
 *   …
 *   <DesktopAppSection />
 *
 * That keeps the 6k-line SettingsView from growing a big platform-specific
 * branch inline.
 *
 * Everything here follows the same read-then-write pattern:
 *   1. Settings are persisted on the Node side via /api/settings/desktop.
 *   2. After POSTing the new value, we invoke any Tauri-side command that
 *      needs to *act* on the change (dock policy, shortcut rebind, theme
 *      class, etc.). A restart should never be required for a v1 setting.
 */

import { useTranslations } from "next-intl";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  applyThemeOverride,
  authenticateTouchId,
  getDiagnosticsReport,
  isAutostartEnabled,
  isDesktop,
  openDataDir,
  openLogDir,
  registerGlobalShortcut,
  setAutostart,
  setDockVisibility,
  setNativeNotifications,
  setTrayVisible,
  toggleDevtools,
} from "@/lib/desktop";
import "./desktop-app-section.css";

type ThemeMode = "system" | "light" | "dark";

interface DesktopSettings {
  auto_lock_idle_minutes: number;
  autostart: boolean;
  global_shortcut: string;
  hide_dock: boolean;
  launch_hidden: boolean;
  native_notifications: boolean;
  require_unlock: boolean;
  theme_override: ThemeMode;
  tray_visible: boolean;
}

const EMPTY: DesktopSettings = {
  hide_dock: false,
  launch_hidden: false,
  autostart: false,
  native_notifications: true,
  global_shortcut: "CmdOrCtrl+Shift+P",
  require_unlock: false,
  auto_lock_idle_minutes: 15,
  theme_override: "system",
  tray_visible: true,
};

export default function DesktopAppSection() {
  const tDesk = useTranslations("settings.desktop_app_card");
  const [inDesktop, setInDesktop] = useState<boolean | null>(null);
  const [settings, setSettings] = useState<DesktopSettings>(EMPTY);
  const [shortcutDraft, setShortcutDraft] = useState<string>(
    EMPTY.global_shortcut
  );
  const [saving, setSaving] = useState<string | null>(null);
  const [touchIdBusy, setTouchIdBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const statusTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);

  // ---- load ---------------------------------------------------------------

  useEffect(() => {
    setInDesktop(isDesktop());
    fetch("/api/settings/desktop")
      .then((r) => (r.ok ? r.json() : null))
      .then((body) => {
        if (!body || typeof body !== "object") {
          return;
        }
        const next: DesktopSettings = {
          hide_dock: !!body.hide_dock,
          launch_hidden: !!body.launch_hidden,
          autostart: !!body.autostart,
          native_notifications: body.native_notifications !== false, // default true
          global_shortcut: String(
            body.global_shortcut ?? EMPTY.global_shortcut
          ),
          require_unlock: !!body.require_unlock,
          auto_lock_idle_minutes: Number.isFinite(body.auto_lock_idle_minutes)
            ? Number(body.auto_lock_idle_minutes)
            : EMPTY.auto_lock_idle_minutes,
          theme_override: ["system", "light", "dark"].includes(
            body.theme_override
          )
            ? (body.theme_override as ThemeMode)
            : "system",
          tray_visible: body.tray_visible !== false, // default true
        };
        setSettings(next);
        setShortcutDraft(next.global_shortcut);
        // Don't clobber an active accessibility-quick-toggle theme.
        //
        // Both this section's `theme_override` setting and the
        // accessibility quick-toggles popover write to the same
        // `data-theme-override` attribute on <html>. The pre-hydration
        // script in app/layout.tsx already applied the user's a11y
        // choice synchronously before paint; if we now call
        // applyThemeOverride('system') from the desktop bundle's
        // default, we'd silently remove that attribute and the user
        // would see their a11y theme reset on every refresh — which
        // is what was happening in Safari (and any browser, but Safari
        // exposes it most because its localStorage timing is tighter).
        // Only apply the desktop override when the user hasn't picked
        // a11y theme explicitly.
        let a11yTheme: string | null = null;
        try {
          a11yTheme = window.localStorage.getItem("a11y-quick-theme");
        } catch {
          /* private mode / blocked storage — fall through and apply
             the desktop default; nothing else to consult here. */
        }
        if (!a11yTheme) {
          applyThemeOverride(next.theme_override);
        }
      })
      .catch(() => {
        /* best-effort — fall back to EMPTY */
      });
  }, []);

  const flashStatus = useCallback((msg: string) => {
    setStatus(msg);
    if (statusTimeout.current) {
      clearTimeout(statusTimeout.current);
    }
    statusTimeout.current = setTimeout(() => setStatus(null), 2500);
  }, []);

  const persist = useCallback(
    async (
      patch: Partial<DesktopSettings>,
      key: string
    ): Promise<DesktopSettings | null> => {
      setSaving(key);
      try {
        const resp = await fetch("/api/settings/desktop", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(patch),
        });
        if (!resp.ok) {
          flashStatus(tDesk("status_save_failed_check"));
          return null;
        }
        const body = await resp.json();
        const next: DesktopSettings = { ...settings, ...patch, ...body };
        setSettings(next);
        return next;
      } catch (err) {
        console.warn("desktop settings POST failed:", err);
        flashStatus(tDesk("status_save_failed"));
        return null;
      } finally {
        setSaving(null);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- t* is a stable next-intl translator; including it forces a re-run on every render
    [settings, flashStatus]
  );

  // ---- handlers -----------------------------------------------------------

  const onToggleHideDock = async (next: boolean) => {
    const ok = await persist({ hide_dock: next }, "hide_dock");
    if (ok) {
      await setDockVisibility(!next);
    }
  };

  const onToggleTrayVisible = async (next: boolean) => {
    const ok = await persist({ tray_visible: next }, "tray_visible");
    if (ok) {
      await setTrayVisible(next);
    }
  };

  const onToggleLaunchHidden = async (next: boolean) => {
    await persist({ launch_hidden: next }, "launch_hidden");
    // Nothing to apply live — this only affects subsequent boots.
  };

  const onToggleAutostart = async (next: boolean) => {
    await persist({ autostart: next }, "autostart");
    await setAutostart(next);
    const actual = await isAutostartEnabled();
    if (actual !== null && actual !== next) {
      flashStatus(
        next
          ? tDesk("status_autostart_blocked_on")
          : tDesk("status_autostart_blocked_off")
      );
    }
  };

  const onToggleNativeNotifications = async (next: boolean) => {
    await persist({ native_notifications: next }, "native_notifications");
    await setNativeNotifications(next);
    flashStatus(
      next
        ? tDesk("status_native_notifs_on")
        : tDesk("status_native_notifs_off")
    );
  };

  const onToggleRequireUnlock = async (next: boolean) => {
    if (next) {
      const ok = await authenticateTouchId(tDesk("touchid_reason_enable"));
      if (ok === false) {
        flashStatus(tDesk("status_touchid_cancelled_unlock_off"));
        return;
      }
      if (ok === null) {
        flashStatus(tDesk("status_touchid_unavailable_unlock_off"));
        return;
      }
    }
    await persist({ require_unlock: next }, "require_unlock");
  };

  const onAutoLockChange = async (val: string) => {
    const n = Number.parseInt(val, 10);
    if (!Number.isFinite(n) || n < 0) {
      return;
    }
    await persist({ auto_lock_idle_minutes: n }, "auto_lock");
  };

  const onThemeChange = async (mode: ThemeMode) => {
    // The radios stay enabled while a theme save is in flight: disabling
    // them would drop keyboard focus mid-arrow. Ignore the overlap instead.
    if (saving === "theme") {
      return;
    }
    await persist({ theme_override: mode }, "theme");
    applyThemeOverride(mode);
  };

  const onSaveShortcut = async () => {
    const trimmed = shortcutDraft.trim();
    if (trimmed.length === 0 || trimmed.length > 64) {
      flashStatus(tDesk("status_shortcut_invalid"));
      return;
    }
    const ok = await persist({ global_shortcut: trimmed }, "shortcut");
    if (ok) {
      const bound = await registerGlobalShortcut(trimmed);
      flashStatus(
        bound
          ? tDesk("status_shortcut_updated")
          : tDesk("status_shortcut_unbound")
      );
    }
  };

  const onTestTouchId = async () => {
    setTouchIdBusy(true);
    try {
      const ok = await authenticateTouchId(tDesk("touchid_reason_test"));
      if (ok === true) {
        flashStatus(tDesk("status_touchid_succeeded"));
      } else if (ok === false) {
        flashStatus(tDesk("status_touchid_cancelled"));
      } else {
        flashStatus(tDesk("status_touchid_unavailable"));
      }
    } finally {
      setTouchIdBusy(false);
    }
  };

  const onCopyDiagnostics = async () => {
    const report = await getDiagnosticsReport();
    if (!report) {
      flashStatus(tDesk("status_diagnostics_failed"));
      return;
    }
    try {
      await navigator.clipboard.writeText(report);
      flashStatus(tDesk("status_diagnostics_copied_clipboard"));
    } catch {
      // Fallback: drop into a textarea the user can copy manually. Rare,
      // but the Tauri webview's clipboard permission might not be granted.
      const ta = document.createElement("textarea");
      ta.value = report;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
      flashStatus(tDesk("status_diagnostics_copied"));
    }
  };

  // ---- render -------------------------------------------------------------

  if (inDesktop === null) {
    return null; // waiting on mount
  }
  if (!inDesktop) {
    return null; // running in a web browser, nothing to show
  }

  const disabled = (key: string) => saving === key;

  return (
    <section
      aria-labelledby="desktop-app-heading"
      className="settings-section desktop-app-section"
      id="desktop-app"
    >
      <h2 className="settings-section-title" id="desktop-app-heading">
        {tDesk("heading")}
      </h2>
      <p className="settings-section-subtitle">{tDesk("subhead")}</p>

      {/* --- Launch & window --------------------------------------------- */}
      <section className="settings-subsection">
        <header className="settings-subsection-header">
          <h3 className="settings-subsection-title">
            {tDesk("section_launch")}
          </h3>
        </header>

        <div className="desktop-app-rows">
          <ToggleRow
            checked={settings.autostart}
            disabled={disabled("autostart")}
            help={tDesk("autostart_help")}
            label={tDesk("autostart_label")}
            onChange={onToggleAutostart}
          />
          <ToggleRow
            checked={settings.launch_hidden}
            disabled={disabled("launch_hidden")}
            help={tDesk("launch_hidden_help")}
            label={tDesk("launch_hidden_label")}
            onChange={onToggleLaunchHidden}
          />
          <ToggleRow
            checked={settings.hide_dock}
            disabled={disabled("hide_dock")}
            help={tDesk("hide_dock_help")}
            label={tDesk("hide_dock_label")}
            onChange={onToggleHideDock}
          />
          {/* Menu-bar tray icon — show/hide live. Default on. When off, the
              tray icon disappears from the macOS menu bar and the only way
              to bring the window back is via the Dock (or `open` from
              Terminal). The server + scheduler keep running either
              way; this is purely about the visible affordance. */}
          <ToggleRow
            checked={settings.tray_visible}
            disabled={disabled("tray_visible")}
            help={tDesk("tray_visible_help")}
            label={tDesk("tray_visible_label")}
            onChange={onToggleTrayVisible}
          />
        </div>
      </section>

      {/* --- Notifications ----------------------------------------------- */}
      <section className="settings-subsection">
        <header className="settings-subsection-header">
          <h3 className="settings-subsection-title">
            {tDesk("section_notifications")}
          </h3>
        </header>

        <ToggleRow
          checked={settings.native_notifications}
          disabled={disabled("native_notifications")}
          help={tDesk("native_notifs_help")}
          label={tDesk("native_notifs_label")}
          onChange={onToggleNativeNotifications}
        />
      </section>

      {/* --- Global shortcut & URL scheme -------------------------------- */}
      <section className="settings-subsection">
        <header className="settings-subsection-header">
          <h3 className="settings-subsection-title">
            {tDesk("section_keyboard")}
          </h3>
        </header>

        <div className="settings-field">
          <label className="settings-field-label" htmlFor="desktop-shortcut">
            {tDesk("shortcut_label")}
          </label>
          <span className="settings-field-help" id="desktop-shortcut-help">
            {tDesk("shortcut_help_pre")}
            <code>CmdOrCtrl+Shift+P</code>
            {tDesk("shortcut_help_or")}
            <code>Alt+Space</code>
            {tDesk("shortcut_help_post")}
          </span>
          <div className="desktop-app-inline">
            <input
              aria-describedby="desktop-shortcut-help"
              autoCapitalize="off"
              autoCorrect="off"
              className="settings-input desktop-app-mono"
              disabled={disabled("shortcut")}
              id="desktop-shortcut"
              onChange={(e) => setShortcutDraft(e.target.value)}
              spellCheck={false}
              type="text"
              value={shortcutDraft}
            />
            <button
              className="btn btn-secondary btn-sm"
              disabled={
                disabled("shortcut") ||
                shortcutDraft.trim() === settings.global_shortcut
              }
              onClick={onSaveShortcut}
              type="button"
            >
              {tDesk("shortcut_apply")}
            </button>
          </div>
        </div>

        <p className="settings-field-help desktop-app-note">
          {tDesk("url_scheme_pre")}
          <code>privacytracker://app/&lt;id&gt;</code>
          {tDesk("url_scheme_post")}
        </p>
      </section>

      {/* --- Security ---------------------------------------------------- */}
      <section className="settings-subsection">
        <header className="settings-subsection-header">
          <h3 className="settings-subsection-title">
            {tDesk("section_security")}
          </h3>
        </header>

        <div className="desktop-app-rows">
          <ToggleRow
            checked={settings.require_unlock}
            disabled={disabled("require_unlock")}
            help={tDesk("require_unlock_help")}
            label={tDesk("require_unlock_label")}
            onChange={onToggleRequireUnlock}
          />

          <div className="settings-field">
            <label className="settings-field-label" htmlFor="auto-lock">
              {tDesk("auto_lock_label")}
            </label>
            <span className="settings-field-help" id="auto-lock-help">
              {tDesk("auto_lock_help_pre")}
              <code>0</code>
              {tDesk("auto_lock_help_post")}
            </span>
            <div className="desktop-app-inline">
              <input
                aria-describedby="auto-lock-help"
                className="settings-input desktop-app-number"
                disabled={disabled("auto_lock") || !settings.require_unlock}
                id="auto-lock"
                max={1440}
                min={0}
                onChange={(e) => onAutoLockChange(e.target.value)}
                step={5}
                type="number"
                value={settings.auto_lock_idle_minutes}
              />
              <button
                className="btn btn-secondary btn-sm"
                disabled={touchIdBusy}
                onClick={onTestTouchId}
                type="button"
              >
                {touchIdBusy ? tDesk("touchid_waiting") : tDesk("touchid_test")}
              </button>
            </div>
          </div>
        </div>
      </section>

      {/* --- Appearance -------------------------------------------------- */}
      <section className="settings-subsection">
        <header className="settings-subsection-header">
          <h3 className="settings-subsection-title">
            {tDesk("section_appearance")}
          </h3>
        </header>

        <div className="settings-field">
          <span className="settings-field-label" id="theme-heading">
            {tDesk("theme_label")}
          </span>
          {/* Native radios, visually hidden, inside segmented-toggle pills:
              the arrow-key behaviour and radiogroup semantics come from the
              browser, the look from the shared filter control. */}
          <div
            aria-labelledby="theme-heading"
            className="segmented-toggle desktop-app-theme"
            role="radiogroup"
          >
            {(["system", "light", "dark"] as ThemeMode[]).map((mode) => (
              <label
                className={`segmented-toggle-btn${
                  settings.theme_override === mode ? " is-active" : ""
                }`}
                key={mode}
              >
                <input
                  checked={settings.theme_override === mode}
                  className="sr-only"
                  name="theme-override"
                  onChange={() => onThemeChange(mode)}
                  type="radio"
                  value={mode}
                />
                {mode === "system"
                  ? tDesk("theme_system")
                  : mode === "light"
                    ? tDesk("theme_light")
                    : tDesk("theme_dark")}
              </label>
            ))}
          </div>
        </div>
      </section>

      {/* --- Diagnostics -------------------------------------------------- */}
      <section className="settings-subsection">
        <header className="settings-subsection-header">
          <h3 className="settings-subsection-title">
            {tDesk("section_diagnostics")}
          </h3>
        </header>

        <div className="desktop-app-inline">
          <button
            className="btn btn-secondary btn-sm"
            onClick={() => {
              openDataDir();
            }}
            type="button"
          >
            {tDesk("show_data_folder")}
          </button>
          <button
            className="btn btn-secondary btn-sm"
            onClick={() => {
              openLogDir();
            }}
            type="button"
          >
            {tDesk("show_log_folder")}
          </button>
          <button
            className="btn btn-secondary btn-sm"
            onClick={onCopyDiagnostics}
            type="button"
          >
            {tDesk("copy_diagnostics")}
          </button>
          <button
            className="btn btn-secondary btn-sm"
            onClick={() => {
              toggleDevtools();
            }}
            type="button"
          >
            {tDesk("toggle_devtools")}
          </button>
        </div>
        <p className="settings-field-help desktop-app-note">
          {tDesk("diagnostics_help_pre")}
          <code>privacy.db</code>
          {tDesk("diagnostics_help_post")}
        </p>
      </section>

      {status && (
        <p
          aria-live="polite"
          className="settings-field-help desktop-app-status"
          role="status"
        >
          {status}
        </p>
      )}
    </section>
  );
}

/** One checkbox setting: the shared settings row, label, then help text. */
function ToggleRow({
  checked,
  disabled,
  help,
  label,
  onChange,
}: {
  checked: boolean;
  disabled: boolean;
  help: string;
  label: string;
  onChange: (next: boolean) => void;
}) {
  return (
    <label className="settings-checkbox-row">
      <input
        checked={checked}
        className="settings-checkbox"
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        type="checkbox"
      />
      <span className="desktop-app-row-text">
        <span className="desktop-app-row-label">{label}</span>
        <span className="settings-field-help">{help}</span>
      </span>
    </label>
  );
}
