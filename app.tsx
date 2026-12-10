// bb-plugin-pulse — panel frontend. Compiled by `bb plugin build`.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import {
  definePluginApp,
  experimental_Icon as Icon,
  experimental_ProviderModelPicker as ProviderModelPicker,
  type ExperimentalProviderModelPickerValue,
  UrlLink,
  useBbNavigate,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
  experimental_copyToClipboard,
} from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server";
import type { Automation, ItemAction, MissedRun, PulseHistoryEntry, PulseItem, PulseRun, PulseSnapshot, QuickAction, Source } from "./types";
import { horizonOf, horizonReason, type Horizon } from "./lib/horizon";
import { boardSummary, effectiveItem, fixedLater, isActive, isNew, isNewer, logRows, nextRun, runProblem, snoozeOptions, withOverlay, type RunProblem } from "./lib/panel";
import "./app.css";
import { TaskIntegrationSettings } from "./components/task-settings";

const SOURCE_LABEL: Record<Source, string> = { slack: "Slack", gmail: "Email", calendar: "Calendar", github: "GitHub", docs: "Docs", other: "Other" };
const KIND_LABEL: Record<string, string> = {
  reply: "Reply", decision: "Decision", rsvp: "RSVP", conflict: "Conflict", deadline: "Deadline", review: "Review", followup: "Follow-up", fyi: "FYI",
};
const FILTERS: ("all" | Source)[] = ["all", "slack", "gmail", "calendar", "docs", "github", "other"];
type RunName = "hourly" | "daily" | "weekly";
type TaskStatus = "todo" | "backlog" | "done";
type TaskStatusFilter = TaskStatus | "all";
const TASK_STATUS_PILLS: { value: TaskStatusFilter; label: string }[] = [{ value: "todo", label: "Todo" }, { value: "backlog", label: "Backlog" }, { value: "done", label: "Done" }, { value: "all", label: "All" }];

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const dayFmt = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric" });

function startOfDay(d: Date): number {
  const c = new Date(d);
  c.setHours(0, 0, 0, 0);
  return c.getTime();
}

