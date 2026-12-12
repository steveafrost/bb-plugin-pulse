// A fake bb for server tests: records schedules, services, events, warnings and every SDK call,
// and keeps a per-thread queue so queue-if-active sends to a busy thread behave like the host's.
import { afterEach } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createPulseServer, type PulseInternalOptions } from "../server.ts";

// A settings row with no store directory falls back to $PULSE_HOME, then ~/.config/pulse. Point
// that fallback at a scratch directory, so no server test can ever write to the real store.
process.env.PULSE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "pulse-fallback-"));

export type Fn = (...args: any[]) => any;
type Thread = { id: string; status: string; createdAt: number; archivedAt: number | null; deletedAt: number | null; visibility: string; queuedMessageCount?: number; providerId?: string };
/** A row in a thread's queue, shaped like the host's (ThreadQueuedMessage). */
export type QueuedRow = {
  id: string; updatedAt: number;
  /** The plugin that queued the row, as the host stamps it; null for a message the user queued. */
  originPluginId?: string | null;
  waitingOn?: { kind: string; [key: string]: unknown } | null;
  payload: { kind: string };
  content: { type: string; text: string }[];
};
/**
 * A queued row. The host stamps the sending plugin's id on everything a plugin queues and leaves a
 * user's own message null, so tests that mean "Pulse's row" must say so.
 */
export const makeQueueEntry = (row: Partial<QueuedRow> & { id: string }): QueuedRow => ({
  updatedAt: 1, originPluginId: null, waitingOn: null, payload: { kind: "inline" },
  content: [{ type: "text", text: "my own note" }], ...row,
});

export const MIN = 60_000;

/**
 * Users cannot set a cron: each run is on or off, on a built-in schedule. Schedule tests still need
 * a tick a few minutes from now, so a `hourlyCron`/`dailyCron`/`weeklyCron` passed to `fakeBb` (or
 * to `changeSettings`) does two things. It is the legacy native value, so an empty one migrates to
 * "off" as it did for real installs. A non-empty one also becomes that run's schedule through the
 * server's internal option, which no setting or RPC can reach.
 */
const CRON_KEYS = { hourlyCron: "hourly", dailyCron: "daily", weeklyCron: "weekly" } as const;
const internals = new WeakMap<object, PulseInternalOptions>();
const testCron = (cron: NonNullable<PulseInternalOptions["cron"]>, values: Record<string, unknown>) => {
  for (const [key, run] of Object.entries(CRON_KEYS)) {
    const value = values[key];
    if (typeof value === "string" && value.trim()) cron[run] = value.trim();
  }
};
/** Load the plugin on a fake bb, with that fake's test schedules. */
export const plugin = (bb: unknown) => createPulseServer(bb as never, internals.get(bb as object));

