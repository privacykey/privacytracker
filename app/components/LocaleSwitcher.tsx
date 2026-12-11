"use client";

/**
 * LocaleSwitcher — segmented pill that swaps the UI language.
 *
 * Mounts inside Settings → Language. Reads the active locale synchronously
 * from `LocaleProvider` (no `/api/locale` probe or mount flicker), persists
 * changes to `POST /api/locale`, and swaps the active message bundle in place
 * without a hard page reload.
 */

import { useTranslations } from "next-intl";
import { useState } from "react";
import type { SupportedLocale } from "@/i18n";
import { useLocaleSwitcher } from "./LocaleProvider";

interface LocaleOption {
  code: SupportedLocale;
  label: string;
  /** Native-language label so the user can find it even if the current
   *  UI is in a language they don't read. e.g. a Chinese user looking
   *  at the English UI can still spot "中文". */
  nativeLabel: string;
}

const LOCALE_OPTIONS: readonly LocaleOption[] = [
  { code: "en", label: "English", nativeLabel: "English" },
  { code: "zh", label: "中文", nativeLabel: "中文" },
];

export default function LocaleSwitcher() {
  const tFooter = useTranslations("footer");
  const { locale: active, setLocale } = useLocaleSwitcher();
  const [busy, setBusy] = useState(false);

  async function switchTo(locale: SupportedLocale) {
    if (busy || locale === active) {
      return;
    }
    setBusy(true);
    try {
      const res = await fetch("/api/locale", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ locale }),
      });
      if (!res.ok) {
        throw new Error("locale switch rejected");
      }
      await setLocale(locale);
    } catch (err) {
      console.error("[LocaleSwitcher] switch failed:", err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      aria-label={tFooter("language_label")}
      className="locale-switcher"
      role="group"
    >
      {LOCALE_OPTIONS.map((option) => {
        const isActive = option.code === active;
        return (
          <button
            aria-pressed={isActive}
            className={`locale-switcher__option ${isActive ? "is-active" : ""}`}
            disabled={busy}
            key={option.code}
            onClick={() => void switchTo(option.code)}
            title={option.nativeLabel}
            type="button"
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
