// Pulse's settings row: the two-stage copy out of bb's native settings page into the
// `pulseSettings` kv row (thirteen settings in 0.1.32, then the project and the first name),
// the cron strings that became on/off switches, the loads that declare no native field at
// all, and the get/set RPCs.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_SOURCES } from "../lib/prompts.ts";
import {
  DEFAULT_CRON, LEGACY_NATIVE_KEYS, PULSE_SETTINGS_DEFAULTS, PULSE_SETTING_KEYS, legacyPatch, normalizePulseSettings,
  pulseSettingsPatchSchema, pulseSettingsStateSchema,
} from "../lib/pulse-settings.ts";
import { fakeBb, plugin } from "./fake-bb.ts";

const KEY = "pulseSettings";
const FLAG = "pulseSettings:legacy-settings-migrated";
const GENERAL_FLAG = "pulseSettings:general-settings-migrated";
const MODEL_FLAG = "captureModel:legacy-settings-migrated";
const ALL_FLAGS = { [FLAG]: true, [GENERAL_FLAG]: true, [MODEL_FLAG]: true };
const CRON_KEYS = ["hourlyCron", "dailyCron", "weeklyCron"];

async function load(options: Parameters<typeof fakeBb>[0] = {}) {
  const f = fakeBb(options);
  await plugin(f.bb);
  return f;
}
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), "pulse-row-"));
/** A load after every migration: the row and all three flags are in kv, and all runs are off. */
const migrated = (row: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
  load({
    kv: {
      [KEY]: { ...PULSE_SETTINGS_DEFAULTS, project: "proj_1", storeDir: scratch(), hourlyEnabled: false, dailyEnabled: false, weeklyEnabled: false, ...row },
      ...ALL_FLAGS, ...extra,
    },
  });
/** The row a 0.1.32 install has: thirteen settings, cron strings, no project and no first name. */
const row0132 = (row: Record<string, unknown> = {}) => ({
  sources: DEFAULT_SOURCES, instructions: "", skillRules: "", permissionMode: "default",
  hourlyCron: DEFAULT_CRON.hourly, dailyCron: DEFAULT_CRON.daily, weeklyCron: DEFAULT_CRON.weekly,
  section: "Pulse", timeZone: "", storeDir: scratch(), hourlyThread: "", dailyThread: "", weeklyThread: "", ...row,
});
const rowOf = (f: { kv: Map<string, unknown> }) => f.kv.get(KEY) as Record<string, unknown>;

test("the row holds fifteen settings: the project, the first name, three run switches and ten more", () => {
  assert.deepEqual([...PULSE_SETTING_KEYS].sort(), [
    "dailyEnabled", "dailyThread", "hourlyEnabled", "hourlyThread", "instructions", "permissionMode", "project", "section",
    "skillRules", "sources", "storeDir", "timeZone", "userName", "weeklyEnabled", "weeklyThread",
  ]);
  assert.equal(PULSE_SETTINGS_DEFAULTS.sources, DEFAULT_SOURCES);
  assert.equal(PULSE_SETTINGS_DEFAULTS.section, "Pulse");
  assert.equal(PULSE_SETTINGS_DEFAULTS.project, "");
  for (const key of ["hourlyEnabled", "dailyEnabled", "weeklyEnabled"] as const) assert.equal(PULSE_SETTINGS_DEFAULTS[key], true, key);
  // Everything the native page ever held for these settings: the twelve text keys and three crons.
  assert.deepEqual([...LEGACY_NATIVE_KEYS].sort(), [
    "dailyCron", "dailyThread", "hourlyCron", "hourlyThread", "instructions", "permissionMode", "project", "section",
    "skillRules", "sources", "storeDir", "timeZone", "userName", "weeklyCron", "weeklyThread",
  ]);
});

test("normalizing trims one-line fields, repairs bad values and never keeps a cron key", () => {
  const row = normalizePulseSettings({
    hourlyCron: "", dailyCron: "  0 9 * * *  ", permissionMode: "root", sources: "   ", instructions: "  keep\n  this  ",
    section: 7, extra: "dropped", project: " proj_7 ", userName: " Sam ",
  });
  assert.equal(row.hourlyEnabled, false, "an empty cron meant off; the run must stay off");
  assert.equal(row.dailyEnabled, true, "any cron meant on");
  assert.equal(row.weeklyEnabled, true, "a missing key takes its default");
  assert.equal(row.permissionMode, "default");
  assert.equal(row.sources, DEFAULT_SOURCES);
  assert.equal(row.instructions, "  keep\n  this  ", "multiline text is kept as typed");
  assert.equal(row.section, "Pulse");
  assert.equal(row.project, "proj_7");
  assert.equal(row.userName, "Sam");
  assert.equal("extra" in row, false);
  for (const key of CRON_KEYS) assert.equal(key in row, false, key);
  assert.deepEqual(normalizePulseSettings(undefined), PULSE_SETTINGS_DEFAULTS);
});

test("a run's switch reads its boolean first, then the old cron string, then defaults to on", () => {
  assert.equal(normalizePulseSettings({ hourlyEnabled: false, hourlyCron: "0 9 * * *" }).hourlyEnabled, false, "the boolean wins");
  assert.equal(normalizePulseSettings({ hourlyEnabled: true, hourlyCron: "" }).hourlyEnabled, true);
  assert.equal(normalizePulseSettings({ dailyCron: "   " }).dailyEnabled, false, "a blank cron is off");
  assert.equal(normalizePulseSettings({ weeklyCron: "0 15 * * 5" }).weeklyEnabled, true);
  assert.equal(normalizePulseSettings({ weeklyEnabled: "yes", weeklyCron: 5 }).weeklyEnabled, true, "wrong types read as the default");
  // A native value is newer than the row on a migration load, so its cron wins over the row's boolean.
  assert.deepEqual(legacyPatch({ hourlyCron: "", dailyCron: "1 2 * * *", section: "Inbox", model: "not ours" }), {
    hourlyEnabled: false, dailyEnabled: true, section: "Inbox",
  });
});

test("<=0.1.31: one load copies all fifteen native values into kv and records both migrations", async () => {
  const text = {
    sources: "Use the slack CLI.", instructions: "Ignore #random.\nBe brief.", skillRules: "triage | sort it | *",
    permissionMode: "auto", section: "Inbox", timeZone: "America/Toronto", hourlyThread: "thr_h", dailyThread: "thr_d", weeklyThread: "thr_w",
    project: "proj_legacy", userName: "Sam",
  };
  const f = await load({ settings: { ...text, hourlyCron: "0 9-17 * * 1-5", dailyCron: "", weeklyCron: "0 10 * * 1" } });
  // On this one load the moved keys are still declared, so the SDK returns what was saved.
  assert.equal(f.descriptors.length, 1);
  assert.deepEqual(Object.keys(f.descriptors[0]!).sort(), ["model", "reasoningLevel", ...LEGACY_NATIVE_KEYS].sort());
  assert.deepEqual(rowOf(f), { ...text, storeDir: f.home, hourlyEnabled: true, dailyEnabled: false, weeklyEnabled: true });
  assert.deepEqual(Object.keys(rowOf(f)).sort(), [...PULSE_SETTING_KEYS].sort(), "the row is written in the new shape only");
  assert.equal(f.kv.get(FLAG), true);
  assert.equal(f.kv.get(GENERAL_FLAG), true);

  const state = await f.rpc.pulse_settings_get!(null);
  for (const [key, value] of Object.entries(text)) assert.equal(state[key], value, key);
  assert.equal(state.projectId, "proj_legacy");
  assert.equal(state.storeDir, f.home);
  // The live config is the migrated one: a run that was on is scheduled, prompt text carried over.
  assert.ok(f.schedules["run-hourly"]);
  assert.ok(f.schedules["run-weekly"]);
  assert.equal(f.schedules["run-daily"], undefined, "a run that was off stays off");
  await f.rpc.pulse_run_now!({ run: "weekly" });
  const spawn = f.calls["threads.send"]![0]![0] as { threadId: string; permissionMode: string; input: { text: string }[] };
  assert.equal(spawn.threadId, "thr_w", "the pinned thread survived the move");
  assert.equal(spawn.permissionMode, "auto");
  assert.match(spawn.input[0]!.text, /Use the slack CLI\./);
  assert.match(spawn.input[0]!.text, /Ignore #random\./);
  assert.match(spawn.input[0]!.text, /Sam/);
});

test("a custom cron from an old install becomes \"on\" and the run uses its built-in schedule", async () => {
  // No test schedule here: this is exactly what a real install gets.
  const f = fakeBb();
  f.bb.settings.define = ((define) => (desc: Record<string, { default?: unknown }>) => {
    const handle = define(desc);
    return { ...handle, get: async () => ({ ...(await handle.get()), hourlyCron: "*/5 * * * *", dailyCron: "", weeklyCron: "0 6 * * 1" }) };
  })(f.bb.settings.define.bind(f.bb.settings));
  await plugin(f.bb);
  assert.equal(f.schedules["run-hourly"]!.cron, DEFAULT_CRON.hourly);
  assert.equal(f.schedules["run-weekly"]!.cron, DEFAULT_CRON.weekly);
  assert.equal(f.schedules["run-daily"], undefined);
  const row = rowOf(f);
  assert.deepEqual([row.hourlyEnabled, row.dailyEnabled, row.weeklyEnabled], [true, false, true]);
});

test("an install that never changed a setting migrates to the defaults", async () => {
  const f = await load();
  assert.deepEqual(rowOf(f), { ...PULSE_SETTINGS_DEFAULTS, project: "proj_1", storeDir: f.home });
  for (const run of ["hourly", "daily", "weekly"] as const) assert.equal(f.schedules[`run-${run}`]!.cron, DEFAULT_CRON[run]);
});

test("0.1.32: the project and first name join the existing row; none of the thirteen settings is lost", async () => {
  const stored = row0132({
    sources: "Use the slack CLI.", instructions: "Be brief.", skillRules: "triage | sort it | *", permissionMode: "full",
    hourlyCron: "0 7 * * *", dailyCron: "", weeklyCron: DEFAULT_CRON.weekly,
    section: "Inbox", timeZone: "Europe/Paris", hourlyThread: "thr_h", dailyThread: "thr_d", weeklyThread: "thr_w",
  });
  const f = await load({
    // The native page still stores the old thirteen; only the project and first name may be read.
    settings: { project: "proj_live", userName: " Steve ", section: "Stale native", instructions: "Stale native" },
    kv: { [KEY]: stored, [FLAG]: true, [MODEL_FLAG]: true },
  });
  assert.equal(f.descriptors.length, 1);
  assert.deepEqual(Object.keys(f.descriptors[0]!).sort(), ["project", "userName"], "only the two keys still to copy are declared");

  const { hourlyCron: _h, dailyCron: _d, weeklyCron: _w, ...kept } = stored;
  assert.deepEqual(rowOf(f), { ...kept, project: "proj_live", userName: "Steve", hourlyEnabled: true, dailyEnabled: false, weeklyEnabled: true });
  for (const key of CRON_KEYS) assert.equal(key in rowOf(f), false, `${key} is gone from the stored row`);
  assert.equal(f.kv.get(GENERAL_FLAG), true);

  const state = await f.rpc.pulse_settings_get!(null);
  pulseSettingsStateSchema.parse(state);
  assert.equal(state.projectId, "proj_live");
  assert.equal(state.userName, "Steve");
  assert.equal(state.loadedHome, stored.storeDir);
  // A custom cron is on, on the built-in schedule; the run that was off stays off.
  assert.equal(f.schedules["run-hourly"]!.cron, DEFAULT_CRON.hourly);
  assert.equal(f.schedules["run-daily"], undefined);
  assert.equal(f.schedules["run-weekly"]!.cron, DEFAULT_CRON.weekly);
  await f.rpc.pulse_run_now!({ run: "daily" });
  const send = f.calls["threads.send"]![0]![0] as { threadId: string; permissionMode: string; input: { text: string }[] };
  assert.equal(send.threadId, "thr_d");
  assert.equal(send.permissionMode, "full");
  assert.match(send.input[0]!.text, /Steve/);
  assert.match(send.input[0]!.text, /Be brief\./);
});

test("0.1.32: a project or first name already in the row is not overwritten by the native value", async () => {
  const f = await load({
    settings: { project: "proj_native", userName: "Native" },
    kv: { [KEY]: { ...row0132(), project: "proj_row", userName: "" }, [FLAG]: true, [MODEL_FLAG]: true },
  });
  assert.equal(rowOf(f).project, "proj_row");
  assert.equal(rowOf(f).userName, "Native", "an empty value in the row takes the native one");
});

test("0.1.32: a native edit of the project or first name before the reload still reaches the row", async () => {
  const f = await load({ settings: { project: "proj_a", userName: "" }, kv: { [KEY]: row0132({ section: "Inbox" }), [FLAG]: true, [MODEL_FLAG]: true } });
  f.changeSettings({ project: "proj_b", userName: "Sam" });
  const state = await f.rpc.pulse_settings_get!(null);
  assert.equal(state.projectId, "proj_b");
  assert.equal(state.userName, "Sam");
  assert.equal(state.section, "Inbox");
  assert.equal(rowOf(f).project, "proj_b");

  await f.rpc.pulse_settings_set!({ userName: "From the section" });
  f.changeSettings({ project: "proj_c" });
  assert.equal((await f.rpc.pulse_settings_get!(null)).userName, "From the section", "an unrelated native edit does not undo a newer one");
  assert.equal(rowOf(f).project, "proj_c");
});

test("after every migration a load declares no native field, so bb draws no Configuration card", async () => {
  {
    const first = await load({ settings: { hourlyCron: "0 7 * * *", dailyCron: "", weeklyCron: "", section: "Inbox", userName: "Sam", project: "proj_legacy" } });
    // The native page may still store the old rows; the second load must not see or need them.
    const second = fakeBb({ settings: { section: "Ignored", userName: "Ignored", project: "proj_ignored" }, kv: Object.fromEntries(first.kv) });
    await plugin(second.bb);
    assert.equal(second.descriptors.length, 0, "bb.settings.define is not called at all");

    const state = await second.rpc.pulse_settings_get!(null);
    assert.equal(state.projectId, "proj_legacy");
    assert.equal(state.userName, "Sam");
    assert.equal(state.hourlyEnabled, true);
    assert.equal(state.dailyEnabled, false);
    assert.equal(state.section, "Inbox");
    assert.equal(state.storeDir, first.home);
    assert.equal(state.loadedHome, first.home);
    assert.equal(second.schedules["run-hourly"]!.cron, DEFAULT_CRON.hourly);
    assert.equal(second.schedules["run-daily"], undefined);
    assert.deepEqual(second.kv.get(KEY), first.kv.get(KEY), "the second load writes nothing over the row");
    // A native change can no longer reach Pulse: nothing is declared, so nothing is listening.
    second.changeSettings({ project: "proj_other" });
    assert.equal((await second.rpc.pulse_settings_get!(null)).projectId, "proj_legacy");
  }
  // The same holds two loads after a 0.1.32 install.
  const from0132 = await load({ settings: { project: "proj_live", userName: "Steve" }, kv: { [KEY]: row0132(), [FLAG]: true, [MODEL_FLAG]: true } });
  const next = await load({ kv: Object.fromEntries(from0132.kv) });
  assert.equal(next.descriptors.length, 0);
  assert.equal((await next.rpc.pulse_settings_get!(null)).projectId, "proj_live");
  assert.deepEqual(next.kv.get(KEY), from0132.kv.get(KEY));
});

test("an existing kv row wins over native values, and the migration is still recorded", async () => {
  // A load that died after writing the row and before recording the migration.
  const row = { ...PULSE_SETTINGS_DEFAULTS, project: "proj_kept", storeDir: scratch(), section: "Kept" };
  const f = await load({ settings: { section: "Native", project: "proj_native" }, kv: { [KEY]: row } });
  assert.deepEqual(Object.keys(f.descriptors[0]!).sort(), ["model", "project", "reasoningLevel", "userName"]);
  assert.deepEqual(f.kv.get(KEY), row);
  assert.equal(f.kv.get(FLAG), true);
  assert.equal(f.kv.get(GENERAL_FLAG), true);
});

test("a row cleared after the migration is not refilled from native settings", async () => {
  const f = await load({ settings: { section: "Native", project: "proj_native" }, kv: ALL_FLAGS });
  assert.equal(f.descriptors.length, 0);
  const state = await f.rpc.pulse_settings_get!(null);
  assert.equal(state.section, "Pulse");
  assert.equal(state.projectId, "", "the user chooses the project again in the General section");
});

test("the capture model migration and the settings migration run on one load without mixing", async () => {
  const f = await load({ settings: { model: "saved-model", reasoningLevel: "high", section: "Inbox" } });
  assert.deepEqual(f.kv.get("captureModel"), { providerId: "", model: "saved-model", reasoningLevel: "high" });
  assert.equal((f.kv.get(KEY) as { section: string }).section, "Inbox");
  assert.equal("model" in (f.kv.get(KEY) as object), false);
});

test("on the migration load a native edit of a moved key reaches the row; an unrelated edit does not undo a newer one", async () => {
  const f = await load({ settings: { hourlyCron: "", dailyCron: "", weeklyCron: "" } });
  f.changeSettings({ section: "From native" });
  assert.equal((await f.rpc.pulse_settings_get!(null)).section, "From native");
  assert.equal((f.kv.get(KEY) as { section: string }).section, "From native");

  await f.rpc.pulse_settings_set!({ section: "From the section" });
  // The native page still holds "From native" for the moved key; only the project changed.
  f.changeSettings({ project: "proj_2" });
  const state = await f.rpc.pulse_settings_get!(null);
  assert.equal(state.section, "From the section");
  assert.equal(state.projectId, "proj_2");
  // A native cron edit on that load turns the run on or off; it never becomes a schedule.
  assert.equal(state.dailyEnabled, false);
  f.changeSettings({ dailyCron: "5 5 * * *" });
  assert.equal((await f.rpc.pulse_settings_get!(null)).dailyEnabled, true);
  assert.equal("dailyCron" in rowOf(f), false);
});

test("the project and the first name are saved from the General section and apply at once", async () => {
  const f = await migrated({ instructions: "Be brief." });
  const state = await f.rpc.pulse_settings_set!({ project: " proj_9 ", userName: " Sam " });
  assert.equal(state.project, "proj_9");
  assert.equal(state.projectId, "proj_9");
  assert.equal(state.userName, "Sam");
  assert.equal(rowOf(f).project, "proj_9");
  await f.rpc.pulse_run_now!({ run: "hourly" });
  const spawn = f.calls["threads.spawn"]![0]![0] as { projectId: string; prompt: string };
  assert.equal(spawn.projectId, "proj_9");
  assert.match(spawn.prompt, /Sam/);
  assert.match(spawn.prompt, /Be brief\./);
});

test("pulse_settings_get returns the row with defaults, server facts and a valid shape", async () => {
  const f = await migrated();
  const state = await f.rpc.pulse_settings_get!(null);
  assert.notEqual(state.loadedHome, path.join(os.homedir(), ".config/pulse"), "tests never load the real store");
  pulseSettingsStateSchema.parse(state);
  assert.equal(state.projectId, "proj_1");
  assert.deepEqual(state.projects, [{ id: "proj_1", name: "Pulse work", kind: "standard" }, { id: "proj_personal", name: "Personal", kind: "personal" }]);
  assert.deepEqual(f.calls["projects.list"]![0], [{ includePersonal: true }]);
  assert.deepEqual(state.defaults, { sources: DEFAULT_SOURCES, section: "Pulse" });
  for (const key of [...CRON_KEYS, "cronErrors"]) assert.equal(JSON.stringify(state).includes(key), false, `${key} is not part of the settings`);
  assert.equal(state.systemTimeZone, Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
  assert.deepEqual(state.reloadNeeded, { schedules: false, storeDir: false });
  assert.deepEqual(state.validation, { sharedPins: {}, skillRuleWarnings: [] });
});

test("the project list accepts both return shapes, drops bad rows, and a failure leaves the saved project alone", async () => {
  const wrapped = await load({ kv: { [KEY]: { ...PULSE_SETTINGS_DEFAULTS, project: "proj_gone", storeDir: scratch() }, ...ALL_FLAGS }, overrides: {
    "projects.list": () => ({ projects: [{ id: "proj_a", name: " Alpha ", kind: "standard", gitRemoteUrl: "x" }, { id: "", name: "No id" }, null, { id: "proj_b", kind: "team" }] }),
  } });
  let state = await wrapped.rpc.pulse_settings_get!(null);
  pulseSettingsStateSchema.parse(state);
  assert.deepEqual(state.projects, [{ id: "proj_a", name: "Alpha", kind: "standard" }, { id: "proj_b", name: "proj_b" }]);
  assert.equal(state.project, "proj_gone", "a saved project bb does not list is kept");

  const failing = await load({ kv: { [KEY]: { ...PULSE_SETTINGS_DEFAULTS, project: "proj_saved", storeDir: scratch() }, ...ALL_FLAGS }, overrides: {
    "projects.list": () => { throw new Error("projects offline"); },
  } });
  state = await failing.rpc.pulse_settings_get!(null);
  assert.deepEqual(state.projects, []);
  assert.equal(state.project, "proj_saved");
  assert.ok(failing.warns.some((m) => /could not list projects: projects offline/.test(m)));
  state = await failing.rpc.pulse_settings_set!({ userName: "Sam" });
  assert.equal(state.project, "proj_saved", "a write with no project list does not touch the project");
  assert.equal(rowOf(failing).project, "proj_saved");

  // A host without the projects API at all.
  const bare = fakeBb({ kv: { [KEY]: { ...PULSE_SETTINGS_DEFAULTS, project: "proj_saved", storeDir: scratch() }, ...ALL_FLAGS } });
  delete (bare.bb.sdk as { projects?: unknown }).projects;
  await plugin(bare.bb);
  state = await bare.rpc.pulse_settings_get!(null);
  assert.deepEqual(state.projects, []);
  assert.equal(state.project, "proj_saved");
});

test("pulse_settings_set merges a patch, stores it, applies it live and publishes", async () => {
  const f = await migrated({ instructions: "Old rule." });
  const before = f.count("realtime.publish");
  const state = await f.rpc.pulse_settings_set!({ instructions: "New rule.", permissionMode: "full", section: "  Inbox  " });
  pulseSettingsStateSchema.parse(state);
  assert.equal(state.instructions, "New rule.");
  assert.equal(state.section, "Inbox");
  assert.equal(state.sources, DEFAULT_SOURCES, "an omitted setting keeps its value");
  assert.deepEqual(f.kv.get(KEY), Object.fromEntries(PULSE_SETTING_KEYS.map((key) => [key, state[key]])));

  await f.rpc.pulse_run_now!({ run: "hourly" });
  const spawn = f.calls["threads.spawn"]![0]![0] as { prompt: string; permissionMode: string };
  assert.match(spawn.prompt, /New rule\./);
  assert.doesNotMatch(spawn.prompt, /Old rule\./);
  assert.equal(spawn.permissionMode, "full");

  await new Promise((r) => setTimeout(r, 300));
  assert.ok(f.count("realtime.publish") > before, "the other settings sections and the panel refresh");
});

test("the patch schema refuses unknown keys and bad values; blank sources fall back to the default", async () => {
  assert.equal(pulseSettingsPatchSchema.safeParse({ model: "x" }).success, false);
  assert.equal(pulseSettingsPatchSchema.safeParse({ permissionMode: "root" }).success, false);
  assert.equal(pulseSettingsPatchSchema.safeParse({ hourlyEnabled: "yes" }).success, false);
  assert.equal(pulseSettingsPatchSchema.safeParse({ hourlyEnabled: false, project: "proj_1", userName: "Sam" }).success, true);
  for (const key of CRON_KEYS) assert.equal(pulseSettingsPatchSchema.safeParse({ [key]: "0 9 * * *" }).success, false, `${key} cannot be set`);
  assert.equal(pulseSettingsPatchSchema.safeParse({}).success, true);
  const f = await migrated({ sources: "Custom." });
  assert.equal((await f.rpc.pulse_settings_set!({ sources: "  " })).sources, DEFAULT_SOURCES);
});

test("turning a run off or on reports reloadNeeded until it matches what was loaded", async () => {
  const f = await migrated({ hourlyEnabled: true });
  assert.equal(f.schedules["run-hourly"]!.cron, DEFAULT_CRON.hourly);
  assert.equal(f.schedules["run-daily"], undefined);
  assert.deepEqual((await f.rpc.pulse_settings_get!(null)).reloadNeeded, { schedules: false, storeDir: false });

  let state = await f.rpc.pulse_settings_set!({ hourlyEnabled: false });
  assert.equal(state.hourlyEnabled, false);
  assert.deepEqual(state.reloadNeeded, { schedules: true, storeDir: false }, "turning a loaded run off needs a reload");
  assert.ok(f.infos.some((m) => /run `bb plugin reload` to apply/.test(m)));
  assert.equal((await f.automation("hourly")).pendingReload, true, "the panel agrees with the settings section");
  await f.tick("hourly");
  assert.equal(f.count("threads.spawn"), 0, "the still-registered job skips a run that was turned off");

  state = await f.rpc.pulse_settings_set!({ hourlyEnabled: true });
  assert.deepEqual(state.reloadNeeded, { schedules: false, storeDir: false }, "back to the loaded state: nothing to reload");
  assert.equal((await f.automation("hourly")).pendingReload, false);

  state = await f.rpc.pulse_settings_set!({ dailyEnabled: true });
  assert.equal(state.reloadNeeded.schedules, true, "turning on a run that was off at load needs a reload too");
  assert.equal((await f.automation("daily")).schedule, DEFAULT_CRON.daily);
  assert.deepEqual(rowOf(f), Object.fromEntries(PULSE_SETTING_KEYS.map((key) => [key, state[key]])), "the row holds booleans, never a cron");
  state = await f.rpc.pulse_settings_set!({ dailyEnabled: false });
  assert.equal(state.reloadNeeded.schedules, false);
});

test("a store directory change reports reloadNeeded and keeps the loaded store", async () => {
  const f = await load();
  const state = await f.rpc.pulse_settings_set!({ storeDir: "/tmp/pulse-elsewhere" });
  assert.deepEqual(state.reloadNeeded, { schedules: false, storeDir: true });
  assert.equal(state.loadedHome, f.home);
  assert.equal((await f.rpc.pulse_snapshot!(null)).homePending, true);
  assert.equal((await f.rpc.pulse_settings_set!({ storeDir: f.home })).reloadNeeded.storeDir, false);
});

test("validation reports a bad time zone, shared pins and unusable skill rules", async () => {
  const f = await migrated();
  const state = await f.rpc.pulse_settings_set!({
    timeZone: "Mars/Olympus", hourlyThread: "thr_same", weeklyThread: "thr_same",
    skillRules: "good | fine | *\nno pattern here\nbad-regex | why | (",
  });
  assert.match(state.validation.timeZoneError, /Mars\/Olympus/);
  assert.deepEqual(state.validation.sharedPins, { weekly: "hourly" });
  assert.equal(state.validation.skillRuleWarnings.length, 2);
  assert.match(state.validation.skillRuleWarnings[0], /no pattern here/);
  assert.match(state.validation.skillRuleWarnings[1], /bad regex/);
  const valid = await f.rpc.pulse_settings_set!({ timeZone: "Europe/Paris", weeklyThread: "", skillRules: "" });
  assert.deepEqual(valid.validation, { sharedPins: {}, skillRuleWarnings: [] });
});

test("changing a pinned thread clears its dead mark; other changes leave it", async () => {
  const f = await migrated({ hourlyThread: "thr_pin", dailyThread: "thr_other" }, { "deadPinned:hourly": "thr_pin", "deadPinned:daily": "thr_other" });
  await f.rpc.pulse_settings_set!({ section: "Inbox" });
  assert.equal(f.kv.get("deadPinned:hourly"), "thr_pin", "an unrelated change is not a retry");

  await f.rpc.pulse_settings_set!({ hourlyThread: "thr_next" });
  assert.equal(f.kv.has("deadPinned:hourly"), false);
  assert.equal(f.kv.get("deadPinned:daily"), "thr_other", "only the changed pin is cleared");

  // Back to the same id counts as a change: the user may have repaired that thread.
  f.kv.set("deadPinned:hourly", "thr_pin");
  await f.rpc.pulse_settings_set!({ hourlyThread: "thr_pin" });
  assert.equal(f.kv.has("deadPinned:hourly"), false);
  await f.rpc.pulse_run_now!({ run: "hourly" });
  assert.deepEqual(f.sends(), ["thr_pin"]);
});

test("a failed kv write leaves the live settings as they were", async () => {
  const f = await migrated({ section: "Before" });
  const set = f.bb.storage.kv.set;
  f.bb.storage.kv.set = async () => { throw new Error("kv unavailable"); };
  await assert.rejects(f.rpc.pulse_settings_set!({ section: "After" }), /kv unavailable/);
  f.bb.storage.kv.set = set;
  assert.equal((await f.rpc.pulse_settings_get!(null)).section, "Before");
  assert.equal((await f.rpc.pulse_settings_set!({ timeZone: "UTC" })).section, "Before", "a later write still works");
});

test("concurrent writes apply in order and lose nothing", async () => {
  const f = await migrated();
  const [, , last] = await Promise.all([
    f.rpc.pulse_settings_set!({ section: "A" }),
    f.rpc.pulse_settings_set!({ timeZone: "UTC" }),
    f.rpc.pulse_settings_set!({ section: "B" }),
  ]);
  assert.equal(last.section, "B");
  assert.equal(last.timeZone, "UTC");
  assert.deepEqual(f.kv.get(KEY), Object.fromEntries(PULSE_SETTING_KEYS.map((key) => [key, last[key]])));
});

test("the model RPCs are untouched by the settings row", async () => {
  const f = await migrated();
  const picked = await f.rpc.pulse_model_set!({ providerId: "anthropic", model: "m", reasoningLevel: "high" });
  await f.rpc.pulse_settings_set!({ section: "Inbox" });
  assert.deepEqual(await f.rpc.pulse_model_get!(null), picked);
  assert.equal("model" in (f.kv.get(KEY) as object), false);
});

test("0.1.33: save and reload every setting with no new migration or loss of hidden options", async () => {
  const row = {
    ...PULSE_SETTINGS_DEFAULTS, project: "proj_kept", userName: "Sam", section: "Inbox", storeDir: scratch(),
    sources: "Read only Slack.", instructions: "  First\n  Second  ", skillRules: "triage | sort | *",
    permissionMode: "auto", timeZone: "Europe/Paris", dailyEnabled: false,
    hourlyThread: "thr_h", dailyThread: "thr_d", weeklyThread: "thr_w",
  };
  const model = { providerId: "provider", model: "custom", reasoningLevel: "high" };
  const tasks = { enabled: true, taskAiRecommendations: true, closeOnTasksDone: true };
  const first = await load({ kv: { ...ALL_FLAGS, [KEY]: row, captureModel: model, taskIntegration: tasks } });
  assert.deepEqual(rowOf(first), row);
  const patch = { weeklyEnabled: false, storeDir: scratch(), userName: "Alex" };
  const changed = await first.rpc.pulse_settings_set!(patch);
  assert.deepEqual(changed.reloadNeeded, { schedules: true, storeDir: true });
  await first.rpc.pulse_task_settings_update!({ enabled: false });
  const next = await load({ kv: Object.fromEntries(first.kv), settings: { project: "stale", userName: "stale" } });
  assert.equal(next.descriptors.length, 0);
  assert.deepEqual(rowOf(next), { ...row, ...patch });
  const state = await next.rpc.pulse_settings_get!(null);
  assert.deepEqual(state.reloadNeeded, { schedules: false, storeDir: false });
  assert.equal(state.loadedHome, patch.storeDir);
  assert.deepEqual(Object.keys(next.schedules), ["run-hourly"]);
  assert.deepEqual(await next.rpc.pulse_model_get!(null), model);
  assert.deepEqual(next.kv.get("taskIntegration"), { ...tasks, enabled: false });
});
