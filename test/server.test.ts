// Server paths behind past outages: dead run threads, unrecorded action threads,
// schedule state after a settings change, and thread probes per snapshot.
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { plugin } from "./fake-bb.ts";
import * as store from "../lib/store.mjs";
import { fakeBb as richBb, makeQueueEntry } from "./fake-bb.ts";

type Fn = (...args: any[]) => any;

function fakeBb(overrides: Record<string, unknown> = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pulse-server-"));
  const kv = new Map<string, unknown>();
  const rpc: Record<string, Fn> = {};
  const events: Record<string, Fn[]> = {};
  const calls: Record<string, unknown[][]> = {};
  const onChange: Fn[] = [];
  const disposers: Fn[] = [];
  let values: Record<string, unknown> = {};
  const record = (name: string, impl: Fn = () => undefined) => async (...args: unknown[]) => {
    (calls[name] ??= []).push(args);
    return impl(...args);
  };
  const threads: Record<string, Fn> = {
    get: () => ({ id: "x", archivedAt: null, deletedAt: null, visibility: "hidden", status: "idle" }),
    spawn: () => ({ id: "thr_new" }),
    send: () => ({}),
    update: () => ({}),
    stop: () => ({}),
    archive: () => ({}),
    output: () => ({ output: null }),
    ...(overrides as Record<string, Fn>),
  };
  const bb = {
    settings: {
      define(desc: Record<string, { default?: unknown }>) {
        const defaults = Object.fromEntries(Object.entries(desc).map(([k, d]) => [k, d.default ?? ""]));
        values = { ...defaults, project: "proj_1", storeDir: home };
        return { get: async () => ({ ...values }), onChange: (f: Fn) => onChange.push(f) };
      },
    },
    status: { needsConfiguration: () => undefined },
    storage: { kv: { get: async (k: string) => kv.get(k), set: async (k: string, v: unknown) => void kv.set(k, v), delete: async (k: string) => void kv.delete(k) } },
    sdk: {
      threads: Object.fromEntries(Object.entries(threads).map(([k, f]) => [k, record(`threads.${k}`, f)])),
      threadSections: { list: async () => [{ id: "sec_1", name: "Pulse" }], create: async () => ({ id: "sec_1" }) },
      plugins: { callRpc: async () => ({}) },
    },
    log: { info: () => undefined, warn: () => undefined },
    background: { schedule: () => undefined, service: () => undefined },
    realtime: { publish: () => undefined },
    rpc: { register: (_c: unknown, handlers: Record<string, Fn>) => Object.assign(rpc, handlers) },
    events: { on: (name: string, f: Fn) => void (events[name] ??= []).push(f) },
    onDispose: (f: Fn) => void disposers.push(f),
  };
  const loaded = { bb, home, kv, rpc, calls,
    count: (name: string) => calls[name]?.length ?? 0,
    emit: (name: string, payload: unknown) => events[name]?.forEach((f) => f(payload)),
    changeSettings: (next: Record<string, unknown>) => { values = { ...values, ...next }; onChange.forEach((f) => f({ ...values })); },
  };
  live.push(async () => { for (const d of disposers) await d(); });
  return loaded;
}

// Close each plugin's store watcher and publish timer so the test process can exit.
const live: (() => Promise<void>)[] = [];
afterEach(async () => { while (live.length) await live.pop()!(); });

const item = { id: "slack:1", source: "slack", kind: "reply", title: "Answer Sam" };

test("a run whose cached thread was archived spawns and remembers a new one", async () => {
  const f = fakeBb({ get: () => ({ id: "thr_old", archivedAt: 1, deletedAt: null }) });
  await plugin(f.bb as never);
  f.kv.set("thread:hourly", "thr_old");
  const res = await f.rpc.pulse_run_now!({ run: "hourly" });
  assert.equal(res.threadId, "thr_new");
  assert.equal(f.count("threads.send"), 0);
  assert.equal(f.kv.get("thread:hourly"), "thr_new");
  assert.equal(store.getRunThreads(f.home).hourly, "thr_new");
});

test("a run thread that dies between probe and send is replaced, not wedged", async () => {
  const f = fakeBb({ send: () => { throw new Error("409: thread is archived"); } });
  await plugin(f.bb as never);
  f.kv.set("thread:daily", "thr_old");
  const res = await f.rpc.pulse_run_now!({ run: "daily" });
  assert.equal(res.threadId, "thr_new");
  assert.equal(f.count("threads.spawn"), 1);
});

