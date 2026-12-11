"use client";

import { NextIntlClientProvider } from "next-intl";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import {
  DEFAULT_LOCALE,
  isSupportedLocale,
  LOCALE_COOKIE,
  type SupportedLocale,
} from "@/lib/locale";
import { preloadFlagBundle } from "@/lib/use-flag-bundle";
import "./loading-shell.css";

/**
 * Client-side locale resolution (Rust-core Phase 0, layout batch).
 *
 * Reads the `NEXT_LOCALE` cookie in the browser, kicks off the locale chunk
 * import AND `/api/feature-flags` preload in parallel, and renders a neutral
 * text-free skeleton until the locale bundle lands. Also exposes an in-place
 * `setLocale` helper via context so switching language never requires a hard
 * page reload.
 */

type Messages = Record<string, unknown>;

const CLIENT_TIME_ZONE =
  typeof Intl === "undefined"
    ? "UTC"
    : Intl.DateTimeFormat().resolvedOptions().timeZone;

const loadedMessagesCache = new Map<SupportedLocale, Messages>();

interface LocaleSwitchContextValue {
  locale: SupportedLocale;
  setLocale: (next: SupportedLocale) => Promise<void>;
}

const LocaleSwitchContext = createContext<LocaleSwitchContextValue>({
  locale: DEFAULT_LOCALE,
  setLocale: async () => {},
});

export function useLocaleSwitcher(): LocaleSwitchContextValue {
  return useContext(LocaleSwitchContext);
}

function readCookieLocale(): SupportedLocale {
  if (typeof document === "undefined") {
    return DEFAULT_LOCALE;
  }
  const match = document.cookie
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${LOCALE_COOKIE}=`));
  const value = match
    ? decodeURIComponent(match.slice(LOCALE_COOKIE.length + 1))
    : "";
  return isSupportedLocale(value) ? value : DEFAULT_LOCALE;
}

async function loadMessages(locale: SupportedLocale): Promise<Messages> {
  const cached = loadedMessagesCache.get(locale);
  if (cached) {
    return cached;
  }
  // Explicit branches keep the bundler to two known chunks instead of a
  // glob over locales/.
  const loaded =
    locale === "zh"
      ? ((await import("../../locales/zh.json")).default as Messages)
      : ((await import("../../locales/en.json")).default as Messages);
  loadedMessagesCache.set(locale, loaded);
  return loaded;
}

export default function LocaleProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<{
    locale: SupportedLocale;
    messages: Messages;
  } | null>(null);

  useEffect(() => {
    let live = true;
    // Start `/api/feature-flags` in parallel with the locale chunk download
    // so AppChrome finds the flag bundle warm instead of waiting sequentially.
    preloadFlagBundle();
    const locale = readCookieLocale();
    loadMessages(locale)
      .catch(async (error) => {
        console.warn("[locale] bundle load failed, falling back:", error);
        return loadMessages(DEFAULT_LOCALE);
      })
      .then((messages) => {
        if (!live) {
          return;
        }
        document.documentElement.lang = locale;
        setState({ locale, messages });
      });
    return () => {
      live = false;
    };
  }, []);

  const setLocale = useCallback(async (next: SupportedLocale) => {
    const messages = await loadMessages(next);
    if (typeof document !== "undefined") {
      document.documentElement.lang = next;
    }
    setState({ locale: next, messages });
  }, []);

  const switchCtx = useMemo<LocaleSwitchContextValue>(
    () => ({
      locale: state?.locale ?? DEFAULT_LOCALE,
      setLocale,
    }),
    [state?.locale, setLocale]
  );

  if (!state) {
    return (
      <div
        aria-busy="true"
        className="page-container loading-shell-page"
        data-testid="locale-skeleton"
        role="status"
      >
        <div aria-hidden="true" className="loading-shell-blocks">
          <span className="loading-shell-bar loading-shell-title" />
          <span className="loading-shell-bar loading-shell-line" />
          <span className="loading-shell-bar loading-shell-card" />
          <span className="loading-shell-bar loading-shell-card" />
        </div>
      </div>
    );
  }

  return (
    <LocaleSwitchContext.Provider value={switchCtx}>
      <NextIntlClientProvider
        locale={state.locale}
        messages={state.messages}
        timeZone={CLIENT_TIME_ZONE}
      >
        {children}
      </NextIntlClientProvider>
    </LocaleSwitchContext.Provider>
  );
}