/** "now", "5m ago", "3h ago", "Thu" */
function ago(stamp: string | null | undefined): string {
  if (!stamp) return "";
  const t = Date.parse(stamp);
  if (!Number.isFinite(t)) return "";
  const m = Math.round((Date.now() - t) / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  return dayFmt.format(new Date(t));
}

/** "Today 4:00 PM", "Tomorrow 9:00 AM", "Mon, Oct 19 12:00 PM", "overdue" */
function when(stamp: string | null | undefined): { text: string; overdue: boolean; soon: boolean } | null {
  if (!stamp) return null;
  const t = Date.parse(stamp);
  if (!Number.isFinite(t)) return null;
  const d = new Date(t);
  const days = Math.round((startOfDay(d) - startOfDay(new Date())) / 86_400_000);
  const time = timeFmt.format(d);
  const text = days === 0 ? `Today ${time}` : days === 1 ? `Tomorrow ${time}` : days === -1 ? `Yesterday ${time}` : `${dayFmt.format(d)} ${time}`;
  return { text, overdue: t < Date.now(), soon: t - Date.now() < 4 * 3_600_000 };
}

/** Only web links reach an href; items written before 0.1.11 were not checked. */
function webUrl(url: string | null | undefined): string | undefined {
  return typeof url === "string" && /^https?:\/\//i.test(url) ? url : undefined;
}

const isPaused = (a: Automation) => a.paused ?? a.enabled === false;

/** `code` spans; tolerates a non-string (records written before 0.1.15 could hold `true`). */
function inlineCode(text: unknown): React.ReactNode[] {
  return String(text ?? "").split(/(`[^`]+`)/g).map((part, i) =>
    part.length > 2 && part.startsWith("`") && part.endsWith("`") ? <code key={i} className="pulse-code">{part.slice(1, -1)}</code> : part,
  );
}

// The title bar and the board render from this store, so a store write costs one pulse_snapshot, errors from
// either surface show in one place, and an out-of-order response never replaces a newer one.

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;
type Shared = { snapshot: PulseSnapshot | null; error: string; overlay: Record<string, Partial<PulseItem>>; taskDialog: { item: PulseItem; mode: "create" | "link"; recommendation: TaskRecommendation | null; trigger: HTMLElement | null } | null };
let shared: Shared = { snapshot: null, error: "", overlay: {}, taskDialog: null };
const listeners = new Set<() => void>();
const setShared = (patch: Partial<Shared>) => { shared = { ...shared, ...patch }; listeners.forEach((f) => f()); };
const subscribe = (f: () => void) => {
  listeners.add(f);
  return () => {
    listeners.delete(f);
    // Nothing of Pulse is on screen: stop polling until the next mount asks again.
    if (listeners.size === 0) {
      clearTimeout(fetchTimer); fetchTimer = undefined;
      clearTimeout(retryTimer); retryTimer = undefined;
      again = false;
    }
  };
};
/** True while `shared.error` came from a snapshot fetch, so only the next good fetch clears it. */
let fetchError = false;
/** Show (or clear) an error from an action; a background refetch then leaves it alone. */
const showError = (error: string) => { fetchError = false; setShared({ error }); };
const accept = (next: unknown) => {
  const snap = next as PulseSnapshot | null;
  if (snap && Array.isArray(snap.items) && isNewer(shared.snapshot, snap)) setShared({ snapshot: snap });
};
function openLinkedTask(key: string) {
  // The SDK URL opener uses Browser. Stay in the current BB view for this cross-plugin route:
  // a history entry plus popstate moves bb's router without reloading the window.
  const url = `/plugins/tasks/tasks/task/${encodeURIComponent(key)}`;
  if (typeof window.history?.pushState === "function" && typeof window.PopStateEvent === "function") {
    window.history.pushState(null, "", url);
    window.dispatchEvent(new window.PopStateEvent("popstate"));
  } else {
    window.location.assign(url);
  }
}
function taskSucceeded(result: unknown, itemId: string, key?: string, created = false) {
  accept(result);
  const taskKey = key ?? (result as PulseSnapshot).items.find((item) => item.id === itemId)?.taskLinks?.at(-1)?.key;
  showError("");
  toast.success(created ? `Created and linked ${taskKey ?? "task"}` : `Linked ${taskKey ?? "task"}`, {
    position: "top-right", duration: 8000,
    ...(taskKey ? { action: { label: "Open task", onClick: () => openLinkedTask(taskKey) } } : {}),
  });
}
/** The newest overlay per item: an earlier action that finishes late must not clear a later one. */
const overlayTokens = new Map<string, number>();
let overlaySeq = 0;
/** `pulse_seen` calls sent on unmount that have not answered yet. */
let seenPending = 0;
let rpcRef: Rpc | null = null;
let fetchTimer: ReturnType<typeof setTimeout> | undefined;
let inflight = false;
let again = false;
let failures = 0;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
/** Coalesce refetch requests (both components hear every signal) into one call. */
function requestRefetch(delay = 30) {
  if (fetchTimer || listeners.size === 0) return;
  fetchTimer = setTimeout(() => { fetchTimer = undefined; void fetchNow(); }, delay);
}
async function fetchNow() {
  if (!rpcRef || listeners.size === 0) return;
  if (inflight) { again = true; return; }
  inflight = true;
  try {
    accept(await rpcRef.call("pulse_snapshot", null));
    failures = 0;
    clearTimeout(retryTimer); retryTimer = undefined;
    if (fetchError) {
      fetchError = false;
      if (shared.error) setShared({ error: "" });
    }
  } catch (cause) {
    failures++;
    fetchError = true;
    setShared({ error: errorText(cause) });
    // Until a first snapshot arrives the board has nothing to show: keep trying, backing off.
    if (!shared.snapshot && listeners.size > 0) {
      clearTimeout(retryTimer);
      retryTimer = setTimeout(() => requestRefetch(0), Math.min(30_000, 1000 * 2 ** Math.min(failures - 1, 5)));
    }
  } finally {
    inflight = false;
    if (again) { again = false; requestRefetch(0); }
  }
}

/** bb's realtime connection state; "connected" where the runtime predates the hook (and in the demo). */
const useConnection: () => string = typeof useRealtimeConnectionState === "function" ? useRealtimeConnectionState : () => "connected";

function usePulse() {
  const rpc = useRpc<typeof rpcContract>();
  rpcRef = rpc;
  const state = useSyncExternalStore(subscribe, () => shared);
  useEffect(() => { requestRefetch(0); }, []);
  useRealtime("pulse-changed", () => requestRefetch());
  // Signals sent while the socket was down are lost: reconcile when it comes back.
  const connection = useConnection();
  const wasDown = useRef(false);
  useEffect(() => {
    if (connection === "reconnecting") wasDown.current = true;
    else if (connection === "connected" && wasDown.current) { wasDown.current = false; requestRefetch(0); }
  }, [connection]);
  useEffect(() => {
    const wake = () => { if (document.visibilityState !== "hidden") requestRefetch(0); };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("focus", wake);
    return () => { document.removeEventListener("visibilitychange", wake); window.removeEventListener("focus", wake); };
  }, []);
  // Re-render relative times and expired snoozes every minute.
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 60_000);
    return () => clearInterval(t);
  }, []);
  const call = useCallback(async <T,>(promise: Promise<T>): Promise<T | null> => {
    try {
      const result = await promise;
      if (shared.error) showError("");
      return result;
    } catch (cause) {
      showError(errorText(cause));
      return null;
    }
  }, []);
  const mutate = useCallback(async (promise: Promise<unknown>) => {
    const next = await call(promise);
    accept(next);
    return next !== null;
  }, [call]);
  const setError = useCallback((error: string) => showError(error), []);
  /** Show a pending click on a card. Returns the token that `clearOverlay` needs. */
  const setOverlay = useCallback((id: string, patch: Partial<PulseItem>): number => {
    const token = ++overlaySeq;
    overlayTokens.set(id, token);
    setShared({ overlay: { ...shared.overlay, [id]: patch } });
    return token;
  }, []);
  /** Drop a pending click, unless a later click on the same card has replaced it. */
  const clearOverlay = useCallback((id: string, token: number) => {
    if (overlayTokens.get(id) !== token) return;
    overlayTokens.delete(id);
    const overlay = { ...shared.overlay };
    delete overlay[id];
    setShared({ overlay });
  }, []);
  return { rpc, snapshot: state.snapshot, error: state.error, overlay: state.overlay, taskDialog: state.taskDialog, setError, setOverlay, clearOverlay, mutate, call, retry: () => requestRefetch(0) };
}

/**
 * Shared menu behaviour: outside click and Escape close it, focus moves to the first item on
 * open, ArrowUp/ArrowDown/Home/End move between items, and focus returns to the trigger on close.
 */
function useMenu() {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = useCallback((refocus = true) => { setOpen(false); if (refocus) trigger.current?.focus(); }, []);
  useEffect(() => {
    if (!open) return;
    const items = () => Array.from(root.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])') ?? []);
    items()[0]?.focus();
    const outside = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); return; }
      const list = items();
      const i = list.indexOf(document.activeElement as HTMLElement);
      if (i < 0) return; // e.g. typing in the custom snooze time
      const go = (n: number) => { e.preventDefault(); e.stopPropagation(); list[(n + list.length) % list.length]?.focus(); };
      if (e.key === "ArrowDown") go(i + 1);
      else if (e.key === "ArrowUp") go(i - 1);
      else if (e.key === "Home") go(0);
      else if (e.key === "End") go(list.length - 1);
      else if (e.key === "Tab") setOpen(false);
    };
    document.addEventListener("mousedown", outside);
    document.addEventListener("keydown", key, true);
    return () => { document.removeEventListener("mousedown", outside); document.removeEventListener("keydown", key, true); };
  }, [open, close]);
  // Keep the open list inside the pane: flip it above a trigger near the bottom edge, and pull it
  // right when it would cross the left edge. Checked on each render because the content can grow.
  const shift = useRef(0);
  useLayoutEffect(() => {
    if (!open) { shift.current = 0; return; }
    const list = root.current?.querySelector<HTMLElement>(".pulse-menu__list");
    const anchor = trigger.current?.getBoundingClientRect();
    const r = list?.getBoundingClientRect();
    if (!list || !anchor || !r || !r.width) return;
    if (r.bottom > window.innerHeight - 8 && anchor.top > window.innerHeight - anchor.bottom) list.classList.add("pulse-menu__list--up");
    const left = r.left - shift.current;
    if (left < 8) { shift.current = 8 - left; list.style.right = `${-shift.current}px`; }
  });
  return { open, setOpen, close, root, trigger, toggle: () => setOpen((v) => !v) };
}

function IconButton({ icon, label, title, primary = false, disabled = false, busy = false, onClick, btnRef, ...aria }: {
  icon: string; label: string; title?: string; primary?: boolean; disabled?: boolean; busy?: boolean; onClick: () => void;
  btnRef?: React.Ref<HTMLButtonElement>;
  "aria-haspopup"?: "menu"; "aria-expanded"?: boolean;
}) {
  return (
    <button ref={btnRef} type="button" className={`pulse-icon-btn${primary ? " pulse-icon-btn--primary" : ""}`} onClick={onClick} disabled={disabled || busy}
      aria-label={label} aria-busy={busy || undefined} data-tip={aria["aria-expanded"] ? undefined : (title ?? label)} {...aria}>
      {busy ? <span className="pulse-spinner" aria-hidden /> : <Icon name={icon} fallback="Circle" className="pulse-icon" aria-hidden />}
    </button>
  );
}

/** datetime-local value for a Date, in local time. */
const localInput = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);

function SnoozeMenu({ onPick }: { onPick: (until: string) => void }) {
  const m = useMenu();
  const [custom, setCustom] = useState<string | null>(null);
  const pick = (until: string) => { m.close(); setCustom(null); onPick(until); };
  const customOk = custom !== null && Number.isFinite(Date.parse(custom)) && Date.parse(custom) > Date.now();
  return (
    <div className="pulse-menu" ref={m.root}>
      <IconButton btnRef={m.trigger} icon="Clock" label="Snooze" onClick={() => { setCustom(null); m.toggle(); }} aria-haspopup="menu" aria-expanded={m.open} />
      {m.open ? (
        <div className="pulse-menu__list pulse-snooze-menu" role="menu" aria-label="Snooze until">
          {snoozeOptions().map((o) => (
            <button key={o.label} type="button" role="menuitem" className="pulse-menu__item" onClick={() => pick(o.until)}>{o.label}</button>
          ))}
          {custom === null ? (
            <button type="button" role="menuitem" className="pulse-menu__item" onClick={() => setCustom(localInput(new Date(Date.now() + 86_400_000)))}>Pick a time…</button>
          ) : (
            <form className="pulse-snooze-custom" onSubmit={(e) => { e.preventDefault(); if (customOk) pick(new Date(custom).toISOString()); }}>
              <input type="datetime-local" className="pulse-input" value={custom} min={localInput(new Date())} autoFocus
                onChange={(e) => setCustom(e.target.value)} aria-label="Snooze until" />
              <button type="submit" className="pulse-btn pulse-btn--small pulse-btn--primary" disabled={!customOk}>Snooze</button>
            </form>
          )}
        </div>
      ) : null}
    </div>
  );
}

/** Running / ready / failed chip for an item handed to an agent thread. Clicking opens the thread. */
function ActionChip({ item, onOpen }: { item: PulseItem; onOpen: () => void }) {
  const a = item.action;
  if (!a) return null;
  const unread = a.status !== "running" && !a.seenAt;
  const label = a.status === "running" ? "Working" : a.status === "ready" ? "Ready" : "Action failed";
  const tip = a.status === "running" ? `Agent is working since ${ago(a.startedAt)}. Open thread`
    : `${label}${a.summary ? `: ${a.summary}` : ""}. Open thread`;
  return (
    <button type="button" className={`pulse-chip pulse-chip--${a.status}${unread ? " pulse-chip--unread" : ""}`} onClick={onOpen} title={tip}
      aria-label={`${label}${unread ? " (unread)" : ""}, open action thread`}>
      {a.status === "running" ? <span className="pulse-spinner" aria-hidden /> : <Icon name={a.status === "ready" ? "pulse-sparkles" : "pulse-alert"} fallback="Circle" className="pulse-chip__icon" aria-hidden />}
      {label}
      {a.status === "ready" && a.summary ? <span className="pulse-chip__sum">{a.summary}</span> : null}
    </button>
  );
}

function destination(url: string): string {
  if (/slack\.com/.test(url)) return "Slack";
  if (/calendar|google\.com\/calendar/.test(url)) return "Calendar";
  if (/mail\.google/.test(url)) return "Gmail";
  if (/docs\.google/.test(url)) return "Docs";
  return "the link";
}

/** Sparkle menu: copy prepared text and/or open the source. Never sends: the user pastes and sends. */
type TaskCandidate = { id: string; key: string; title: string; status: string; projectId: string; labelIds: string[] };
type TaskProject = { id: string; name: string; prefix: string };
type TaskLabel = { id: string; name: string; projectId: string; color: string };
type TaskRecommendation = { match: TaskCandidate | null; related: TaskCandidate | null; suggestions: TaskCandidate[]; projects: TaskProject[] };

function QuickMenu({ item, rpc, tasksAvailable, suggestions, visible }: { item: PulseItem; rpc: Rpc; tasksAvailable: boolean; suggestions: PulseSnapshot["taskSuggestions"]; visible: boolean }) {
  const m = useMenu();
  const { open: menuOpen, close: closeMenu, root: menuRoot, trigger: menuTrigger } = m;
  const [copied, setCopied] = useState<string | null>(null);
  const [recommendation, setRecommendation] = useState<TaskRecommendation | null>(null);
  const [recommendError, setRecommendError] = useState("");
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    if (!m.open || !tasksAvailable || suggestions !== "available") return;
    let live = true;
    setLoading(true); setRecommendError(""); setRecommendation(null);
    rpc.call("pulse_task_recommend", { id: item.id }).then((result: TaskRecommendation) => { if (live) setRecommendation(result); })
      .catch((e: unknown) => { if (live) setRecommendError(errorText(e)); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [m.open, tasksAvailable, suggestions, item.id, rpc]);
  // A closed menu keeps no result: the next open starts clean instead of showing the last one.
  useEffect(() => {
    if (!menuOpen) { setRecommendation(null); setRecommendError(""); setLoading(false); }
  }, [menuOpen]);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(null), 2500);
    return () => clearTimeout(t);
  }, [copied]);
  useEffect(() => {
    if (menuOpen && !loading && document.activeElement === menuTrigger.current)
      menuRoot.current?.querySelector<HTMLElement>('[role="menuitem"]:not([disabled])')?.focus();
  }, [menuOpen, loading, menuRoot, menuTrigger]);
  useEffect(() => {
    if (!visible && menuOpen) closeMenu(false);
  }, [visible, menuOpen, closeMenu]);
  const actions = item.quickActions ?? [];
  if (!visible) return null;
  if (!actions.length && !tasksAvailable) {
    return <button type="button" className="pulse-icon-btn" disabled aria-label="No quick actions" data-tip="No quick actions for this item"><Icon name="pulse-sparkles" fallback="Circle" className="pulse-icon" aria-hidden /></button>;
  }
  const run = (a: QuickAction) => {
    m.close();
    if (a.text) void experimental_copyToClipboard({ text: a.text }).then((ok) => { if (ok) setCopied(a.label); });
  };
  return (
    <div className="pulse-menu" ref={m.root}>
      <button ref={m.trigger} type="button" className={`pulse-icon-btn${copied ? " pulse-icon-btn--done" : ""}`} onClick={() => { setRecommendation(null); setRecommendError(""); setLoading(!m.open && tasksAvailable && suggestions === "available"); m.toggle(); }}
        aria-label="Quick actions" aria-haspopup="menu" aria-expanded={m.open}
        data-tip={m.open ? undefined : copied ? `Copied for \u201c${copied}\u201d. Paste and send` : "Quick actions"}>
        <Icon name={copied ? "Check" : "pulse-sparkles"} fallback="Circle" className="pulse-icon" aria-hidden />
      </button>
      {m.open ? (
        <div className="pulse-menu__list pulse-quick" role="menu" aria-label="Quick actions">
          {actions.map((a, i) => {
            const url = webUrl(a.url ?? item.url);
            const hint = [a.text ? "Copy text" : null, url ? `open ${destination(url)}` : null].filter(Boolean).join(", ");
            const body = (
              <>
                <span className="pulse-quick__label">{a.label}</span>
                <span className="pulse-quick__hint">{hint.charAt(0).toUpperCase() + hint.slice(1)}</span>
                {a.text ? <span className="pulse-quick__text">{a.text}</span> : null}
              </>
            );
            return url
              ? <UrlLink key={i} href={url} role="menuitem" className="pulse-menu__item pulse-quick__item" onClick={() => run(a)}>{body}</UrlLink>
              : <button key={i} type="button" role="menuitem" className="pulse-menu__item pulse-quick__item" onClick={() => run(a)}>{body}</button>;
          })}
          {tasksAvailable ? <>
            <div className="pulse-menu__sep" role="separator" />
            <div className="pulse-quick__section-title" role="presentation">Tasks</div>
            <button type="button" role="menuitem" className="pulse-menu__item pulse-quick__item" onClick={() => { m.close(false); setShared({ taskDialog: { item, mode: "create", recommendation, trigger: m.trigger.current } }); }}><span className="pulse-quick__label">Create task…</span></button>
            {suggestions === "available" && recommendation?.match ? <button type="button" role="menuitem" className="pulse-menu__item pulse-quick__item" onClick={() => { m.close(); void rpc.call("pulse_task_link", { id: item.id, key: recommendation.match!.key, recommended: true }).then((result) => taskSucceeded(result, item.id, recommendation.match!.key)).catch((e: unknown) => showError(errorText(e))); }}>
              <span className="pulse-quick__label">Link recommended task</span>
              <span className="pulse-quick__hint">{recommendation.match.key} · {recommendation.match.title}</span>
            </button> : null}
            <button type="button" role="menuitem" className="pulse-menu__item pulse-quick__item" onClick={() => { m.close(false); setShared({ taskDialog: { item, mode: "link", recommendation, trigger: m.trigger.current } }); }}><span className="pulse-quick__label">Link custom task…</span></button>
            {(item.taskLinks?.length ?? 0) > 0 ? <div className="pulse-quick__hint pulse-quick__status">
              Linked to {(item.taskLinks ?? []).map((task, i) => <span key={task.id}>
                {i > 0 ? ", " : ""}<button type="button" role="menuitem" className="pulse-link" title={task.title} aria-label={`Open linked task ${task.key}`} onClick={() => { m.close(); openLinkedTask(task.key); }}>{task.key}</button>
              </span>)}
            </div> : null}
            {suggestions === "missing" || suggestions === "disabled" ? <span className="pulse-quick__hint pulse-quick__status">Install and enable Jev for task suggestions. Manual task actions still work.</span> : suggestions === "unavailable" ? <span className="pulse-quick__hint pulse-quick__status">Jev is unavailable. Manual task actions still work.</span> : null}
            {(suggestions === "available" && (loading || recommendError)) ? <span className="pulse-quick__hint pulse-quick__status" aria-live="polite">{loading ? "Finding tasks…" : "Task suggestions unavailable."}</span> : null}
          </> : null}
        </div>
      ) : null}
    </div>
  );
}

function TaskChoice({ task, disabled, suggested, onLink }: { task: TaskCandidate; disabled: boolean; suggested?: boolean; onLink: () => void }) {
  return <div className="pulse-task-choice">
    <div className="pulse-task-choice__content">
      <span className="pulse-task-choice__title" title={task.title}>{task.title}</span>
      <span className="pulse-task-choice__meta"><span>{task.key}</span><span className="pulse-task-choice__status">{task.status.replace(/_/g, " ")}</span></span>
    </div>
    <button type="button" className="pulse-btn pulse-task-choice__link" disabled={disabled} aria-label={`Link ${suggested ? "suggested " : ""}task ${task.key}`} onClick={onLink}>Link</button>
  </div>;
}

function TaskDialog({ item, rpc, mode, recommendation, suggestions, integrationEnabled, onClose, restoreFocus }: { item: PulseItem; rpc: Rpc; mode: "create" | "link"; recommendation: TaskRecommendation | null; suggestions: PulseSnapshot["taskSuggestions"]; integrationEnabled: boolean; onClose: () => void; restoreFocus: () => void }) {
  const root = useRef<HTMLDivElement>(null);
  const [projects, setProjects] = useState<TaskProject[]>(recommendation?.projects ?? []);
  const suggested = recommendation?.match ?? recommendation?.related;
  const [projectId, setProjectId] = useState(suggested?.projectId ?? recommendation?.projects[0]?.id ?? "");
  const [labels, setLabels] = useState<TaskLabel[]>([]);
  const [selected, setSelected] = useState<string[]>(suggested?.labelIds ?? []);
  const [title, setTitle] = useState(String(item.title ?? "").slice(0, 500));
  const [description, setDescription] = useState([item.detail, item.url].filter(Boolean).join("\n\n").slice(0, 20000));
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<TaskCandidate[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [statuses, setStatuses] = useState<TaskStatusFilter[]>(["todo", "backlog"]);
  const filterKey = statuses.includes("all") ? "all" : [...statuses].sort().join(",");
  const previousFilter = useRef(filterKey);
  const [searchedKey, setSearchedKey] = useState("");
  const [searching, setSearching] = useState(mode === "link");
  const [searchError, setSearchError] = useState("");
  const [failedCursor, setFailedCursor] = useState<string | undefined>();
  const searchGeneration = useRef(0);
  const searchRef = useRef<(term: string, next?: string, generation?: number) => Promise<void>>(async () => {});
  const searchTerm = query.trim();
  const searchKey = JSON.stringify([searchTerm, filterKey]);
  const [possibleTasks, setPossibleTasks] = useState<TaskCandidate[]>(recommendation?.suggestions ?? []);
  const hasRecommendation = useRef(recommendation !== null);
  const visiblePossibleTasks = possibleTasks.filter((task) => !item.taskLinks?.some((link) => link.id === task.id)).slice(0, 3);
  const [suggestionsLoading, setSuggestionsLoading] = useState(false);
  const [suggestionsError, setSuggestionsError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const closeRef = useRef(onClose);
  const busyRef = useRef(busy);
  const restoreRef = useRef(restoreFocus);
  restoreRef.current = restoreFocus;
  closeRef.current = onClose;
  busyRef.current = busy;
  useEffect(() => {
    (root.current?.querySelector<HTMLElement>("input") ?? root.current?.querySelector<HTMLElement>("button, select"))?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" && e.key !== "Tab") return;
      e.stopPropagation();
      if (e.key === "Escape") { e.preventDefault(); if (!busyRef.current) closeRef.current(); return; }
      const nodes = Array.from(root.current?.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled])') ?? []);
      if (!nodes.length) { e.preventDefault(); root.current?.focus(); return; }
      if (!nodes.includes(document.activeElement as HTMLElement)) { e.preventDefault(); nodes[e.shiftKey ? nodes.length - 1 : 0].focus(); return; }
      if (e.shiftKey && document.activeElement === nodes[0]) { e.preventDefault(); nodes[nodes.length - 1].focus(); }
      else if (!e.shiftKey && document.activeElement === nodes[nodes.length - 1]) { e.preventDefault(); nodes[0].focus(); }
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      restoreRef.current();
    };
  }, []);
  useEffect(() => {
    if (!integrationEnabled || mode !== "create" || projects.length) return;
    let live = true;
    rpc.call("pulse_task_projects", null).then((r: { projects: TaskProject[] }) => { if (live) { setProjects(r.projects); setProjectId((id) => id || r.projects[0]?.id || ""); } }).catch((e: unknown) => { if (live) setError(errorText(e)); });
    return () => { live = false; };
  }, [mode, projects.length, rpc, integrationEnabled]);
  useEffect(() => {
    if (!integrationEnabled || !projectId || mode !== "create") return;
    let live = true;
    setLabels([]);
    rpc.call("pulse_task_labels", { projectId }).then((r: { labels: TaskLabel[] }) => { if (live) { setLabels(r.labels); setSelected((ids) => ids.filter((id) => r.labels.some((l) => l.id === id))); } }).catch((e: unknown) => { if (live) setError(errorText(e)); });
    return () => { live = false; };
  }, [projectId, mode, rpc, integrationEnabled]);
  const search = async (term: string, next?: string, generation = ++searchGeneration.current) => {
    setSearching(true); setSearchError(""); setFailedCursor(undefined);
    const key = JSON.stringify([term, filterKey]);
    const selected = statuses.includes("all") ? undefined : statuses.filter((status): status is TaskStatus => status !== "all");
    if (selected && !selected.length) { setResults([]); setCursor(null); setSearchedKey(key); setSearching(false); return; }
    try {
      const r: { tasks: TaskCandidate[]; nextCursor: string | null } = await rpc.call("pulse_task_search", { search: term, ...(next ? { cursor: next } : {}), ...(selected ? { statuses: selected } : {}) });
      if (generation !== searchGeneration.current) return;
      setResults((old) => next ? [...old, ...r.tasks] : r.tasks); setCursor(r.nextCursor); setSearchedKey(key);
    } catch (e) { if (generation === searchGeneration.current) { setSearchError(errorText(e)); setFailedCursor(next); } }
    finally { if (generation === searchGeneration.current) setSearching(false); }
  };
  searchRef.current = search;
  useEffect(() => {
    if (mode !== "link") return;
    if (!integrationEnabled) { setSearching(false); return; }
    const generations = searchGeneration;
    const generation = ++generations.current;
    const debounce = !!searchTerm && previousFilter.current === filterKey;
    previousFilter.current = filterKey;
    setSearching(true);
    setSearchError("");
    setFailedCursor(undefined);
    const timer = debounce
      ? setTimeout(() => {
          void searchRef.current(searchTerm, undefined, generation);
        }, 300)
      : undefined;
    if (!debounce) void searchRef.current(searchTerm, undefined, generation);
    return () => {
      clearTimeout(timer);
      ++generations.current;
    };
  }, [mode, searchTerm, filterKey, rpc, integrationEnabled]);
  useEffect(() => {
    // Reuse a completed result; only fill the gap when the menu closed before it arrived.
    if (!integrationEnabled || mode !== "link" || hasRecommendation.current || suggestions !== "available") { setSuggestionsLoading(false); return; }
    let live = true;
    setSuggestionsLoading(true); setSuggestionsError("");
    rpc.call("pulse_task_recommend", { id: item.id }).then((r: TaskRecommendation) => { if (live) { hasRecommendation.current = true; setPossibleTasks(r.suggestions ?? []); } })
      .catch(() => { if (live) setSuggestionsError("Task suggestions unavailable."); })
      .finally(() => { if (live) setSuggestionsLoading(false); });
    return () => { live = false; };
  }, [mode, suggestions, item.id, rpc, integrationEnabled]);
  useEffect(() => {
    if (busy) root.current?.focus();
    else if (mode === "link" && error) root.current?.querySelector<HTMLInputElement>("input")?.focus();
  }, [mode, busy, error]);
  const submit = async (promise: Promise<unknown>, key?: string) => {
    setBusy(true); setError("");
    try { taskSucceeded(await promise, item.id, key, mode === "create"); onClose(); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  return <div className="pulse-task-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
    <div ref={root} tabIndex={-1} className={`pulse-task-dialog${mode === "link" ? " pulse-task-dialog--link" : ""}`} role="dialog" aria-modal="true" aria-label={mode === "create" ? "Create task" : "Link custom task"}>
      <h3>{mode === "create" ? "Create task" : "Link custom task"}</h3>
      {!integrationEnabled ? <p role="status">Task integration is disabled. Enable it in Pulse settings to use task actions.</p> : null}
      {mode === "create" ? <form onSubmit={(e) => { e.preventDefault(); if (projectId && title.trim()) void submit(rpc.call("pulse_task_create", { id: item.id, projectId, title: title.trim(), description, labelIds: selected })); }}>
        <label>Title<input className="pulse-input" maxLength={500} value={title} onChange={(e) => setTitle(e.target.value)} /></label>
        <label>Description<textarea className="pulse-input" maxLength={20000} rows={5} value={description} onChange={(e) => setDescription(e.target.value)} /></label>
        <label>Project<select className="pulse-input" value={projectId} onChange={(e) => { setSelected([]); setProjectId(e.target.value); }}>{projects.map((p) => <option key={p.id} value={p.id}>{p.name} ({p.prefix})</option>)}</select></label>
        {labels.length ? <fieldset><legend>Labels</legend>{labels.map((label) => <label key={label.id} className="pulse-task-checkbox"><input type="checkbox" checked={selected.includes(label.id)} onChange={(e) => setSelected((ids) => e.target.checked ? [...ids, label.id] : ids.filter((id) => id !== label.id))} />{label.name}</label>)}</fieldset> : null}
        <div className="pulse-task-actions"><button type="button" className="pulse-btn" disabled={busy} onClick={onClose}>Cancel</button><button type="submit" className="pulse-btn pulse-btn--primary" disabled={busy || !integrationEnabled || !projectId || !title.trim()}>{busy ? "Creating…" : "Create task"}</button></div>
      </form> : <>
        <label className="pulse-task-search">Search tasks<input className="pulse-input" maxLength={200} placeholder="Search by task title or key…" value={query} disabled={busy || !integrationEnabled} onChange={(e) => setQuery(e.target.value)} /></label>
        {suggestions === "available" || suggestions === "checking" ? <section className="pulse-task-section" aria-label="Possible related tasks">
          <h4>Possible related tasks</h4>
          <div className="pulse-task-results">{visiblePossibleTasks.map((task) => <TaskChoice key={task.id} task={task} suggested disabled={busy || !integrationEnabled} onLink={() => void submit(rpc.call("pulse_task_link", { id: item.id, key: task.key, recommended: true }), task.key)} />)}</div>
          <span aria-live="polite">{(suggestions === "checking" && !hasRecommendation.current) || suggestionsLoading ? "Finding related tasks…" : suggestionsError || (!visiblePossibleTasks.length ? "No related tasks suggested." : "")}</span>
        </section> : null}
        <section className="pulse-task-section" aria-label="Search results" aria-busy={searching}>
          <h4>{searchTerm ? "Search results" : "Browse tasks"}</h4>
          <div className="pulse-task-filters" role="group" aria-label="Task status filters">{TASK_STATUS_PILLS.map((pill) => <button type="button" key={pill.value} className="pulse-filter" aria-pressed={statuses.includes(pill.value)} disabled={busy || !integrationEnabled} onClick={() => setStatuses((current) => pill.value === "all" ? ["all"] : current.includes(pill.value) ? current.filter((status) => status !== pill.value) : [...current.filter((status) => status !== "all"), pill.value])}>{pill.label}</button>)}</div>
          <span className="pulse-task-search-status" role="status">{searching ? "Searching…" : searchError || (!statuses.length ? "Select a status to browse tasks." : !results.length ? "No tasks found." : "")}</span>
          {searchError ? <button type="button" className="pulse-btn" disabled={busy || searching || !integrationEnabled} onClick={() => void search(searchTerm, failedCursor)}>{failedCursor ? "Retry loading more" : "Retry search"}</button> : null}
          <div className="pulse-task-results">{results.map((task) => <TaskChoice key={task.id} task={task} disabled={busy || searching || !integrationEnabled || searchKey !== searchedKey || !!item.taskLinks?.some((link) => link.id === task.id)} onLink={() => void submit(rpc.call("pulse_task_link", { id: item.id, key: task.key }), task.key)} />)}</div>
          {cursor && !searchError ? <button type="button" className="pulse-btn" disabled={busy || searching || !integrationEnabled || searchKey !== searchedKey} onClick={() => void search(searchTerm, cursor)}>Load more</button> : null}
        </section>
        <div className="pulse-task-actions"><button type="button" className="pulse-btn" disabled={busy} onClick={onClose}>Cancel</button></div>
      </>}
      {error ? <div role="alert">{error}</div> : null}
    </div>
  </div>;
}

function HistoryList({ history }: { history: PulseHistoryEntry[] }) {
  if (!history.length) return null;
  return (
    <div className="pulse-pop__block">
      <div className="pulse-pop__label">History</div>
      <ul className="pulse-pop__hist">
        {[...history].reverse().map((h, n) => (
          <li key={n}>
            <span className="pulse-faint">{fullTime(h.at)}</span>
            <span><b>{h.change}</b> by {h.by}{h.until ? ` until ${fullTime(h.until)}` : ""}{h.reason ? ` · ${h.reason}` : ""}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The open item's detail: why it is where it is, who is involved, full quick-action text, history. */
function TaskLinks({ item, rpc, available }: { item: PulseItem; rpc: Rpc; available: boolean }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const run = async (promise: Promise<unknown>) => {
    setBusy(true); setError("");
    try { accept(await promise); return true; } catch (e) { setError(errorText(e)); return false; }
    finally { setBusy(false); }
  };
  return <div className="pulse-pop__block pulse-tasks">
    <div className="pulse-pop__label">Linked tasks</div>
    {(item.taskLinks ?? []).map((task) => <div key={task.id}>
      <button type="button" disabled={!available} onClick={() => openLinkedTask(task.key)}>{task.key} · {task.title}</button>{" "}
      <button type="button" disabled={busy || !available} onClick={() => void run(rpc.call("pulse_task_unlink", { id: item.id, taskId: task.id }))}>Unlink</button>
    </div>)}
    {!available ? <span className="pulse-faint">Tasks is unavailable.</span> : null}
    {error ? <div role="alert">{error}</div> : null}
  </div>;
}

function ItemDetail({ item, rpc, tasksAvailable, unlinkAvailable }: { item: PulseItem; rpc: Rpc; tasksAvailable: boolean; unlinkAvailable: boolean }) {
  return (
    <div className="pulse-item__more">
      <div className="pulse-pop__block"><div className="pulse-pop__label">Why it's here</div><span>{horizonReason(item)}</span></div>
      {item.people?.length ? <div className="pulse-pop__block"><div className="pulse-pop__label">People</div><span>{item.people.join(", ")}</span></div> : null}
      {item.quickActions?.some((a) => a.text) ? (
        <div className="pulse-pop__block">
          <div className="pulse-pop__label">Prepared replies</div>
          <ul className="pulse-pop__bullets">{item.quickActions.filter((a) => a.text).map((a, i) => <li key={i}><b>{a.label}:</b> {a.text}</li>)}</ul>
        </div>
      ) : null}
      <div className="pulse-faint">First seen {fullTime(item.firstSeenAt)} · last checked by a run {ago(item.lastSeenAt)}</div>
      {(tasksAvailable || item.taskLinks?.length) ? <TaskLinks item={item} rpc={rpc} available={unlinkAvailable} /> : null}
      <HistoryList history={item.history ?? []} />
    </div>
  );
}

function ItemRow({ item, fresh, compact = false, focused, expanded, starting, flash, onFocus, onToggle, onAction, onStartAction, onOpenAction, rpc, tasksAvailable, unlinkAvailable, suggestions }: {
  item: PulseItem; fresh: boolean; compact?: boolean; focused: boolean; expanded: boolean; starting: boolean; flash: boolean; rpc: Rpc; tasksAvailable: boolean; unlinkAvailable: boolean;
  onFocus: () => void;
  onToggle: () => void;
  onAction: (action: ItemAction, until?: string) => void;
  suggestions: PulseSnapshot["taskSuggestions"];
  onStartAction: () => void;
  onOpenAction: () => void;
}) {
  const due = when(item.due);
  const running = item.action?.status === "running";
  const closed = item.status === "done" || item.status === "dismissed" || item.status === "resolved";
  const readyUnread = item.action?.status === "ready" && !item.action.seenAt;
  return (
    <li className={`pulse-item pulse-item--${item.status}${item.priority === "high" ? " pulse-item--high" : ""}${fresh ? " pulse-item--fresh" : ""}${flash ? " pulse-item--flash" : ""}`}
      aria-label={fresh ? `New: ${item.title}` : item.title} tabIndex={focused ? 0 : -1} data-item-id={item.id} data-ready={readyUnread || undefined}
      aria-expanded={expanded} onFocus={(e) => { if (e.target === e.currentTarget) onFocus(); }}>
      <div className="pulse-item__body" onClick={(e) => {
        // Reading or selecting the open detail must not fold the card.
        if ((e.target as HTMLElement).closest("a, button, input, select, textarea, form, .pulse-item__more")) return;
        if (window.getSelection?.()?.toString().trim()) return;
        onToggle();
      }}>
        <div className="pulse-item__title">
          {webUrl(item.url) ? <UrlLink href={webUrl(item.url)!} className="pulse-link">{inlineCode(item.title)}</UrlLink> : <span>{inlineCode(item.title)}</span>}
        </div>
        {item.detail ? <div className="pulse-item__detail">{inlineCode(item.detail)}</div> : null}
        <div className="pulse-item__meta">
          <span className={`pulse-tag pulse-tag--${item.source}`}>{SOURCE_LABEL[item.source] ?? item.source}</span>
          {compact ? null : <span className="pulse-tag">{KIND_LABEL[item.kind] ?? item.kind}</span>}
          {item.priority === "high" ? <span className="pulse-tag pulse-tag--high">High</span> : null}
          {item.priority === "low" ? <span className="pulse-tag pulse-tag--low">Low</span> : null}
          {item.status === "waiting" ? <span className="pulse-tag">Waiting on others</span> : null}
          {due && !closed ? <span className={`pulse-due${due.overdue ? " pulse-due--overdue" : due.soon ? " pulse-due--soon" : ""}`}>{due.overdue ? `Was due ${due.text}` : due.text}</span> : null}
          {item.status === "snoozed" && item.snoozedUntil ? <span className="pulse-faint">until {when(item.snoozedUntil)?.text}</span> : null}
          <ActionChip item={item} onOpen={onOpenAction} />
          {closed ? (
            <span className="pulse-faint">
              {item.status === "resolved" ? "Resolved" : item.status === "done" ? "Done" : "Dismissed"}{" "}
              {ago(item.resolvedAt ?? item.updatedAt)}
              {item.resolution ? ` · ${item.resolution}` : ""}
            </span>
          ) : (
            <span className="pulse-faint">seen {ago(item.firstSeenAt)}</span>
          )}
        </div>
        {expanded ? <ItemDetail item={item} rpc={rpc} tasksAvailable={tasksAvailable} unlinkAvailable={unlinkAvailable} /> : null}
      </div>
      <div className="pulse-item__actions">
        <QuickMenu item={item} rpc={rpc} tasksAvailable={tasksAvailable} suggestions={suggestions} visible={item.status === "open" || item.status === "waiting"} />
        {compact && item.status === "open" ? (
          <IconButton icon="Check" label="Got it" title="Got it: dismiss this FYI" primary onClick={() => onAction("dismiss")} />
        ) : item.status === "open" || item.status === "waiting" ? (
          <>
            {running
              ? <IconButton icon="ExternalLink" label="Open thread" title="Open thread: an agent is working on this" onClick={onOpenAction} />
              : <IconButton icon="pulse-bot" label="Start agent thread" busy={starting}
                  title={starting ? "Starting…" : `${item.action ? "Start a new agent thread" : "Start agent thread"}${item.agentSkills?.length ? ` \u00b7 skills: ${item.agentSkills.join(", ")}` : ""}`}
                  onClick={onStartAction} />}
            <IconButton icon="Check" label="Done" primary onClick={() => onAction("done")} />
            <SnoozeMenu onPick={(until) => onAction("snooze", until)} />
            <IconButton icon="X" label="Dismiss" title="Dismiss: not mine / not relevant" onClick={() => onAction("dismiss")} />
          </>
        ) : item.status === "snoozed" ? (
          <IconButton icon="RotateCcw" label="Wake now" title="Wake now: bring it back" onClick={() => onAction("reopen")} />
        ) : (
          <IconButton icon="RotateCcw" label="Reopen" onClick={() => onAction("reopen")} />
        )}
      </div>
    </li>
  );
}

function Section({ title, count, children, hint, empty, variant, action }: {
  title: string; count: number; children: React.ReactNode; hint?: string; empty: string; variant?: "info"; action?: React.ReactNode;
}) {
  if (!count) {
    // Empty: one faint line, so empty sections don't push the rest down the screen.
    return (
      <section className={`pulse-section pulse-section--empty${variant ? ` pulse-section--${variant}` : ""}`}>
        <header className="pulse-section__head"><h2>{title}</h2><span className="pulse-faint">· {empty}</span></header>
      </section>
    );
  }
  return (
    <section className={`pulse-section${variant ? ` pulse-section--${variant}` : ""}`}>
      <header className="pulse-section__head">
        <h2>{title}</h2>
        <span className="pulse-count">{count}</span>
        {hint ? <span className="pulse-faint pulse-section__hint">{hint}</span> : null}
        {action}
      </header>
      {children}
    </section>
  );
}

const HORIZONS: { key: Horizon; title: string; hint: string; empty: string }[] = [
  { key: "now", title: "Now", hint: "High priority or due today", empty: "nothing urgent" },
  { key: "next", title: "Next", hint: "Due tomorrow, open with no date, or parked a few days", empty: "nothing queued" },
  { key: "later", title: "Later", hint: "Low priority, further out, waiting on others or snoozed", empty: "nothing parked" },
  { key: "info", title: "Nice to Know", hint: "FYIs, no action needed", empty: "no FYIs" },
];

function latestRun(snapshot: PulseSnapshot): PulseRun | undefined {
  return Object.values(snapshot.lastRuns).sort((a, b) => (a.finishedAt < b.finishedAt ? 1 : -1))[0];
}

/** "Daily run had 2 errors · 17h ago", "Hourly run failed 2h ago: …", for the title bar and Run Log. */
function problemText(p: RunProblem): string {
  switch (p.kind) {
    case "schedule": return `${p.label} schedule was refused by bb: ${p.error}`;
    case "failed": return `${p.label} run failed ${ago(p.at)}: ${p.error}${p.retryAt ? ` · retry ${when(p.retryAt)?.text ?? "soon"}` : ""}`;
    case "overdue": return `${p.label} run sent ${ago(p.at)} hasn't logged yet`;
    case "errors": return `${p.label} run had ${p.count} error${p.count > 1 ? "s" : ""} · ${ago(p.at)}`;
  }
}

/** The run menu line under each schedule: health first, then timing. */
function automationNote(a: Automation, r: PulseRun | undefined): { text: string; tone?: "warn" | "fail" } {
  if (a.scheduleError) return { text: `schedule refused by bb: ${a.scheduleError}`, tone: "fail" };
  if (a.pendingReload) return a.pendingError ? { text: `new schedule is not valid: ${a.pendingError}`, tone: "fail" } : { text: "reload the plugin to apply the new schedule" };
  if (a.failure) return { text: `last run failed ${ago(a.failure.at)}: ${a.failure.error}`, tone: "fail" };
  if (a.overdue) return { text: `sent ${ago(a.lastDispatchAt)}, no log yet`, tone: "warn" };
  if (a.pinState === "dead") return { text: "the thread setting points to an archived thread; clear it in settings", tone: "warn" };
  if (a.pinState === "shared") return { text: "another run already uses that thread; using Pulse's own thread", tone: "warn" };
  if (a.pinState === "skipped") return { text: "the thread setting can't take runs; using Pulse's own thread", tone: "warn" };
  const next = when(a.nextRunAt);
  const timing = !a.schedule ? "off" : isPaused(a) ? "paused" : next ? `next ${next.text}` : "";
  return { text: [r ? `ran ${ago(r.finishedAt)}` : "no runs yet", timing].filter(Boolean).join(" · ") };
}

/** Last updated + Run now + a menu holding the individual runs (Pulse's own schedules). */
function CaptureControl({ snapshot, capturing, runError, dispatching, onCapture, onRun, onToggle, onOpenThread }: {
  snapshot: PulseSnapshot;
  capturing: boolean;
  runError: string;
  /** Runs whose manual start has not answered yet. */
  dispatching: ReadonlySet<string>;
  onCapture: () => void;
  onRun: (a: Automation) => void;
  onToggle: (a: Automation) => void;
  onOpenThread: (threadId: string) => void;
}) {
  const m = useMenu();
  const last = latestRun(snapshot);
  const problem = runProblem(snapshot);
  const tone = runError || problem?.kind === "schedule" || problem?.kind === "failed" ? " pulse-capture--fail" : problem ? " pulse-capture--warn" : "";
  const label = capturing ? "Updating…" : runError ? "Run failed" : last ? `Updated ${ago(last.finishedAt)}` : "Not captured yet";
  const tip = runError || (problem ? problemText(problem) : last ? `${last.run}: ${last.summary}` : undefined);
  return (
    <div className="pulse-capture" ref={m.root}>
      <span className={`pulse-faint pulse-capture__when${capturing ? " pulse-capture__when--busy" : ""}${tone}`} title={tip} role={runError ? "alert" : undefined}>
        {label}
      </span>
      <div className="pulse-split">
        <button type="button" className="pulse-btn pulse-split__main" onClick={onCapture} disabled={capturing}
          data-tip="Capture the latest from Slack, Email and Calendar">
          {capturing ? "Running…" : "Run now"}
        </button>
        <button ref={m.trigger} type="button" className="pulse-btn pulse-split__more" onClick={m.toggle} aria-haspopup="menu" aria-expanded={m.open} aria-label="Pulse runs" data-tip={m.open ? undefined : "All Pulse runs"}>
          ▾
          {problem && !m.open ? <span className="pulse-split__warn" aria-hidden /> : null}
        </button>
      </div>
      {m.open ? (
        <div className="pulse-menu__list pulse-runs-menu" role="menu">
          {snapshot.automations.map((a) => {
            const r = snapshot.lastRuns[a.run];
            const note = automationNote(a, r);
            return (
              <div key={a.run} className="pulse-runs-menu__row">
                <button type="button" role="menuitem" className="pulse-menu__item pulse-runs-menu__main" onClick={() => { m.close(false); if (a.threadId) onOpenThread(a.threadId); }} disabled={!a.threadId} title={a.threadId ? "Open this run's thread" : "The thread is created on the first run"}>
                  <span className="pulse-runs-menu__name">{a.label}{r?.errors.length && !fixedLater(r, snapshot.recentRuns) ? <span className="pulse-capture--warn"> · errors</span> : null}</span>
                  <span className={`pulse-faint pulse-runs-menu__meta${note.tone ? ` pulse-capture--${note.tone}` : ""}`}>{note.text}</span>
                </button>
                {a.pendingReload || !a.schedule || a.scheduleError ? null : (
                  <button type="button" role="menuitem" className="pulse-btn pulse-btn--small pulse-btn--quiet" onClick={() => onToggle(a)}
                    data-tip={isPaused(a) ? `Resume the ${a.label.toLowerCase()} schedule` : `Pause the ${a.label.toLowerCase()} schedule`}>
                    {isPaused(a) ? "Resume" : "Pause"}
                  </button>
                )}
                <button type="button" role="menuitem" className="pulse-btn pulse-btn--small" disabled={dispatching.has(a.run)} onClick={() => { m.close(false); onRun(a); }}>{a.failure || a.overdue ? "Retry" : "Run"}</button>
              </div>
            );
          })}
          {snapshot.parentThreadId ? (
            <>
              <div className="pulse-menu__sep" />
              <button type="button" role="menuitem" className="pulse-menu__item" onClick={() => { m.close(false); onOpenThread(snapshot.parentThreadId!); }}>Open Pulse thread</button>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

const CLOSED_STATUSES = new Set(["resolved", "done", "dismissed"]);
const CLOSED_LABEL: Record<string, string> = { done: "Done", dismissed: "Dismissed", resolved: "Resolved" };
const fullFmt = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function fullTime(stamp: string | null | undefined): string {
  const t = stamp ? Date.parse(stamp) : NaN;
  return Number.isFinite(t) ? fullFmt.format(new Date(t)) : "";
}

function closedAt(i: PulseItem): string {
  return i.resolvedAt ?? i.updatedAt;
}

/**
 * Toolbar icon button (tooltip on hover) that opens an anchored popover. Esc, an outside click, a
 * resize, or scrolling the board (which would leave a fixed popover behind its button) close it.
 */
function HeaderPopover({ icon, label, short, badge, warn, children }: {
  icon: string; label: string; short?: string; badge?: number; warn?: boolean;
  children: (close: (refocus?: boolean) => void) => React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; right: number } | null>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const close = useCallback((refocus = true) => { setOpen(false); if (refocus) btn.current?.focus(); }, []);
  /** Under the button, right edges aligned, and never past the left edge of a narrow pane. */
  const place = useCallback(() => {
    const r = btn.current?.getBoundingClientRect();
    if (!r) return;
    const width = pop.current?.offsetWidth || Math.min(400, window.innerWidth - 16);
    const maxRight = Math.max(8, window.innerWidth - 8 - width);
    const top = r.bottom + 6;
    const right = Math.min(maxRight, Math.max(8, window.innerWidth - r.right));
    setPos((p) => (p && p.top === top && p.right === right ? p : { top, right }));
  }, []);
  const toggle = () => {
    if (open) return close();
    place();
    setOpen(true);
  };
  // Measured again once the popover is in the DOM, and when its content changes width
  // (the More menu is 220px; its Closed view and the Run Log are 400px).
  useLayoutEffect(() => { if (open) place(); });
  useEffect(() => {
    if (!open) return;
    pop.current?.focus();
    const outside = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!pop.current?.contains(t) && !btn.current?.contains(t)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); close(); } };
    // Only a scroll that moves the button leaves the popover behind: not one inside the popover,
    // and not one in another split pane.
    const scrolled = (e: Event) => {
      const t = e.target;
      if (t instanceof Node && btn.current && (t === document || t.contains(btn.current))) setOpen(false);
    };
    const resized = () => setOpen(false);
    document.addEventListener("mousedown", outside);
    document.addEventListener("keydown", esc, true);
    document.addEventListener("scroll", scrolled, true);
    window.addEventListener("resize", resized);
    return () => {
      document.removeEventListener("mousedown", outside);
      document.removeEventListener("keydown", esc, true);
      document.removeEventListener("scroll", scrolled, true);
      window.removeEventListener("resize", resized);
    };
  }, [open, close]);
  const tip = badge ? `${label} (${badge})` : label;
  return (
    <>
      <button ref={btn} type="button" className={`pulse-xbtn${open ? " pulse-xbtn--on" : ""}`} onClick={toggle}
        aria-label={tip} data-tip={open ? undefined : (short ?? label)} aria-haspopup="dialog" aria-expanded={open}>
        <Icon name={icon} fallback="ListTodo" className="pulse-xbtn__icon" aria-hidden />
        {badge ? <span className="pulse-xbtn__badge">{badge}</span> : null}
        {warn ? <span className="pulse-xbtn__warn" aria-hidden /> : null}
      </button>
      {open && pos ? (
        <div ref={pop} className="pulse-pop" role="dialog" aria-label={label} tabIndex={-1}
          style={{ top: pos.top, right: pos.right, maxHeight: `calc(100vh - ${pos.top + 16}px)` }}>
          {children(close)}
        </div>
      ) : null}
    </>
  );
}

function PopHead({ title, count, onBack, children }: { title: string; count?: number; onBack?: () => void; children?: React.ReactNode }) {
  return (
    <div className="pulse-pop__head">
      {onBack ? <button type="button" className="pulse-pop__back" onClick={onBack} aria-label="Back to list" data-tip="Back" data-tip-start="">‹</button> : null}
      <h3>{title}</h3>
      {count !== undefined ? <span className="pulse-count">{count}</span> : null}
      {children}
    </div>
  );
}

/** Kebab "More actions" menu; secondary views (Closed) open in place with a back arrow to the menu. */
function MoreMenu({ closed, onReopen, onShortcuts }: { closed: PulseItem[]; onReopen: (i: PulseItem) => void; onShortcuts: () => void }) {
  const [view, setView] = useState<"menu" | "closed">("menu");
  if (view === "closed") return <ClosedPopover items={closed} onReopen={onReopen} onBack={() => setView("menu")} />;
  return (
    <div className="pulse-more-menu">
      <button type="button" className="pulse-menu__item pulse-more-menu__item" onClick={() => setView("closed")}>
        <Icon name="CircleCheck" fallback="Check" className="pulse-more-menu__icon" aria-hidden />
        <span>Closed</span>
        <span className="pulse-faint pulse-more-menu__n">{closed.length}</span>
      </button>
      <button type="button" className="pulse-menu__item pulse-more-menu__item" onClick={onShortcuts}>
        <Icon name="Keyboard" fallback="Circle" className="pulse-more-menu__icon" aria-hidden />
        <span>Keyboard shortcuts</span>
        <span className="pulse-faint pulse-more-menu__n">?</span>
      </button>
    </div>
  );
}

function ClosedPopover({ items, onReopen, onBack }: { items: PulseItem[]; onReopen: (i: PulseItem) => void; onBack?: () => void }) {
  const [sel, setSel] = useState<string | null>(null);
  const item = sel ? items.find((i) => i.id === sel) : undefined;
  if (item) {
    return (
      <>
        <PopHead title="Closed Item" onBack={() => setSel(null)} />
        <div className="pulse-pop__detail">
          <div className="pulse-pop__title">{inlineCode(item.title)}</div>
          <div className="pulse-item__meta">
            <span className={`pulse-tag pulse-tag--${item.source}`}>{SOURCE_LABEL[item.source] ?? item.source}</span>
            <span className="pulse-tag">{KIND_LABEL[item.kind] ?? item.kind}</span>
            <span className="pulse-faint">{CLOSED_LABEL[item.status]} {fullTime(closedAt(item))}</span>
          </div>
          {item.detail ? <p className="pulse-pop__text">{inlineCode(item.detail)}</p> : null}
          {item.resolution ? (
            <div className="pulse-pop__block"><div className="pulse-pop__label">Reason</div><p className="pulse-pop__text">{inlineCode(item.resolution)}</p></div>
          ) : null}
          <HistoryList history={item.history ?? []} />
          <div className="pulse-pop__actions">
            {webUrl(item.url) ? <UrlLink href={webUrl(item.url)!} className="pulse-btn">Open source</UrlLink> : null}
            <button type="button" className="pulse-btn pulse-btn--primary" onClick={() => { onReopen(item); setSel(null); }}>Reopen</button>
          </div>
        </div>
      </>
    );
  }
  return (
    <>
      <PopHead title="Closed in the Last 3 Days" count={items.length} onBack={onBack} />
      {items.length ? (
        <ul className="pulse-pop__list">
          {items.map((i) => (
            <li key={i.id}>
              <button type="button" className="pulse-pop__row" onClick={() => setSel(i.id)}>
                <span className="pulse-pop__row-title">{inlineCode(i.title)}</span>
                <span className="pulse-pop__row-meta">
                  <span className={`pulse-pop__status pulse-pop__status--${i.status}`}>{CLOSED_LABEL[i.status]}</span>
                  <span className="pulse-faint">{ago(closedAt(i))}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : <p className="pulse-pop__empty">Nothing closed in the last 3 days.</p>}
    </>
  );
}

const RUN_LOG_PAGE = 12;

function RunLogPopover({ snapshot, onOpenThread }: { snapshot: PulseSnapshot; onOpenThread: (id: string) => void }) {
  const [sel, setSel] = useState<string | null>(null);
  const [limit, setLimit] = useState(RUN_LOG_PAGE);
  const [errorsOnly, setErrorsOnly] = useState(false);
  const runs = snapshot.recentRuns;
  const label = (name: string) => snapshot.automations.find((a) => a.run === name)?.label ?? name;
  const rows = logRows(runs, snapshot.missedRuns ?? [], { errorsOnly });
  const row = sel ? rows.find((r) => r.key === sel) : undefined;
  const titleOf = (id: string) => snapshot.items.find((i) => i.id === id)?.title ?? snapshot.runItems?.[id]?.title ?? id;
  if (row?.kind === "missed") {
    const m: MissedRun = row.missed;
    return (
      <>
        <PopHead title={`${m.label} · didn't finish`} onBack={() => setSel(null)} />
        <div className="pulse-pop__detail">
          <div className="pulse-faint">Sent {fullTime(m.at)} ({m.trigger})</div>
          <p className="pulse-pop__text">Pulse sent this run, but it never logged: its turn failed or timed out, or a later run replaced it before it started. The next run covers its window.</p>
          <div className="pulse-pop__actions">
            <button type="button" className="pulse-btn" onClick={() => onOpenThread(m.threadId)}>Open run thread</button>
          </div>
        </div>
      </>
    );
  }
  if (row?.kind === "run") {
    const run = row.run;
    const itemList = (title: string, ids: string[]) => ids.length ? (
      <div className="pulse-pop__block">
        <div className="pulse-pop__label">{title} <span className="pulse-faint">{ids.length}</span></div>
        <ul className="pulse-pop__bullets">{ids.map((id) => <li key={id}>{inlineCode(titleOf(id))}</li>)}</ul>
      </div>
    ) : null;
    const fixed = run.errors.length ? fixedLater(run, runs) : undefined;
    return (
      <>
        <PopHead title={label(run.run)} onBack={() => setSel(null)} />
        <div className="pulse-pop__detail">
          <div className="pulse-faint">{run.startedAt ? `${fullTime(run.startedAt)} → ` : ""}{fullTime(run.finishedAt)}</div>
          <p className="pulse-pop__text">{inlineCode(run.summary)}</p>
          <div className="pulse-item__meta">
            {run.sources.length
              ? run.sources.map((s) => <span key={s} className={`pulse-tag pulse-tag--${s}`}>{SOURCE_LABEL[s as Source] ?? s}</span>)
              : <span className="pulse-tag pulse-capture--warn">No sources read</span>}
          </div>
          {run.errors.length ? (
            <div className="pulse-pop__block">
              <div className="pulse-pop__label pulse-capture--warn">Errors</div>
              <ul className="pulse-pop__bullets pulse-capture--warn">{run.errors.map((e, n) => <li key={n}>{e}</li>)}</ul>
              {fixed ? <div className="pulse-faint">A later {label(fixed.run)} run ({ago(fixed.finishedAt)}) read its sources cleanly.</div> : null}
            </div>
          ) : null}
          {itemList("Added", run.added ?? [])}
          {itemList("Resolved", run.resolved ?? [])}
          {run.thread ? (
            <div className="pulse-pop__actions">
              <button type="button" className="pulse-btn" onClick={() => onOpenThread(run.thread!)}>Open run thread</button>
            </div>
          ) : null}
        </div>
      </>
    );
  }
  const shown = rows.slice(0, limit);
  return (
    <>
      <PopHead title="Run Log" count={rows.length}>
        <label className="pulse-pop__toggle">
          <input
            type="checkbox"
            checked={errorsOnly}
            onChange={(e) => {
              setErrorsOnly(e.target.checked);
              setLimit(RUN_LOG_PAGE);
            }}
          />{" "}
          Errors only
        </label>
      </PopHead>
      {shown.length ? (
        <ul className="pulse-pop__list">
          {shown.map((r) => (
            <li key={r.key}>
              <button type="button" className="pulse-pop__row" onClick={() => setSel(r.key)}>
                {r.kind === "missed" ? (
                  <>
                    <span className="pulse-pop__row-meta">
                      <b>{r.missed.label}</b>
                      <span className="pulse-faint">{ago(r.missed.at)}</span>
                      <span className="pulse-capture--warn">didn't finish</span>
                    </span>
                    <span className="pulse-pop__row-sum">Sent, never logged</span>
                  </>
                ) : (
                  <>
                    <span className="pulse-pop__row-meta">
                      <b>{label(r.run.run)}</b>
                      <span className="pulse-faint">{ago(r.run.finishedAt)}</span>
                      {r.run.errors.length ? (
                        <span className={fixedLater(r.run, runs) ? "pulse-faint" : "pulse-capture--warn"} title={r.run.errors.join("; ")}>
                          ⚠ {r.run.errors.length} error{r.run.errors.length > 1 ? "s" : ""}{fixedLater(r.run, runs) ? " · fixed by a later run" : ""}
                        </span>
                      ) : r.run.sources.length ? null : <span className="pulse-faint">no sources read</span>}
                    </span>
                    <span className="pulse-pop__row-sum">{inlineCode(r.run.summary)}</span>
                  </>
                )}
              </button>
            </li>
          ))}
        </ul>
      ) : <p className="pulse-pop__empty">{errorsOnly ? "No runs with errors." : "No runs logged yet."}</p>}
      {rows.length > limit ? (
        <button type="button" className="pulse-menu__item pulse-pop__more" onClick={() => setLimit((n) => n + RUN_LOG_PAGE)}>Show more ({rows.length - limit})</button>
      ) : null}
    </>
  );
}

/** Toolbar icon button with a hover/focus tooltip. */
function ExpandButton({ icon, label, onClick }: { icon: string; label: string; onClick: () => void }) {
  return (
    <button type="button" className="pulse-xbtn" onClick={onClick} aria-label={label} data-tip={label}>
      <Icon name={icon} fallback="Check" className="pulse-xbtn__icon" aria-hidden />
    </button>
  );
}

/** Board items as the user should see them now: pending clicks applied, expired snoozes open. */
function useItems(snapshot: PulseSnapshot | null, overlay: Record<string, Partial<PulseItem>>): PulseItem[] {
  const minuteBucket = Math.floor(Date.now() / 60_000) * 60_000;
  return useMemo(
    () => withOverlay(snapshot?.items ?? [], overlay).map((i) => effectiveItem(i, minuteBucket)),
    [snapshot, overlay, minuteBucket],
  );
}

/** Rendered by bb on the right of the title bar (navPanel headerContent): capture status and Run now. */
function PulseHeader() {
  const { rpc, snapshot, overlay, mutate, call } = usePulse();
  const navigate = useBbNavigate();
  const [capturingRun, setCapturingRun] = useState<{ run: RunName; since: string } | null>(null);
  const [dispatching, setDispatching] = useState<ReadonlySet<RunName>>(new Set());
  const inFlight = useRef(new Set<RunName>());
  const [runError, setRunError] = useState("");
  const items = useItems(snapshot, overlay);
  // A capture is finished when a run logs after we started it, when that run records a failure
  // (a skipped send, a failed turn), or after 15 minutes as a fallback.
  const last = snapshot ? latestRun(snapshot) : undefined;
  const failure = capturingRun ? snapshot?.automations.find((a) => a.run === capturingRun.run)?.failure : null;
  const capturing = !!capturingRun && !(last && last.finishedAt > capturingRun.since) && !(failure && failure.at >= capturingRun.since)
    && Date.now() - Date.parse(capturingRun.since) < 15 * 60_000;
  useEffect(() => { if (capturingRun && !capturing) setCapturingRun(null); }, [capturingRun, capturing]);
  useEffect(() => {
    if (!runError) return;
    const t = setTimeout(() => setRunError(""), 60_000);
    return () => clearTimeout(t);
  }, [runError]);
  const startRun = useCallback(async (name: RunName) => {
    // One manual start per run at a time: a second click would only queue behind the first.
    if (inFlight.current.has(name)) return;
    inFlight.current.add(name);
    setDispatching(new Set(inFlight.current));
    const since = new Date().toISOString();
    const stop = () => setCapturingRun((cur) => (cur?.since === since ? null : cur));
    setCapturingRun({ run: name, since });
    setRunError("");
    try {
      const res = await rpc.call("pulse_run_now", { run: name });
      if (!res.sent) {
        // Nothing was sent (the thread was skipped, or bb still holds a queued message for it),
        // so no run will log: stop the spinner now, and say why when it was skipped.
        stop();
        if (res.reason?.startsWith("skipped")) setRunError(res.reason);
        requestRefetch(0);
      }
    } catch (cause) {
      // Say why in the title bar (the page banner shows the same text).
      stop();
      setRunError(errorText(cause));
      void call(Promise.reject(cause));
    } finally {
      inFlight.current.delete(name);
      setDispatching(new Set(inFlight.current));
    }
  }, [rpc, call]);
  if (!snapshot) return null;
  const ready = boardSummary(items, null).ready;
  return (
    <div className="pulse-hdr">
      {ready ? (
        <button type="button" className="pulse-chip pulse-chip--ready pulse-chip--unread" onClick={() => window.dispatchEvent(new CustomEvent("pulse:show-ready"))}
          title="Show the first item an agent finished">
          {ready} ready to review
        </button>
      ) : null}
      <CaptureControl snapshot={snapshot} capturing={capturing} runError={runError} dispatching={dispatching}
        onCapture={() => void startRun("hourly")}
        onRun={(a) => void startRun(a.run as RunName)}
        onToggle={(a) => void mutate(rpc.call("pulse_set_run_enabled", { run: a.run as RunName, enabled: isPaused(a) }))}
        onOpenThread={(id) => navigate.toThread(id)} />
    </div>
  );
}

const ACTION_LABEL: Record<ItemAction, string> = { done: "Marked done", dismiss: "Dismissed", snooze: "Snoozed", reopen: "Reopened" };
type Undo = { label: string; items: { id: string; prev: "open" | "waiting" }[]; at: number };
const UNDO_MS = 6000;
const LEAVE_MS = 160;

/** Fold the cards closed before they leave the board, so the rows below slide up instead of jumping. */
function collapseRows(root: HTMLElement | null, ids: string[]): Promise<unknown> {
  if (!root || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return Promise.resolve();
  return Promise.all(ids.map((id) => {
    const el = root.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(id)}"]`);
    if (!el?.animate) return undefined;
    const gap = parseFloat(getComputedStyle(el.parentElement ?? el).rowGap) || 0;
    // Last in its list: no gap below it to give back.
    const pull = el.nextElementSibling ? -gap : 0;
    el.style.overflow = "hidden";
    el.style.pointerEvents = "none";
    return el.animate(
      [{ height: `${el.offsetHeight}px`, opacity: 1 }, { height: "0px", opacity: 0, paddingTop: "0px", paddingBottom: "0px", borderWidth: "0px", marginBottom: `${pull}px` }],
      { duration: LEAVE_MS, easing: "ease-in", fill: "forwards" },
    ).finished.catch(() => undefined);
  }));
}

/** Active items by horizon, in board order. Within Later: actionable first, then waiting, then snoozed. */
function bucketed(rows: PulseItem[]): Record<Horizon, PulseItem[]> {
  const buckets: Record<Horizon, PulseItem[]> = { now: [], next: [], later: [], info: [] };
  for (const i of rows) if (isActive(i)) buckets[horizonOf(i)].push(i);
  const laterRank = (i: PulseItem) => (i.status === "open" ? 0 : i.status === "waiting" ? 1 : 2);
  buckets.later.sort((a, b) => laterRank(a) - laterRank(b));
  return buckets;
}

const SHORTCUTS: [string, string][] = [
  ["j / k", "Next / previous item"], ["Enter", "Open the source"], ["i", "Show or hide details"], ["e", "Done"], ["s", "Snooze"],
  ["x", "Dismiss"], ["a", "Start or open the agent thread"], [".", "Quick actions"], ["z", "Undo"], ["?", "This list"],
];

function PulsePage() {
  const { rpc, snapshot, overlay, taskDialog, error, setError, setOverlay, clearOverlay, mutate, call, retry } = usePulse();
  const navigate = useBbNavigate();
  const [filter, setFilter] = useState<"all" | Source>("all");
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [startingIds, setStartingIds] = useState<Set<string>>(new Set());
  const [undo, setUndo] = useState<Undo | null>(null);
  /** The row "N ready to review" points at; `n` changes on every click so a repeat refocuses it. */
  const [flash, setFlash] = useState<{ id: string; n: number } | null>(null);
  const [shortcuts, setShortcuts] = useState(false);
  const shortcutsClose = useRef<HTMLButtonElement>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const board = useRef<HTMLDivElement>(null);
  /** Cards folding closed on their way off the board. The keyboard skips them at once, not after the fold. */
  const leaving = useRef(new Set<string>());

  // "New" markers compare against the last time the user looked; leaving the panel counts as looking.
  const lastViewedOnOpen = useRef<string | null | undefined>(undefined);
  // Reopened before the last close's pulse_seen answered: the first snapshot can predate it, so
  // take the newer lastViewedAt once when it lands. Otherwise seen items would stay marked new.
  const awaitingSeen = useRef(seenPending > 0);
  if (snapshot && lastViewedOnOpen.current === undefined) lastViewedOnOpen.current = snapshot.lastViewedAt;
  else if (snapshot && awaitingSeen.current && (snapshot.lastViewedAt ?? "") > (lastViewedOnOpen.current ?? "")) {
    lastViewedOnOpen.current = snapshot.lastViewedAt;
    awaitingSeen.current = false;
  }
  useEffect(() => () => {
    seenPending++;
    void rpc.call("pulse_seen", null).then(accept).catch(() => undefined).finally(() => { seenPending--; });
    // The dialog lives in the shared store; left there, it would reopen with the panel.
    if (shared.taskDialog) setShared({ taskDialog: null });
  }, [rpc]);
  useEffect(() => () => clearTimeout(flashTimer.current), []);
  // Opening the shortcut list moves focus into it, and closing gives focus back.
  useEffect(() => {
    if (!shortcuts) return;
    const before = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
    shortcutsClose.current?.focus();
    return () => { if (before?.isConnected) before.focus(); else board.current?.focus(); };
  }, [shortcuts]);

  useEffect(() => {
    if (!undo) return;
    const t = setTimeout(() => setUndo(null), Math.max(0, undo.at + UNDO_MS - Date.now()));
    return () => clearTimeout(t);
  }, [undo]);

  const items = useItems(snapshot, overlay);

  /** Move the card at once; the server's snapshot replaces the guess, and a failure puts it back. */
  const act = useCallback(async (item: PulseItem, action: ItemAction, until?: string, { silent = false } = {}) => {
    const target = action === "reopen" ? "open" : action === "done" ? "done" : action === "dismiss" ? "dismissed" : "snoozed";
    // Done and Dismiss take the card off the board; Snooze only moves it to Later.
    if (target === "done" || target === "dismissed") {
      leaving.current.add(item.id);
      await collapseRows(board.current, [item.id]);
    }
    const token = setOverlay(item.id, { status: target as PulseItem["status"], snoozedUntil: action === "snooze" ? until ?? null : null });
    leaving.current.delete(item.id);
    const ok = await mutate(rpc.call("pulse_action", until ? { id: item.id, action, until } : { id: item.id, action }));
    clearOverlay(item.id, token);
    if (ok && !silent && action !== "reopen" && (item.status === "open" || item.status === "waiting")) {
      setUndo({ label: `${ACTION_LABEL[action]}: ${item.title}`, items: [{ id: item.id, prev: item.status }], at: Date.now() });
    }
    return ok;
  }, [rpc, mutate, setOverlay, clearOverlay]);

  const doUndo = useCallback(async () => {
    if (!undo) return;
    setUndo(null);
    for (const { id, prev } of undo.items) {
      const token = setOverlay(id, { status: prev, snoozedUntil: null });
      await mutate(rpc.call("pulse_action", { id, action: "reopen", restore: prev }));
      clearOverlay(id, token);
    }
  }, [undo, rpc, mutate, setOverlay, clearOverlay]);

  const startAction = useCallback(async (item: PulseItem) => {
    setStartingIds((s) => new Set(s).add(item.id));
    try {
      const res = (await call(rpc.call("pulse_start_action", { id: item.id }))) as { threadId: string; snapshot: PulseSnapshot } | null;
      if (res?.snapshot) accept(res.snapshot);
    } finally {
      setStartingIds((s) => { const n = new Set(s); n.delete(item.id); return n; });
    }
  }, [rpc, call]);

  const openAction = useCallback((item: PulseItem) => {
    if (!item.action) return;
    navigate.toThread(item.action.threadId);
    if (item.action.status !== "running" && !item.action.seenAt) void mutate(rpc.call("pulse_action_seen", { id: item.id }));
  }, [rpc, mutate, navigate]);

  const seenRef = lastViewedOnOpen.current ?? null;
  const { counts } = useMemo(() => boardSummary(items, seenRef), [items, seenRef]);
  // A source tab stays once shown, so clearing its last item doesn't slide the other tabs over.
  const shownFilters = useRef(new Set<Source>());
  for (const f of FILTERS) if (f !== "all" && counts[f]) shownFilters.current.add(f);
  const visible = filter === "all" ? items : items.filter((i) => i.source === filter);
  const buckets = bucketed(visible);
  const order = HORIZONS.flatMap((h) => buckets[h.key]);
  const closed = items.filter((i) => CLOSED_STATUSES.has(i.status)).sort((a, b) => (closedAt(b) > closedAt(a) ? 1 : -1));
  const problem = snapshot ? runProblem(snapshot) : null;
  const focusTarget = focusedId && order.some((i) => i.id === focusedId) ? focusedId : order[0]?.id ?? null;

  const focusRow = useCallback((id: string | null) => {
    setFocusedId(id);
    if (!id) return;
    requestAnimationFrame(() => board.current?.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(id)}"]`)?.focus());
  }, []);

  // "N ready to review" in the title bar: bring the first finished item into view. The chip counts
  // every source, so look past the source filter and drop the filter when it hides the item.
  useEffect(() => {
    const show = () => {
      const all = bucketed(items);
      const first = HORIZONS.flatMap((h) => all[h.key]).find((i) => i.action?.status === "ready" && !i.action.seenAt);
      if (!first) return;
      if (filter !== "all" && first.source !== filter) setFilter("all");
      setFocusedId(first.id);
      setFlash((f) => ({ id: first.id, n: (f?.n ?? 0) + 1 }));
      clearTimeout(flashTimer.current);
      flashTimer.current = setTimeout(() => setFlash(null), 1600);
    };
    window.addEventListener("pulse:show-ready", show);
    return () => window.removeEventListener("pulse:show-ready", show);
  }, [items, filter]);
  // After React commits, so a row the filter was hiding is in the DOM when it is looked up.
  useEffect(() => {
    if (!flash) return;
    const row = board.current?.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(flash.id)}"]`);
    row?.focus();
    row?.scrollIntoView?.({ block: "center", behavior: "smooth" });
  }, [flash, filter]);

  const clearFyis = useCallback(async (rows: PulseItem[]) => {
    const open = rows.filter((i) => i.status === "open");
    for (const i of open) leaving.current.add(i.id);
    await collapseRows(board.current, open.map((i) => i.id));
    const tokens = open.map((i) => { leaving.current.delete(i.id); return setOverlay(i.id, { status: "dismissed" }); });
    const results = await Promise.all(open.map((i) => mutate(rpc.call("pulse_action", { id: i.id, action: "dismiss" }))));
    open.forEach((i, n) => clearOverlay(i.id, tokens[n]!));
    // Undo only what was dismissed: a failed dismiss is back on the board already.
    const succeeded = open.filter((_, n) => results[n]);
    if (succeeded.length) setUndo({ label: `Cleared ${succeeded.length} FYI${succeeded.length > 1 ? "s" : ""}`, items: succeeded.map((i) => ({ id: i.id, prev: "open" as const })), at: Date.now() });
  }, [rpc, mutate, setOverlay, clearOverlay]);

  /** Triage from the keyboard. Ignored while typing, inside a menu, or in a popover. */
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const t = e.target as HTMLElement;
    if (t.closest('input, textarea, select, [contenteditable="true"], [role="menu"], .pulse-pop')) return;
    if (shortcuts && (e.key === "Escape" || e.key === "?") && (!t.closest('[role="dialog"]') || t.closest('.pulse-shortcuts'))) { e.preventDefault(); setShortcuts(false); return; }
    if (t.closest('[role="dialog"]')) return;
    const nav = order.filter((i) => !leaving.current.has(i.id));
    const index = nav.findIndex((i) => i.id === focusTarget);
    const cur = index >= 0 ? nav[index] : undefined;
    const row = cur ? board.current?.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(cur.id)}"]`) : null;
    const onRow = !!row && t === row;
    const neighbour = () => nav[index + 1]?.id ?? nav[index - 1]?.id ?? null;
    const actionable = cur && (cur.status === "open" || cur.status === "waiting");
    const press = (label: string) => row?.querySelector<HTMLElement>(`[aria-label="${label}"]`)?.click();
    let handled = true;
    switch (e.key) {
      case "j": case "ArrowDown": focusRow(nav[Math.min(nav.length - 1, index + 1)]?.id ?? null); break;
      case "k": case "ArrowUp": focusRow(nav[Math.max(0, index - 1)]?.id ?? null); break;
      case "Enter": if (onRow) row?.querySelector<HTMLElement>(".pulse-item__title .pulse-link")?.click(); else handled = false; break;
      case "i": if (cur) setExpandedId((id) => (id === cur.id ? null : cur.id)); break;
      case "e": if (actionable) { const next = neighbour(); void act(cur, "done"); focusRow(next); } break;
      case "x": if (cur && cur.status !== "snoozed") { const next = neighbour(); void act(cur, "dismiss"); focusRow(next); } break;
      case "s": if (actionable) press("Snooze"); break;
      case ".": if (actionable) press("Quick actions"); break;
      case "a": if (actionable) { if (cur.action?.status === "running") openAction(cur); else void startAction(cur); } break;
      case "z": void doUndo(); break;
      case "?": setShortcuts(true); break;
      default: handled = false;
    }
    if (handled) e.preventDefault();
  };

  const list = (rows: PulseItem[], compact = false) => (
    <ul className={`pulse-list${compact ? " pulse-list--compact" : ""}`}>
      {rows.map((i) => <ItemRow key={i.id} item={i} compact={compact} fresh={isNew(i, seenRef) && i.status !== "snoozed"}
        focused={focusTarget === i.id} expanded={expandedId === i.id} starting={startingIds.has(i.id)} flash={flash?.id === i.id} rpc={rpc} tasksAvailable={!!snapshot?.tasksAvailable} unlinkAvailable={snapshot?.taskIntegrationEnabled !== false && !!(snapshot?.tasksPluginEnabled ?? snapshot?.tasksAvailable)} suggestions={snapshot?.taskSuggestions}
        onFocus={() => setFocusedId(i.id)} onToggle={() => setExpandedId((id) => (id === i.id ? null : i.id))}
        onAction={(a, u) => void act(i, a, u)} onStartAction={() => void startAction(i)} onOpenAction={() => openAction(i)} />)}
    </ul>
  );

  // Nothing to do (and Pulse is set up): one line instead of four empty sections.
  const allClear = snapshot && !snapshot.needsProject && order.length === 0;
  const next = snapshot ? nextRun(snapshot.automations) : null;

  return (
    <div className="pulse" ref={board} tabIndex={-1} onKeyDown={onKeyDown}>
      {/* On document.body: bb's split panes isolate their stacking, which would trap a fixed overlay inside the pane. */}
      {taskDialog ? createPortal(<TaskDialog item={snapshot?.items.find((item) => item.id === taskDialog.item.id) ?? taskDialog.item} rpc={rpc} mode={taskDialog.mode} recommendation={taskDialog.recommendation} suggestions={snapshot?.taskSuggestions} integrationEnabled={snapshot?.taskIntegrationEnabled !== false} onClose={() => setShared({ taskDialog: null })} restoreFocus={() => { const trigger = taskDialog.trigger; if (trigger?.isConnected) trigger.focus(); else board.current?.focus(); }} />, document.body) : null}
      <div className="pulse__inner" inert={!!taskDialog}>
        <header className="pulse-top">
          <nav className="pulse-filters" aria-label="Filter by source">
            {FILTERS.filter((f) => f === "all" || counts[f] || filter === f || shownFilters.current.has(f)).map((f) => (
              <button key={f} type="button" className={`pulse-filter${filter === f ? " pulse-filter--on" : ""}`} onClick={() => setFilter(f)} aria-pressed={filter === f}>
                {f === "all" ? "All" : SOURCE_LABEL[f]}
                {f !== "all" || counts[f] ? <span className="pulse-filter__n">{counts[f] ?? 0}</span> : null}
              </button>
            ))}
          </nav>
          {snapshot ? (
            <div className="pulse-top__actions">
              <ExpandButton icon="pulse-check-check" label="Mark all seen"
                onClick={() => { lastViewedOnOpen.current = new Date().toISOString(); void mutate(rpc.call("pulse_seen", null)); }} />
              <HeaderPopover icon="Clock" label={problem ? `Run Log (${problemText(problem)})` : "Run Log"} short="Run Log" warn={!!problem}>
                {(close) => <RunLogPopover snapshot={snapshot} onOpenThread={(id) => { close(); navigate.toThread(id); }} />}
              </HeaderPopover>
              <HeaderPopover icon="pulse-more" label="More actions" short="More">
                {(close) => <MoreMenu closed={closed} onReopen={(i) => void act(i, "reopen")} onShortcuts={() => { close(false); setShortcuts(true); }} />}
              </HeaderPopover>
            </div>
          ) : null}
        </header>

        {error && !snapshot ? (
          <div className="pulse-error" role="alert">
            {error}{" "}
            <button type="button" className="pulse-link" onClick={retry}>
              Retry
            </button>
          </div>
        ) : null}

        {snapshot?.recovered ? (
          <div className="pulse-setup pulse-setup--warn" role="status">
            {snapshot.recovered.file.split("/").pop()} could not be read ({snapshot.recovered.error}), so Pulse is showing its last good copy. The next change repairs the file; <code className="pulse-code">pulse doctor</code> checks the store.
          </div>
        ) : null}

        {snapshot?.needsProject ? (
          <div className="pulse-setup" role="status">
            Pick a project in <b>Settings › Plugins › Pulse</b> (and say how agents reach Slack, Gmail and Calendar). Pulse creates its run threads there on the first run.
          </div>
        ) : snapshot?.projectSetLive ? (
          <div className="pulse-setup" role="status">
            Project set: runs work now. <b>bb plugin list</b> keeps showing "needs configuration" until the next <code className="pulse-code">bb plugin reload pulse</code>.
          </div>
        ) : null}

        {snapshot?.homePending ? (
          <div className="pulse-setup" role="status">
            The store directory setting changed. Pulse keeps using {snapshot.home} until you run <code className="pulse-code">bb plugin reload pulse</code>.
          </div>
        ) : null}

        {!snapshot ? <p className="pulse-empty">{error ? "Couldn't load the board yet; retrying…" : "Loading…"}</p> : null}

        {allClear ? (
          <div className="pulse-clear" role="status">
            <b>All clear</b>{next ? <span className="pulse-faint"> · next run {when(next)?.text}</span> : null}
          </div>
        ) : snapshot ? (
          <>
            {HORIZONS.map((h) => (
              <Section key={h.key} title={h.title} count={buckets[h.key].length} hint={h.hint} empty={h.empty} variant={h.key === "info" ? "info" : undefined}
                action={h.key === "info" && buckets.info.some((i) => i.status === "open")
                  ? <button type="button" className="pulse-link pulse-section__action" onClick={() => void clearFyis(buckets.info)}>Clear all</button>
                  : undefined}>
                {list(buckets[h.key], h.key === "info")}
              </Section>
            ))}
          </>
        ) : null}

        {/* Undo and action errors float over the board, so showing or hiding them never moves the cards. */}
        <div className="pulse-toasts"><div className="pulse-toasts__stack">
          {error && snapshot ? (
            <div className="pulse-toast pulse-toast--error" role="alert">
              <span className="pulse-toast__text">{error}</span>
              <button type="button" className="pulse-link" onClick={() => setError("")}>Dismiss</button>
            </div>
          ) : null}
          {undo ? (
            <div className="pulse-toast" role="status">
              <span className="pulse-toast__text">{undo.label}</span>
              <button type="button" className="pulse-link" onClick={() => void doUndo()}>Undo</button>
            </div>
          ) : null}
        </div></div>

        {shortcuts ? createPortal(
          <div className="pulse-shortcuts" role="dialog" aria-label="Keyboard shortcuts">
            <div className="pulse-pop__head"><h3>Keyboard shortcuts</h3><button ref={shortcutsClose} type="button" className="pulse-link pulse-shortcuts__close" onClick={() => setShortcuts(false)}>Close</button></div>
            <dl>{SHORTCUTS.map(([k, v]) => <div key={k}><dt><kbd>{k}</kbd></dt><dd>{v}</dd></div>)}</dl>
          </div>,
          document.body,
        ) : null}
      </div>
    </div>
  );
}

// Lucide "sparkles", "bot", "check-check", "triangle-alert" and "ellipsis-vertical" (ISC); bb's built-in set lacks them.
const svgIcon = (paths: string[]) => ({ className }: { className?: string }) => (
  <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    {paths.map((d) => <path key={d} d={d} />)}
  </svg>
);
const SparklesIcon = svgIcon([
  "M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z",
  "M20 3v4", "M22 5h-4", "M4 17v2", "M5 18H3",
]);
const BotIcon = svgIcon(["M12 8V4H8", "M2 14h2", "M20 14h2", "M15 13v2", "M9 13v2", "M6 8h12a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z"]);
const CheckCheckIcon = svgIcon(["M18 6 7 17l-5-5", "m22 10-7.5 7.5L13 16"]);
const MoreIcon = ({ className }: { className?: string }) => (
  <svg className={className} viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <circle cx="12" cy="5" r="1.6" /><circle cx="12" cy="12" r="1.6" /><circle cx="12" cy="19" r="1.6" />
  </svg>
);
const AlertIcon = svgIcon(["m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3", "M12 9v4", "M12 17h.01"]);

type CaptureModel = { providerId: string; model: string; reasoningLevel: string };
const EMPTY_CAPTURE_MODEL: CaptureModel = { providerId: "", model: "", reasoningLevel: "" };

function CaptureModelSettings() {
  const rpc = useRpc<typeof rpcContract>();
  const [value, setValue] = useState<CaptureModel | null>(null);
  const [loadError, setLoadError] = useState("");
  const [saveError, setSaveError] = useState("");
  const [saving, setSaving] = useState(false);
  const mounted = useRef(true);
  const loadSeq = useRef(0);
  const writes = useRef(0);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const next = await rpc.call("pulse_model_get", null);
      if (!mounted.current || seq !== loadSeq.current || writes.current > 0) return;
      setValue(next);
      setLoadError("");
    } catch (cause) {
      if (!mounted.current || seq !== loadSeq.current) return;
      setLoadError(errorText(cause));
    }
  }, [rpc]);

  useEffect(() => {
    void load();
  }, [load]);
  useRealtime("pulse-changed", () => {
    void load();
  });

  const save = useCallback(
    async (next: CaptureModel) => {
      if (writes.current > 0) return;
      writes.current += 1;
      loadSeq.current += 1;
      setSaving(true);
      setSaveError("");
      try {
        const saved = await rpc.call("pulse_model_set", next);
        if (mounted.current) setValue(saved);
      } catch (cause) {
        if (mounted.current) setSaveError(errorText(cause));
      } finally {
        writes.current -= 1;
        if (mounted.current) setSaving(false);
      }
    },
    [rpc],
  );

  if (value === null) {
    return (
      <div className="task-settings">
        <p className="task-settings__status" role="status">
          {loadError ? `Model settings could not be loaded: ${loadError}` : "Loading model settings…"}
        </p>
      </div>
    );
  }

  const isCustom = !!(value.providerId || value.model || value.reasoningLevel);
  const pickerValue: ExperimentalProviderModelPickerValue = {
    providerId: value.providerId,
    model: value.model,
    reasoningLevel: value.reasoningLevel as ExperimentalProviderModelPickerValue["reasoningLevel"],
  };

  return (
    <div className="task-settings" aria-busy={saving}>
      <div className="task-settings__row">
        <div className="task-settings__text">
          <span className="task-settings__label">Model and reasoning level</span>
          <p className="task-settings__description">
            {isCustom
              ? `Using ${[value.providerId, value.model, value.reasoningLevel].filter(Boolean).join(" / ")} for capture runs.`
              : "Using thread default for capture runs."}
          </p>
        </div>
        <div className="task-settings__actions">
          <ProviderModelPicker
            value={pickerValue}
            disabled={saving}
            align="end"
            onChange={(next) => {
              void save({
                providerId: next.providerId,
                model: next.model,
                reasoningLevel: next.reasoningLevel ?? "",
              });
            }}
          />
          <button
            type="button"
            className="task-settings__btn"
            disabled={saving || !isCustom}
            onClick={() => {
              void save(EMPTY_CAPTURE_MODEL);
            }}
          >
            Use thread default
          </button>
        </div>
      </div>
      {saveError ? (
        <p className="task-settings__error" role="alert">
          Settings were not saved: {saveError}
        </p>
      ) : null}
      {loadError ? (
        <p className="task-settings__error" role="status">
          Showing the last known settings: {loadError}
        </p>
      ) : null}
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.settingsSection({ id: "capture-model", title: "Capture run model", component: CaptureModelSettings });
  app.slots.settingsSection({ id: "task-integration", title: "Task integration", component: TaskIntegrationSettings });
  app.experimental_icons.register({ name: "pulse-sparkles", component: SparklesIcon });
  app.experimental_icons.register({ name: "pulse-alert", component: AlertIcon });
  app.experimental_icons.register({ name: "pulse-bot", component: BotIcon });
  app.experimental_icons.register({ name: "pulse-check-check", component: CheckCheckIcon });
  app.experimental_icons.register({ name: "pulse-more", component: MoreIcon });
  app.slots.navPanel({
    id: "board",
    title: "Pulse",
    icon: "Activity",
    path: "board",
    component: PulsePage,
    headerContent: PulseHeader,
  });
});