test("a pinned run thread whose send fails for good is skipped on later runs", async () => {
  const send = { ok: false };
  const f = fakeBb({
    send: ({ threadId }: { threadId: string }) => {
      if (threadId === "thr_pinned" && !send.ok) throw new Error("409: environment is unavailable");
      return {};
    },
  });
  await plugin(f.bb as never);
  f.changeSettings({ hourlyThread: "thr_pinned" });
  const first = await f.rpc.pulse_run_now!({ run: "hourly" });
  assert.equal(first.threadId, "thr_new");
  const second = await f.rpc.pulse_run_now!({ run: "hourly" });
  assert.equal(second.threadId, "thr_new", "the replacement is reused, not another fresh thread");
  assert.equal(f.count("threads.spawn"), 1);
  assert.deepEqual(f.calls["threads.send"]?.map(([a]) => (a as { threadId: string }).threadId), ["thr_pinned", "thr_new"]);
  // Pinning a different thread tries the new pin.
  f.changeSettings({ hourlyThread: "thr_other" });
  const third = await f.rpc.pulse_run_now!({ run: "hourly" });
  assert.equal(third.threadId, "thr_other");
  // Changing back to a repaired pin tries it again instead of trusting the old dead marker.
  send.ok = true;
  f.changeSettings({ hourlyThread: "thr_pinned" });
  const fourth = await f.rpc.pulse_run_now!({ run: "hourly" });
  assert.equal(fourth.threadId, "thr_pinned");
});

