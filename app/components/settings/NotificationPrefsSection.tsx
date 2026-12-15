"use client";

/**
 * Per-type notification preferences, webhook delivery, quiet hours, and the
 * autosave-to-TaskCenter toggle.
 *
 * Anchor id `notifications` — see ./README.md on why ids are load-bearing.
 */

import { useTranslations } from "next-intl";
import type * as React from "react";
import { useState } from "react";
import { Icon } from "@/app/components/icons/Icon";
import {
  DEFAULT_NOTIFICATION_PREFS,
  matchNotificationPreset,
  NOTIFICATION_GROUP_ICONS,
  NOTIFICATION_GROUP_KEYS,
  NOTIFICATION_PRESET_KEYS,
  NOTIFICATION_PRESETS,
  NOTIFICATION_TYPE_KEYS,
  type NotificationTypeKey,
  notificationTypesInGroup,
} from "@/lib/notification-prefs";
import { useFlagValuesWithDefaults } from "@/lib/use-flag-bundle";
import type { useSettingsAutoSave } from "@/lib/use-settings-auto-save";

export type WebhookFormat = "slack" | "discord" | "teams" | "generic";
export type WebhookFrequency =
  | "immediate"
  | "daily_summary"
  | "weekly_summary"
  | "off";

export interface NotificationDeliveryProps {
  onSaveQuietHours: (start: string, end: string) => Promise<void>;
  onSaveWebhook: (next: {
    url: string;
    format: WebhookFormat;
    frequency: WebhookFrequency;
  }) => Promise<void>;
  quietHoursEnd: string;
  quietHoursStart: string;
  savingQuietHours: boolean;
  savingWebhook: boolean;
  setQuietHoursEnd: (v: string) => void;
  setQuietHoursStart: (v: string) => void;
  setWebhookFormat: (v: WebhookFormat) => void;
  setWebhookFrequency: (v: WebhookFrequency) => void;
  setWebhookUrl: (v: string) => void;
  webhookFormat: WebhookFormat;
  webhookFrequency: WebhookFrequency;
  webhookUrl: string;
  webhookUrlSet: boolean;
}

