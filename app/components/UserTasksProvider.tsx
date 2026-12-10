"use client";

import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { isDesktop } from "../../lib/desktop";
import type { OptInCandidate, ResolvedTask, UserTaskId } from "../../lib/tasks";

/**
 * Shared client-side store for the user-tasks feature. Mounted in
 * `app/layout.tsx` so the inline panel (HomeView) and the nav icon
 * (Nav) read the same state — without two parallel fetches racing or
 * showing stale data after a mutation.
 *
 * Polling cadence: 60s. State changes are user-initiated, so the only
 * reason to poll is "another tab on the same machine flipped a task."
 * Tight cadence isn't worth the request volume; the in-process refresh
 * event covers same-tab mutations.
 */

interface UserTasksContextValue {
  /** Tasks marked `optInOnly` that the user can add via the chip tray. */
  candidates: OptInCandidate[];
  dismissTask: (id: UserTaskId) => Promise<void>;
  loading: boolean;
  /**
   * Why the last mutation failed, or null when the last one succeeded.
   * `status` is the HTTP status (0 for network errors). Consumers render
   * this near the task list — 401/403 means the proxy security gate
   * rejected the write (non-local host without the admin token), which
   * users can fix via the Settings → Deployment login.
   */
  mutationError: { status: number } | null;
  optInTask: (id: UserTaskId) => Promise<void>;
  /** Has the first fetch completed? Lets surfaces avoid a flash of
   *  "all tasks pending" when they actually render before the API resolves. */
  ready: boolean;
  refresh: () => Promise<void>;
  startTask: (
    id: UserTaskId,
    opts?: { missingPrerequisite?: UserTaskId }
  ) => Promise<void>;
  tasks: ResolvedTask[];
}

const UserTasksContext = createContext<UserTasksContextValue | null>(null);

interface UserTasksProviderProps {
  children: ReactNode;
  /** Server-resolved initial state. Avoids the flash-of-empty on first
   *  paint of HomeView. Optional — surfaces that don't ship initial state
   *  hydrate via the first `/api/user-tasks` GET. */
  initialTasks?: ResolvedTask[];
}

const POLL_INTERVAL_MS = 60_000;
const REFRESH_EVENT = "user-tasks:refresh";