test("an action thread that can't be recorded is stopped and archived, and the click fails", async () => {
  const f = fakeBb({
    // The item disappears while the thread spawns, so recording the action fails.
    spawn: () => { fs.writeFileSync(path.join(f.home, "items.json"), JSON.stringify({ version: 1, items: {} })); return { id: "thr_orphan" }; },
  });
  await plugin(f.bb as never);
  store.upsert([item], "hourly", f.home);
  await assert.rejects(f.rpc.pulse_start_action!({ id: item.id }), /Couldn't record the agent thread/);
  assert.deepEqual(f.calls["threads.stop"]?.[0]?.[0], { threadId: "thr_orphan" });
  assert.deepEqual(f.calls["threads.archive"]?.[0]?.[0], { threadId: "thr_orphan" });
});

test("a finished action thread settles to ready with its Ready line", async () => {
  const f = fakeBb({ spawn: () => ({ id: "thr_act" }) });
  await plugin(f.bb as never);
  store.upsert([item], "hourly", f.home);
  await f.rpc.pulse_start_action!({ id: item.id });
  f.emit("thread.idle", { thread: { id: "thr_act" }, lastAssistantText: "Drafted it.\n\n**Ready:** reply to Sam drafted" });
  const action = store.getItem(item.id, f.home).action;
  assert.equal(action.status, "ready");
  assert.equal(action.summary, "reply to Sam drafted");
});

test("a changed schedule shows as pending reload, not paused, until reload", async () => {
  const f = fakeBb();
  await plugin(f.bb as never);
  // Turning a run off is the only schedule change a user can make; bb cannot unschedule it live.
  await f.rpc.pulse_settings_set!({ hourlyEnabled: false });
  const snap = await f.rpc.pulse_snapshot!(null);
  const hourly = snap.automations.find((a: { run: string }) => a.run === "hourly");
  assert.equal(hourly.pendingReload, true);
  assert.equal(hourly.paused, false);
  assert.equal(hourly.enabled, false);
  assert.equal(snap.automations.find((a: { run: string }) => a.run === "daily").pendingReload, false);
});

test("back-to-back snapshots reuse thread probes; a run still probes fresh", async () => {
  const f = fakeBb();
  await plugin(f.bb as never);
  for (const run of ["hourly", "daily", "weekly"]) f.kv.set(`thread:${run}`, `thr_${run}`);
  await f.rpc.pulse_snapshot!(null);
  const first = f.count("threads.get");
  assert.equal(first, 3);
  await f.rpc.pulse_snapshot!(null);
  await f.rpc.pulse_snapshot!(null);
  assert.equal(f.count("threads.get"), first);
  await f.rpc.pulse_run_now!({ run: "hourly" });
  assert.ok(f.count("threads.get") > first);
});

// ---- 0.1.31 bug hunt ----

const flush = async (turns = 20) => { for (let i = 0; i < turns; i++) await new Promise((r) => setImmediate(r)); };
/** Make every read of the item store throw: the file and its backup are both torn. */
const breakStore = (home: string) => {
  for (const file of ["items.json", "items.json.bak"]) fs.writeFileSync(path.join(home, file), "{ torn");
};

test("the reconcile loop survives a store error and thread events do not throw on one", async (t) => {
  const f = richBb({ overrides: { "threads.spawn": () => ({ id: "thr_act" }) } });
  await plugin(f.bb as never);
  store.upsert([item], "hourly", f.home);
  await f.rpc.pulse_start_action!({ id: item.id });
  breakStore(f.home);
  for (const name of ["thread.idle", "thread.failed", "thread.active"]) {
    await assert.doesNotReject(f.emit(name, { thread: { id: "thr_act" }, lastAssistantText: "", error: "x" }), name);
  }
  assert.ok(f.warns.some((w) => w.startsWith("action settle thr_act:")), "the settle failure is logged");

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const ac = new AbortController();
  const done = f.services["action-reconcile"]!.start(ac.signal);
  const passes = () => f.warns.filter((w) => w.startsWith("action reconcile:")).length;
  await flush();
  assert.equal(passes(), 1, "the first pass logged the store error");
  t.mock.timers.tick(2 * 60_000);
  await flush();
  assert.equal(passes(), 2, "the loop ran again after the error");
  ac.abort();
  await assert.doesNotReject(done);
});

test("repeated reconcile cycles do not pile abort listeners on the signal", async (t) => {
  const f = richBb();
  await plugin(f.bb as never);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const ac = new AbortController();
  let listeners = 0;
  const add = ac.signal.addEventListener.bind(ac.signal);
  const remove = ac.signal.removeEventListener.bind(ac.signal);
  ac.signal.addEventListener = ((type: string, ...rest: [never]) => { if (type === "abort") listeners++; return add(type, ...rest); }) as never;
  ac.signal.removeEventListener = ((type: string, ...rest: [never]) => { if (type === "abort") listeners--; return remove(type, ...rest); }) as never;
  const done = f.services["action-reconcile"]!.start(ac.signal);
  await flush();
  const resting = listeners;
  for (let cycle = 0; cycle < 5; cycle++) {
    t.mock.timers.tick(2 * 60_000);
    await flush();
  }
  assert.equal(listeners, resting, "each sleep removes its listener when the timer fires");
  ac.abort();
  await done;
});

test("a store watcher error is logged instead of crashing the plugin", async (t) => {
  let watcher: import("node:events").EventEmitter | undefined;
  const watch = fs.watch;
  t.mock.method(fs, "watch", ((...args: Parameters<typeof fs.watch>) => (watcher = watch(...args))) as never);
  const f = richBb();
  await plugin(f.bb as never);
  assert.ok(watcher, "the store directory is watched");
  assert.doesNotThrow(() => watcher!.emit("error", new Error("EPERM: watch failed")));
  assert.ok(f.warns.some((w) => w.includes("store watch error") && w.includes("EPERM")));
});

test("an unpinned run thread on another provider is replaced when the capture provider changes", async () => {
  const f = richBb({ threads: { thr_old: { providerId: "anthropic" } as never }, kv: { "thread:hourly": "thr_old" } });
  await plugin(f.bb as never);
  await f.rpc.pulse_model_set!({ providerId: "openai", model: "gpt-x", reasoningLevel: "high" });
  const res = await f.rpc.pulse_run_now!({ run: "hourly" });
  assert.equal(res.threadId, "thr_new");
  assert.equal(res.sent, true);
  assert.equal(f.count("threads.send"), 0, "the other provider's model id never reaches the old thread");
  const spawned = f.calls["threads.spawn"]![0]![0] as Record<string, unknown>;
  assert.equal(spawned.providerId, "openai");
  assert.equal(spawned.model, "gpt-x");
  assert.ok(f.thread("thr_old").archivedAt, "the old thread is retired");
  // Same provider: the thread is reused with the model.
  f.thread("thr_new").providerId = "openai";
  await f.rpc.pulse_run_now!({ run: "hourly" });
  const sent = f.calls["threads.send"]![0]![0] as Record<string, unknown>;
  assert.equal(sent.threadId, "thr_new");
  assert.equal(sent.model, "gpt-x");
});

test("a pinned thread on another provider gets the run without the model or reasoning level", async () => {
  const f = richBb({ threads: { thr_pin: { providerId: "anthropic" } as never }, settings: { hourlyThread: "thr_pin", permissionMode: "full" } });
  await plugin(f.bb as never);
  await f.rpc.pulse_model_set!({ providerId: "openai", model: "gpt-x", reasoningLevel: "high" });
  const res = await f.rpc.pulse_run_now!({ run: "hourly" });
  assert.equal(res.threadId, "thr_pin");
  assert.equal(f.count("threads.spawn"), 0);
  const sent = f.calls["threads.send"]![0]![0] as Record<string, unknown>;
  assert.equal("model" in sent, false);
  assert.equal("reasoningLevel" in sent, false);
  assert.equal("providerId" in sent, false);
  assert.equal(sent.permissionMode, "full", "settings that are not about the model still apply");
  const sources = (sent.executionInputSources ?? {}) as Record<string, unknown>;
  assert.equal("model" in sources, false);
  assert.equal("reasoningLevel" in sources, false);
  assert.ok(f.warns.some((w) => w.includes("thr_pin runs on anthropic, not openai")));
});

test("two manual starts of one run at once are served one after the other", async () => {
  let spawning = 0;
  let overlap = false;
  const f = richBb({ overrides: { "threads.spawn": async () => {
    if (spawning++) overlap = true;
    await new Promise((r) => setTimeout(r, 15));
    spawning--;
    return { id: "thr_new" };
  } } });
  await plugin(f.bb as never);
  const [first, second] = await Promise.all([f.rpc.pulse_run_now!({ run: "hourly" }), f.rpc.pulse_run_now!({ run: "hourly" })]);
  assert.deepEqual(first, { threadId: "thr_new", sent: true });
  assert.deepEqual(second, { threadId: "thr_new", sent: true });
  assert.equal(overlap, false);
  assert.equal(f.count("threads.spawn"), 1, "the second start reuses the thread the first one created");
  assert.deepEqual(f.sends(), ["thr_new"]);
  assert.equal((f.kv.get("dispatches:hourly") as unknown[] | undefined)?.length, 2, "both dispatches are recorded, neither lost");
  // A failed start does not wedge the queue for the next one.
  const g = richBb({ overrides: { "threads.spawn": () => { throw new Error("spawn refused"); } } });
  await plugin(g.bb as never);
  const results = await Promise.allSettled([g.rpc.pulse_run_now!({ run: "daily" }), g.rpc.pulse_run_now!({ run: "daily" })]);
  assert.deepEqual(results.map((r) => r.status), ["rejected", "rejected"]);
  assert.equal(g.count("threads.spawn"), 2);
});

test("a manual run that is skipped or waits says so instead of reporting a send", async () => {
  const waiting = richBb({ kv: { "thread:hourly": "thr_wait" } });
  await plugin(waiting.bb as never);
  waiting.queues.set("thr_wait", [makeQueueEntry({ id: "q1", waitingOn: { kind: "host-offline" } })]);
  const waited = await waiting.rpc.pulse_run_now!({ run: "hourly" });
  assert.equal(waited.threadId, "thr_wait");
  assert.equal(waited.sent, false);
  assert.match(waited.reason, /^waiting: .*host-offline/);
  assert.equal(waiting.count("threads.send"), 0);

  const skipped = richBb({ kv: { "thread:hourly": "thr_stop" }, overrides: { "queued.list": () => { throw new Error("queue unreadable"); } } });
  await plugin(skipped.bb as never);
  skipped.queues.set("thr_stop", [makeQueueEntry({ id: "q1" })]);
  const res = await skipped.rpc.pulse_run_now!({ run: "hourly" });
  assert.equal(res.threadId, "thr_stop");
  assert.equal(res.sent, false);
  assert.match(res.reason, /^skipped: could not read the queue/);
  assert.equal((await skipped.automation("hourly")).failure.error, res.reason);
});