export function fakeBb({ threads: seed = {}, overrides = {}, settings: initial = {}, kv: kvSeed = {} }: { threads?: Record<string, Partial<Thread>>; overrides?: Record<string, Fn>; settings?: Record<string, unknown>; kv?: Record<string, unknown> } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pulse-srv-"));
  const kv = new Map<string, unknown>(Object.entries(kvSeed));
  const rpc: Record<string, Fn> = {};
  const events: Record<string, Fn[]> = {};
  const calls: Record<string, unknown[][]> = {};
  const onChange: Fn[] = [];
  const schedules: Record<string, { cron: string; fn: Fn }> = {};
  const services: Record<string, { start: (signal: AbortSignal) => Promise<void> }> = {};
  const warns: string[] = [];
  const infos: string[] = [];
  const disposers: Fn[] = [];
  const threadState = new Map<string, Thread>();
  const queues = new Map<string, QueuedRow[]>();
  const thread = (id: string): Thread => {
    if (!threadState.has(id)) threadState.set(id, { id, status: "idle", createdAt: Date.now(), archivedAt: null, deletedAt: null, visibility: "hidden" });
    return threadState.get(id)!;
  };
  for (const [id, t] of Object.entries(seed)) Object.assign(thread(id), t);
  let spawned = 0;
  const cron: NonNullable<PulseInternalOptions["cron"]> = {};
  testCron(cron, initial);
  let values: Record<string, unknown> = {};
  let declared: string[] = [];
  /** Every descriptor map passed to `bb.settings.define`, in call order. */
  const descriptors: Record<string, { default?: unknown; label?: string; type?: string }>[] = [];
  const onlyDeclared = (all: Record<string, unknown>) => Object.fromEntries(Object.entries(all).filter(([k]) => declared.includes(k)));
  const record = (name: string, impl: Fn) => async (...args: unknown[]) => {
    (calls[name] ??= []).push(args);
    return impl(...args);
  };
  const impls: Record<string, Fn> = {
    "threads.get": ({ threadId }: { threadId: string }) => ({ ...thread(threadId), queuedMessageCount: queues.get(threadId)?.length ?? 0 }),
    "threads.spawn": () => { const id = spawned++ ? `thr_new${spawned}` : "thr_new"; thread(id); return { id }; },
    "threads.send": ({ threadId, input }: { threadId: string; input: { text: string }[] }) => {
      if (thread(threadId).status === "active") {
        const q = queues.get(threadId) ?? [];
        const text = input[0]!.text;
        // The host stamps the sending plugin's id on the row it queues.
        q.push(makeQueueEntry({ id: `q${q.length + 1}`, updatedAt: Date.now(), originPluginId: "pulse", content: [{ type: "text", text }] }));
        queues.set(threadId, q);
      }
      return {};
    },
    "threads.update": () => ({}),
    "threads.stop": () => ({}),
    "threads.archive": ({ threadId }: { threadId: string }) => { thread(threadId).archivedAt = Date.now(); return {}; },
    "threads.output": () => ({ output: null }),
    "threads.retry": () => ({ kind: "queued" }),
    "threads.list": () => [],
    "threads.experimental_listPluginMetadata": () => ({ threads: [] }),
    "projects.list": () => [{ id: "proj_1", name: "Pulse work", kind: "standard" }, { id: "proj_personal", name: "Personal", kind: "personal" }],
    "plugins.list": () => ({ plugins: [{ id: "jev", enabled: true, status: "running" }] }),
    "plugins.callRpc": ({ pluginId }: { pluginId: string }) => { if (pluginId === "tasks") throw new Error("plugin unavailable"); return {}; },
    "queued.list": ({ threadId }: { threadId: string }) => queues.get(threadId) ?? [],
    "queued.delete": ({ threadId, queuedMessageId }: { threadId: string; queuedMessageId: string }) => {
      queues.set(threadId, (queues.get(threadId) ?? []).filter((r) => r.id !== queuedMessageId));
      return {};
    },
    "queued.update": ({ threadId, queuedMessageId, input }: { threadId: string; queuedMessageId: string; input: { text: string }[] }) => {
      const row = queues.get(threadId)?.find((r) => r.id === queuedMessageId);
      if (row) { row.content = [{ type: "text", text: input[0]!.text }]; row.updatedAt = Date.now(); }
      return {};
    },
    ...overrides,
  };
  const area = (prefix: string, names: string[]) => Object.fromEntries(names.map((n) => [n, record(`${prefix}.${n}`, (...a: unknown[]) => impls[`${prefix}.${n}`]!(...a))]));
  const threadsArea = area("threads", ["get", "spawn", "send", "update", "stop", "archive", "output", "retry", "list", "experimental_listPluginMetadata"]);
  const bb = {
    pluginId: "pulse",
    settings: {
      define(desc: Record<string, { default?: unknown }>) {
        const defaults = Object.fromEntries(Object.entries(desc).map(([k, d]) => [k, d.default ?? ""]));
        // Like the SDK, the fake reads only the keys this load declared: a setting that moved out of
        // `bb.settings.define` is invisible here, whatever the native page still stores for it.
        declared = Object.keys(desc);
        descriptors.push(desc);
        values = onlyDeclared({ ...defaults, project: "proj_1", storeDir: home, ...initial });
        return { get: async () => ({ ...values }), onChange: (f: Fn) => onChange.push(f) };
      },
    },
    status: { needsConfiguration: () => undefined },
    storage: { kv: { get: async (k: string) => kv.get(k), set: async (k: string, v: unknown) => void kv.set(k, v), delete: async (k: string) => void kv.delete(k) } },
    sdk: {
      threads: { ...threadsArea, queuedMessages: area("queued", ["list", "update", "delete"]) },
      threadSections: { list: async () => [{ id: "sec_1", name: "Pulse" }], create: async () => ({ id: "sec_1" }) },
      plugins: area("plugins", ["callRpc", "list"]),
      projects: area("projects", ["list"]),
    },
    log: { info: (m: string) => void infos.push(m), warn: (m: string) => void warns.push(m) },
    background: {
      schedule: (name: string, cron: string, fn: Fn) => { schedules[name] = { cron, fn }; },
      service: (name: string, s: { start: (signal: AbortSignal) => Promise<void> }) => { services[name] = s; },
    },
    realtime: { publish: record("realtime.publish", () => undefined) },
    rpc: { register: (_c: unknown, handlers: Record<string, Fn>) => Object.assign(rpc, handlers) },
    events: { on: (name: string, f: Fn) => void (events[name] ??= []).push(f) },
    onDispose: (f: Fn) => void disposers.push(f),
  };
  const loaded = {
    bb, home, kv, rpc, calls, descriptors, schedules, services, warns, infos, events, thread, queues,
    count: (name: string) => calls[name]?.length ?? 0,
    sends: () => (calls["threads.send"] ?? []).map(([a]) => (a as { threadId: string }).threadId),
    emit: async (name: string, payload: unknown) => { for (const f of events[name] ?? []) await f(payload); },
    changeSettings: (next: Record<string, unknown>) => { testCron(cron, next); values = onlyDeclared({ ...values, ...next }); onChange.forEach((f) => f({ ...values })); },
    tick: async (run: string) => schedules[`run-${run}`]!.fn(),
    automation: async (run: string) => (await rpc.pulse_snapshot!(null)).automations.find((a: { run: string }) => a.run === run),
    /** Run the reconcile service's first pass (catch-up + housekeeping), then stop it. */
    startServices: async () => {
      const ac = new AbortController();
      const done = services["action-reconcile"]!.start(ac.signal);
      await new Promise((r) => setTimeout(r, 20));
      ac.abort();
      await done;
    },
  };
  internals.set(bb, { cron });
  live.push(async () => { for (const d of disposers) await d(); });
  return loaded;
}

const live: (() => Promise<void>)[] = [];
afterEach(async () => { while (live.length) await live.pop()!(); });
export const settle = () => new Promise((r) => setTimeout(r, 10));
/** A daily cron whose tick is `offsetMin` minutes from now (negative = in the past). */
export const cronAt = (offsetMin: number) => { const d = new Date(Date.now() + offsetMin * MIN); return `${d.getMinutes()} ${d.getHours()} * * *`; };