export default function NotificationPrefsSection({
  autosaveLogToTaskCenter,
  delivery,
  notificationPrefs,
  notificationPrefsAutoSave,
  onAutosaveLogToggle,
  savedNotificationPrefs,
  scheduleNotificationPrefsSave,
  setNotificationPrefs,
}: {
  autosaveLogToTaskCenter: boolean;
  delivery?: NotificationDeliveryProps;
  notificationPrefs: Record<NotificationTypeKey, boolean>;
  notificationPrefsAutoSave: ReturnType<
    typeof useSettingsAutoSave<Record<NotificationTypeKey, boolean>>
  >;
  onAutosaveLogToggle: (next: boolean) => void;
  savedNotificationPrefs: Record<NotificationTypeKey, boolean>;
  scheduleNotificationPrefsSave: (
    next: Record<NotificationTypeKey, boolean>
  ) => void;
  setNotificationPrefs: React.Dispatch<
    React.SetStateAction<Record<NotificationTypeKey, boolean>>
  >;
}) {
  const tSections = useTranslations("settings.sections");
  const tSub = useTranslations("settings.subtitles");
  const tAria = useTranslations("settings.aria");
  const tNotifPrefs = useTranslations("notification_prefs");
  const tNotifPrefsCard = useTranslations("settings.notification_prefs_card");
  const flags = useFlagValuesWithDefaults(["flag.notifications.quiet_hours"]);
  const quietHoursFlagOn = flags["flag.notifications.quiet_hours"] === "on";

  const activePreset = matchNotificationPreset(notificationPrefs);
  const applyPrefs = (next: Record<NotificationTypeKey, boolean>) => {
    setNotificationPrefs(next);
    scheduleNotificationPrefsSave(next);
  };
  const setGroup = (keys: readonly NotificationTypeKey[], on: boolean) => {
    const next = { ...notificationPrefs };
    for (const key of keys) {
      next[key] = on;
    }
    applyPrefs(next);
  };

  const [testingWebhook, setTestingWebhook] = useState(false);
  const [webhookTestStatus, setWebhookTestStatus] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);

  const handleTestWebhook = async () => {
    if (!delivery) {
      return;
    }
    const url = delivery.webhookUrl.trim();
    if (!url || url === "__SET__" || url.includes("•••")) {
      setWebhookTestStatus({
        ok: false,
        message: tNotifPrefsCard("webhook_test_need_url"),
      });
      return;
    }
    setTestingWebhook(true);
    setWebhookTestStatus(null);
    try {
      const res = await fetch("/api/notifications/webhook-test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url, format: delivery.webhookFormat }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        status?: number;
        detail?: string;
        error?: string;
      };
      if (res.ok && data.ok) {
        setWebhookTestStatus({
          ok: true,
          message: tNotifPrefsCard("webhook_test_ok", {
            status: data.status ?? 200,
          }),
        });
      } else {
        setWebhookTestStatus({
          ok: false,
          message: tNotifPrefsCard("webhook_test_failed", {
            detail: data.detail ?? data.error ?? `HTTP ${res.status}`,
          }),
        });
      }
    } catch (err) {
      setWebhookTestStatus({
        ok: false,
        message: tNotifPrefsCard("webhook_test_failed", {
          detail: err instanceof Error ? err.message : "network error",
        }),
      });
    } finally {
      setTestingWebhook(false);
    }
  };

  return (
    <div className="settings-section" id="notifications">
      <h2 className="settings-section-title">{tSections("notifications")}</h2>
      <p className="settings-section-subtitle">{tSub("notifications")}</p>

      {/* Quick setup: whole-set shortcuts so nobody has to reason about
          nine switches to get "just privacy changes". Any single edit
          below reads as Custom. */}
      <div
        aria-label={tNotifPrefsCard("presets_aria")}
        className="notification-presets"
        role="group"
      >
        <span className="notification-presets-label">
          {tNotifPrefsCard("presets_label")}
        </span>
        <div className="notification-presets-pills">
          {NOTIFICATION_PRESET_KEYS.map((preset) => {
            const active = activePreset === preset;
            return (
              <button
                aria-pressed={active}
                className={`notification-preset-pill${active ? " is-active" : ""}`}
                disabled={notificationPrefsAutoSave.saving}
                key={preset}
                onClick={() => applyPrefs({ ...NOTIFICATION_PRESETS[preset] })}
                type="button"
              >
                {active && <span aria-hidden="true">✓ </span>}
                {tNotifPrefsCard(`presets.${preset}`)}
              </button>
            );
          })}
          {activePreset === null && (
            <span className="notification-preset-custom">
              {tNotifPrefsCard("presets.custom")}
            </span>
          )}
        </div>
        <p className="notification-presets-help">
          {tNotifPrefsCard(
            `presets.${activePreset ?? "custom"}_desc` as "presets.custom_desc"
          )}
        </p>
      </div>

      <div
        aria-label={tAria("notification_types")}
        className="notification-prefs-list"
        role="group"
      >
        {NOTIFICATION_GROUP_KEYS.map((group) => {
          const keys = notificationTypesInGroup(group);
          const onCount = keys.filter((key) => notificationPrefs[key]).length;
          const headingId = `notif-pref-group-${group}`;
          return (
            <section
              aria-labelledby={headingId}
              className={`notification-prefs-group notification-prefs-group-${group}`}
              key={group}
            >
              <div className="notification-prefs-group-head">
                <h3 className="notification-prefs-group-title" id={headingId}>
                  <Icon name={NOTIFICATION_GROUP_ICONS[group]} />
                  {tNotifPrefsCard(`groups.${group}`)}
                </h3>
                <span className="notification-prefs-group-count">
                  {tNotifPrefsCard("groups.count_on", {
                    on: onCount,
                    total: keys.length,
                  })}
                </span>
                {keys.length > 1 && (
                  <span className="notification-prefs-group-actions">
                    <button
                      className="btn btn-ghost btn-sm"
                      disabled={
                        onCount === keys.length ||
                        notificationPrefsAutoSave.saving
                      }
                      onClick={() => setGroup(keys, true)}
                      type="button"
                    >
                      {tNotifPrefsCard("groups.all_on")}
                    </button>
                    <button
                      className="btn btn-ghost btn-sm"
                      disabled={
                        onCount === 0 || notificationPrefsAutoSave.saving
                      }
                      onClick={() => setGroup(keys, false)}
                      type="button"
                    >
                      {tNotifPrefsCard("groups.all_off")}
                    </button>
                  </span>
                )}
              </div>
              <p className="notification-prefs-group-desc">
                {tNotifPrefsCard(`groups.${group}_desc`)}
              </p>
              {keys.map((key) => {
                const enabled = notificationPrefs[key];
                const inputId = `notif-pref-${key}`;
                const tKey = key.replace(
                  /[A-Z]/g,
                  (m) => `_${m.toLowerCase()}`
                );
                return (
                  <label
                    className="notification-prefs-row"
                    htmlFor={inputId}
                    key={key}
                  >
                    <input
                      checked={enabled}
                      className="notification-prefs-toggle"
                      id={inputId}
                      onChange={(event) =>
                        applyPrefs({
                          ...notificationPrefs,
                          [key]: event.target.checked,
                        })
                      }
                      type="checkbox"
                    />
                    <span className="notification-prefs-copy">
                      <span className="notification-prefs-label">
                        {tNotifPrefs(`${tKey}_label`)}
                      </span>
                      <span className="notification-prefs-description">
                        {tNotifPrefs(`${tKey}_desc`)}
                      </span>
                      <span className="notification-prefs-example">
                        {tNotifPrefs(`${tKey}_example`)}
                      </span>
                    </span>
                  </label>
                );
              })}
            </section>
          );
        })}
      </div>

      <div
        style={{
          display: "flex",
          gap: 10,
          alignItems: "center",
          flexWrap: "wrap",
          marginTop: 14,
        }}
      >
        <button
          className="btn btn-ghost"
          disabled={
            notificationPrefsAutoSave.saving ||
            NOTIFICATION_TYPE_KEYS.every(
              (key) =>
                notificationPrefs[key] === DEFAULT_NOTIFICATION_PREFS[key]
            )
          }
          onClick={() => applyPrefs({ ...DEFAULT_NOTIFICATION_PREFS })}
          type="button"
        >
          {tNotifPrefsCard("reset_defaults")}
        </button>
        {NOTIFICATION_TYPE_KEYS.every(
          (key) => notificationPrefs[key] === savedNotificationPrefs[key]
        ) && (
          <span style={{ fontSize: 13, color: "var(--text-2)" }}>
            {tNotifPrefsCard("up_to_date")}
          </span>
        )}
      </div>

      {delivery && (
        <div
          style={{
            marginTop: 22,
            paddingTop: 18,
            borderTop: "1px solid var(--border)",
          }}
        >
          <h3 style={{ fontSize: 15, fontWeight: 600, margin: "0 0 4px" }}>
            {tNotifPrefsCard("webhook_title")}
          </h3>
          <p
            className="settings-field-help"
            style={{ marginTop: 0, marginBottom: 12 }}
          >
            {tNotifPrefsCard("webhook_help")}
          </p>

          <div
            style={{
              display: "grid",
              gap: 10,
              maxWidth: 560,
            }}
          >
            <label className="settings-field" htmlFor="notif-webhook-url">
              <span className="settings-field-label">
                {tNotifPrefsCard("webhook_url_label")}
              </span>
              <input
                className="settings-input"
                id="notif-webhook-url"
                onChange={(e) => {
                  delivery.setWebhookUrl(e.target.value);
                  setWebhookTestStatus(null);
                }}
                placeholder={
                  delivery.webhookUrlSet
                    ? tNotifPrefsCard("webhook_url_configured_placeholder")
                    : tNotifPrefsCard("webhook_url_placeholder")
                }
                type="url"
                value={delivery.webhookUrl}
              />
            </label>

            <div
              className="settings-field-inline"
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
                gap: 10,
              }}
            >
              <label className="settings-field" htmlFor="notif-webhook-format">
                <span className="settings-field-label">
                  {tNotifPrefsCard("webhook_format_label")}
                </span>
                <select
                  className="settings-input settings-select"
                  id="notif-webhook-format"
                  onChange={(e) =>
                    delivery.setWebhookFormat(e.target.value as WebhookFormat)
                  }
                  value={delivery.webhookFormat}
                >
                  <option value="slack">
                    {tNotifPrefsCard("webhook_format_slack")}
                  </option>
                  <option value="discord">
                    {tNotifPrefsCard("webhook_format_discord")}
                  </option>
                  <option value="teams">
                    {tNotifPrefsCard("webhook_format_teams")}
                  </option>
                  <option value="generic">
                    {tNotifPrefsCard("webhook_format_generic")}
                  </option>
                </select>
              </label>

              <label
                className="settings-field"
                htmlFor="notif-webhook-frequency"
              >
                <span className="settings-field-label">
                  {tNotifPrefsCard("webhook_frequency_label")}
                </span>
                <select
                  className="settings-input settings-select"
                  id="notif-webhook-frequency"
                  onChange={(e) =>
                    delivery.setWebhookFrequency(
                      e.target.value as WebhookFrequency
                    )
                  }
                  value={delivery.webhookFrequency}
                >
                  <option value="immediate">
                    {tNotifPrefsCard("webhook_freq_immediate")}
                  </option>
                  <option value="daily_summary">
                    {tNotifPrefsCard("webhook_freq_daily")}
                  </option>
                  <option value="weekly_summary">
                    {tNotifPrefsCard("webhook_freq_weekly")}
                  </option>
                  <option value="off">
                    {tNotifPrefsCard("webhook_freq_off")}
                  </option>
                </select>
              </label>
            </div>

            <div
              style={{
                display: "flex",
                gap: 8,
                alignItems: "center",
                flexWrap: "wrap",
              }}
            >
              <button
                className="btn btn-primary btn-sm"
                disabled={delivery.savingWebhook}
                onClick={() =>
                  void delivery.onSaveWebhook({
                    url: delivery.webhookUrl,
                    format: delivery.webhookFormat,
                    frequency: delivery.webhookFrequency,
                  })
                }
                type="button"
              >
                {delivery.savingWebhook
                  ? tNotifPrefsCard("webhook_saving")
                  : tNotifPrefsCard("webhook_save")}
              </button>
              <button
                className="btn btn-secondary btn-sm"
                disabled={testingWebhook || delivery.savingWebhook}
                onClick={() => void handleTestWebhook()}
                type="button"
              >
                {testingWebhook
                  ? tNotifPrefsCard("webhook_testing")
                  : tNotifPrefsCard("webhook_test")}
              </button>
              {delivery.webhookUrlSet && (
                <button
                  className="btn btn-ghost btn-sm"
                  disabled={delivery.savingWebhook}
                  onClick={() => {
                    delivery.setWebhookUrl("");
                    void delivery.onSaveWebhook({
                      url: "",
                      format: delivery.webhookFormat,
                      frequency: delivery.webhookFrequency,
                    });
                  }}
                  type="button"
                >
                  {tNotifPrefsCard("webhook_clear")}
                </button>
              )}
            </div>

            {webhookTestStatus && (
              <p
                aria-live="polite"
                className={`settings-field-status ${webhookTestStatus.ok ? "settings-field-status-ok" : "settings-field-status-err"}`}
                role="status"
                style={{ margin: 0 }}
              >
                {webhookTestStatus.message}
              </p>
            )}
          </div>
        </div>
      )}

      {delivery && quietHoursFlagOn && (
        <div
          style={{
            marginTop: 22,
            paddingTop: 18,
            borderTop: "1px solid var(--border)",
          }}
        >
          <h3 style={{ fontSize: 15, fontWeight: 600, margin: "0 0 4px" }}>
            {tNotifPrefsCard("quiet_hours_title")}
          </h3>
          <p
            className="settings-field-help"
            style={{ marginTop: 0, marginBottom: 12 }}
          >
            {tNotifPrefsCard("quiet_hours_help")}
          </p>
          <div
            className="settings-field-inline"
            style={{
              display: "flex",
              gap: 10,
              alignItems: "flex-end",
              flexWrap: "wrap",
            }}
          >
            <label className="settings-field" htmlFor="notif-quiet-start">
              <span className="settings-field-label">
                {tNotifPrefsCard("quiet_hours_start")}
              </span>
              <input
                className="settings-input"
                id="notif-quiet-start"
                onChange={(e) => delivery.setQuietHoursStart(e.target.value)}
                type="time"
                value={delivery.quietHoursStart}
              />
            </label>
            <label className="settings-field" htmlFor="notif-quiet-end">
              <span className="settings-field-label">
                {tNotifPrefsCard("quiet_hours_end")}
              </span>
              <input
                className="settings-input"
                id="notif-quiet-end"
                onChange={(e) => delivery.setQuietHoursEnd(e.target.value)}
                type="time"
                value={delivery.quietHoursEnd}
              />
            </label>
            <button
              className="btn btn-primary btn-sm"
              disabled={delivery.savingQuietHours}
              onClick={() =>
                void delivery.onSaveQuietHours(
                  delivery.quietHoursStart,
                  delivery.quietHoursEnd
                )
              }
              type="button"
            >
              {tNotifPrefsCard("quiet_hours_save")}
            </button>
            {(delivery.quietHoursStart || delivery.quietHoursEnd) && (
              <button
                className="btn btn-ghost btn-sm"
                disabled={delivery.savingQuietHours}
                onClick={() => {
                  delivery.setQuietHoursStart("");
                  delivery.setQuietHoursEnd("");
                  void delivery.onSaveQuietHours("", "");
                }}
                type="button"
              >
                {tNotifPrefsCard("quiet_hours_clear")}
              </button>
            )}
          </div>
        </div>
      )}

      {/* Settings-autosave Task Center mirror */}
      <label className="settings-checkbox-row" style={{ marginTop: 18 }}>
        <input
          checked={autosaveLogToTaskCenter}
          className="settings-checkbox"
          onChange={(e) => onAutosaveLogToggle(e.target.checked)}
          type="checkbox"
        />
        <span>
          {tNotifPrefsCard("autosave_log_label")}
          <span
            className="settings-field-help"
            style={{ display: "block", marginTop: 4 }}
          >
            {tNotifPrefsCard("autosave_log_help")}
          </span>
        </span>
      </label>
    </div>
  );
}