export function UserTasksProvider({
  children,
  initialTasks,
}: UserTasksProviderProps) {
  const [tasks, setTasks] = useState<ResolvedTask[]>(initialTasks ?? []);
  const [candidates, setCandidates] = useState<OptInCandidate[]>([]);
  const [ready, setReady] = useState<boolean>(Boolean(initialTasks?.length));
  const [loading, setLoading] = useState<boolean>(false);
  const [mutationError, setMutationError] = useState<{
    status: number;
  } | null>(null);
  const desktopRef = useRef<boolean>(false);

  // Snapshot the runtime environment once. `isDesktop()` is stable for
  // the life of the page — Tauri's globals don't appear and disappear.
  useEffect(() => {
    desktopRef.current = isDesktop();
  }, []);

  const fetchTasks = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/user-tasks", { cache: "no-store" });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const json = (await res.json()) as {
        tasks: ResolvedTask[];
        candidates?: OptInCandidate[];
      };
      setTasks(json.tasks ?? []);
      setCandidates(json.candidates ?? []);
      setReady(true);
    } catch (error) {
      console.warn("[user-tasks] fetch failed:", error);
    } finally {
      setLoading(false);
    }
  }, []);

  // Initial hydration when no server-side initialTasks were passed.
  useEffect(() => {
    if (initialTasks && initialTasks.length > 0) {
      return;
    }
    void fetchTasks();
  }, [fetchTasks, initialTasks]);

  // Background poll (paused while tab is hidden). Cleared on unmount.
  useEffect(() => {
    const id = window.setInterval(() => {
      if (!document.hidden) {
        void fetchTasks();
      }
    }, POLL_INTERVAL_MS);
    const onVisibility = () => {
      if (!document.hidden) {
        void fetchTasks();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [fetchTasks]);

  // Same-tab invalidation — components fire this when they know a mutation
  // just landed (e.g. starting a task) and want the panel to refresh
  // immediately rather than waiting for the next poll.
  useEffect(() => {
    const onRefresh = () => void fetchTasks();
    window.addEventListener(REFRESH_EVENT, onRefresh);
    return () => window.removeEventListener(REFRESH_EVENT, onRefresh);
  }, [fetchTasks]);

  const applyMutationResponse = useCallback(
    (json: { tasks?: ResolvedTask[]; candidates?: OptInCandidate[] }) => {
      setTasks(json.tasks ?? []);
      setCandidates(json.candidates ?? []);
    },
    []
  );

  // Shared POST runner for the three mutations. Failures land in
  // `mutationError` so the task surfaces can explain a click that did
  // nothing — previously a gate-rejected 401 only reached the console
  // and the row silently stayed put. A later successful mutation (or
  // the gate unlocking) clears the message.
  const runMutation = useCallback(
    async (label: string, body: Record<string, unknown>) => {
      try {
        const res = await fetch("/api/user-tasks", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        if (!res.ok) {
          console.warn(`[user-tasks] ${label} failed: HTTP ${res.status}`);
          setMutationError({ status: res.status });
          return;
        }
        setMutationError(null);
        applyMutationResponse(await res.json());
      } catch (error) {
        console.warn(`[user-tasks] ${label} failed:`, error);
        setMutationError({ status: 0 });
      }
    },
    [applyMutationResponse]
  );

  const startTask = useCallback(
    (id: UserTaskId, opts?: { missingPrerequisite?: UserTaskId }) =>
      runMutation("startTask", {
        id,
        action: "start",
        missingPrerequisite: opts?.missingPrerequisite,
      }),
    [runMutation]
  );

  const dismissTask = useCallback(
    (id: UserTaskId) => runMutation("dismissTask", { id, action: "dismiss" }),
    [runMutation]
  );

  const optInTask = useCallback(
    (id: UserTaskId) => runMutation("optInTask", { id, action: "opt_in" }),
    [runMutation]
  );

  // Refine the task list with the runtime `isDesktop` flag. The server
  // resolver passes `isDesktop: false` (it can't inspect the client
  // runtime), so the setup_background_mode task is server-omitted on
  // every request — we never need to *hide* a task here, only realise
  // that we're on web and accept the omission as correct. This is a
  // placeholder for forward-compat: if we later add tasks that should
  // appear *only* in non-Tauri environments, the refinement happens here.
  const refinedTasks = useMemo(() => {
    // No-op for the v1 task set. The server response already excludes
    // setup_background_mode for web; on desktop a future provider iteration
    // can include it by passing `isDesktop=true` to the API.
    return tasks;
  }, [tasks]);

  const value = useMemo<UserTasksContextValue>(
    () => ({
      tasks: refinedTasks,
      candidates,
      loading,
      mutationError,
      ready,
      startTask,
      dismissTask,
      optInTask,
      refresh: fetchTasks,
    }),
    [
      refinedTasks,
      candidates,
      loading,
      mutationError,
      ready,
      startTask,
      dismissTask,
      optInTask,
      fetchTasks,
    ]
  );

  return (
    <UserTasksContext.Provider value={value}>
      {children}
    </UserTasksContext.Provider>
  );
}

export function useUserTasks(): UserTasksContextValue {
  const ctx = useContext(UserTasksContext);
  if (!ctx) {
    // Defensive fallback so child components that mount outside the
    // provider (sample mode, error boundaries) don't crash — they get
    // an empty list and no-op mutators. Mounting the provider in
    // app/layout.tsx is the supported path.
    return {
      tasks: [],
      candidates: [],
      loading: false,
      mutationError: null,
      ready: false,
      startTask: async () => {},
      dismissTask: async () => {},
      optInTask: async () => {},
      refresh: async () => {},
    };
  }
  return ctx;
}

/** Fire a same-tab refresh event from anywhere. Used by surfaces that
 *  mutate task state outside the provider (e.g. the inline panel
 *  triggering its own re-poll after a click). */
export function emitUserTasksRefresh(): void {
  if (typeof window === "undefined") {
    return;
  }
  window.dispatchEvent(new Event(REFRESH_EVENT));
}
