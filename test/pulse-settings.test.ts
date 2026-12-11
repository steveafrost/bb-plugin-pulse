// The settings that moved out of bb's native settings page: the one-time copy into the
// `pulseSettings` kv row, the two native fields left afterwards, and the get/set RPCs.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import plugin from "../server.ts";
import { DEFAULT_SOURCES } from "../lib/prompts.ts";
import {
  DEFAULT_CRON, PULSE_SETTINGS_DEFAULTS, PULSE_SETTING_KEYS, normalizePulseSettings, pulseSettingsPatchSchema, pulseSettingsStateSchema,
} from "../lib/pulse-settings.ts";
import { fakeBb } from "./fake-bb.ts";

const KEY = "pulseSettings";
const FLAG = "pulseSettings:legacy-settings-migrated";

async function load(options: Parameters<typeof fakeBb>[0] = {}) {
  const f = fakeBb(options);
  await plugin(f.bb as never);
  return f;
}
/** A load after the migration: the row and the flag are already in kv. */
const migrated = (row: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
  load({ kv: { [KEY]: { ...PULSE_SETTINGS_DEFAULTS, storeDir: scratch(), hourlyCron: "", dailyCron: "", weeklyCron: "", ...row }, [FLAG]: true, ...extra } });
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), "pulse-row-"));

test("there are exactly thirteen moved settings, and every one has a default", () => {
  assert.deepEqual([...PULSE_SETTING_KEYS].sort(), [
    "dailyCron", "dailyThread", "hourlyCron", "hourlyThread", "instructions", "permissionMode", "section",
    "skillRules", "sources", "storeDir", "timeZone", "weeklyCron", "weeklyThread",
  ]);
  assert.equal(PULSE_SETTINGS_DEFAULTS.sources, DEFAULT_SOURCES);
  assert.equal(PULSE_SETTINGS_DEFAULTS.section, "Pulse");
  assert.equal(PULSE_SETTINGS_DEFAULTS.hourlyCron, DEFAULT_CRON.hourly);
});

test("normalizing keeps an empty cron off, trims one-line fields and repairs bad values", () => {
  const row = normalizePulseSettings({
    hourlyCron: "", dailyCron: "  0 9 * * *  ", permissionMode: "root", sources: "   ", instructions: "  keep\n  this  ",
    section: 7, extra: "dropped",
  });
  assert.equal(row.hourlyCron, "", "an empty cron means off; it must not become the default again");
  assert.equal(row.dailyCron, "0 9 * * *");
  assert.equal(row.weeklyCron, DEFAULT_CRON.weekly, "a missing key takes its default");
  assert.equal(row.permissionMode, "default");
  assert.equal(row.sources, DEFAULT_SOURCES);
  assert.equal(row.instructions, "  keep\n  this  ", "multiline text is kept as typed");
  assert.equal(row.section, "Pulse");
  assert.equal("extra" in row, false);
  assert.deepEqual(normalizePulseSettings(undefined), PULSE_SETTINGS_DEFAULTS);
});

test("the first load copies all thirteen native values into kv and records the migration", async () => {
  const legacy = {
    sources: "Use the slack CLI.", instructions: "Ignore #random.\nBe brief.", skillRules: "triage | sort it | *",
    permissionMode: "auto", hourlyCron: "0 9-17 * * 1-5", dailyCron: "", weeklyCron: "0 10 * * 1",
    section: "Inbox", timeZone: "America/Toronto", hourlyThread: "thr_h", dailyThread: "thr_d", weeklyThread: "thr_w",
  };
  const f = await load({ settings: legacy });
  // On this one load the moved keys are still declared, so the SDK returns what was saved.
  assert.deepEqual(Object.keys(f.descriptors[0]!).sort(), ["model", "project", "reasoningLevel", "userName", ...PULSE_SETTING_KEYS].sort());
  assert.deepEqual(f.kv.get(KEY), { ...legacy, storeDir: f.home });
  assert.equal(f.kv.get(FLAG), true);

  const state = await f.rpc.pulse_settings_get!(null);
  for (const [key, value] of Object.entries(legacy)) assert.equal(state[key], value, key);
  assert.equal(state.storeDir, f.home);
  // The live config is the migrated one: schedules registered, prompt text carried over.
  assert.equal(f.schedules["run-hourly"]!.cron, "0 9-17 * * 1-5");
  assert.equal(f.schedules["run-daily"], undefined, "a run that was off stays off");
  await f.rpc.pulse_run_now!({ run: "weekly" });
  const spawn = f.calls["threads.send"]![0]![0] as { threadId: string; permissionMode: string; input: { text: string }[] };
  assert.equal(spawn.threadId, "thr_w", "the pinned thread survived the move");
  assert.equal(spawn.permissionMode, "auto");
  assert.match(spawn.input[0]!.text, /Use the slack CLI\./);
  assert.match(spawn.input[0]!.text, /Ignore #random\./);
});

test("an install that never changed a setting migrates to the defaults", async () => {
  const f = await load();
  assert.deepEqual(f.kv.get(KEY), { ...PULSE_SETTINGS_DEFAULTS, storeDir: f.home });
});

test("later loads declare only the project and the first name, and read the kv row", async () => {
  const first = await load({ settings: { hourlyCron: "0 7 * * *", dailyCron: "", weeklyCron: "", section: "Inbox", userName: "Sam" } });
  // The native page may still store the old rows; the second load must not see or need them.
  const second = await load({ settings: { hourlyCron: "5 5 * * *", section: "Ignored", userName: "Sam" }, kv: Object.fromEntries(first.kv) });
  const descriptor = second.descriptors[0]!;
  assert.deepEqual(Object.keys(descriptor), ["project", "userName"]);
  assert.equal(descriptor.project!.label, "Project");
  assert.equal(descriptor.userName!.label, "First name");
  for (const d of Object.values(descriptor)) assert.doesNotMatch(d.label ?? "", /[()]/, "no rules in parentheses in a label");

  const state = await second.rpc.pulse_settings_get!(null);
  assert.equal(state.hourlyCron, "0 7 * * *");
  assert.equal(state.section, "Inbox");
  assert.equal(state.storeDir, first.home);
  assert.equal(state.loadedHome, first.home);
  assert.equal(second.schedules["run-hourly"]!.cron, "0 7 * * *");
  assert.deepEqual(second.kv.get(KEY), first.kv.get(KEY), "the second load writes nothing over the row");
});

test("an existing kv row wins over native values, and the migration is still recorded", async () => {
  const row = { ...PULSE_SETTINGS_DEFAULTS, storeDir: scratch(), section: "Kept" };
  const f = await load({ settings: { section: "Native" }, kv: { [KEY]: row } });
  assert.deepEqual(Object.keys(f.descriptors[0]!).sort(), ["model", "project", "reasoningLevel", "userName"]);
  assert.deepEqual(f.kv.get(KEY), row);
  assert.equal(f.kv.get(FLAG), true);
});

test("a row cleared after the migration is not refilled from native settings", async () => {
  const f = await load({ settings: { section: "Native" }, kv: { [FLAG]: true } });
  assert.deepEqual(Object.keys(f.descriptors[0]!).sort(), ["model", "project", "reasoningLevel", "userName"]);
  assert.equal(f.kv.has(KEY), false);
  assert.equal((await f.rpc.pulse_settings_get!(null)).section, "Pulse");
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
});

test("after the migration a native change still updates the project and the first name", async () => {
  const f = await migrated({ instructions: "Be brief." });
  f.changeSettings({ project: "proj_9", userName: "Sam", section: "not declared" });
  const state = await f.rpc.pulse_settings_get!(null);
  assert.equal(state.projectId, "proj_9");
  assert.equal(state.section, "Pulse", "an undeclared native key is never read");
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
  assert.deepEqual(state.defaults, {
    sources: DEFAULT_SOURCES, hourlyCron: DEFAULT_CRON.hourly, dailyCron: DEFAULT_CRON.daily, weeklyCron: DEFAULT_CRON.weekly, section: "Pulse",
  });
  assert.equal(state.systemTimeZone, Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
  assert.deepEqual(state.reloadNeeded, { schedules: false, storeDir: false });
  assert.deepEqual(state.validation, { cronErrors: {}, sharedPins: {}, skillRuleWarnings: [] });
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
  assert.equal(pulseSettingsPatchSchema.safeParse({ hourlyCron: 5 }).success, false);
  assert.equal(pulseSettingsPatchSchema.safeParse({}).success, true);
  const f = await migrated({ sources: "Custom." });
  assert.equal((await f.rpc.pulse_settings_set!({ sources: "  " })).sources, DEFAULT_SOURCES);
});

test("a schedule change reports reloadNeeded, warns about a bad cron, and clears when put back", async () => {
  const f = await migrated({ hourlyCron: "0 9 * * *" });
  assert.equal(f.schedules["run-hourly"]!.cron, "0 9 * * *");

  let state = await f.rpc.pulse_settings_set!({ hourlyCron: "0 10 * * *" });
  assert.deepEqual(state.reloadNeeded, { schedules: true, storeDir: false });
  assert.ok(f.infos.some((m) => /run `bb plugin reload` to apply/.test(m)));
  assert.equal((await f.automation("hourly")).pendingReload, true, "the panel agrees with the settings section");

  state = await f.rpc.pulse_settings_set!({ hourlyCron: "99 * * * *" });
  assert.match(state.validation.cronErrors.hourly, /\S/);
  assert.equal(state.hourlyCron, "99 * * * *", "an invalid schedule is reported, not silently dropped");
  assert.ok(f.warns.some((m) => /hourly schedule "99 \* \* \* \*" is not valid/.test(m)));

  state = await f.rpc.pulse_settings_set!({ hourlyCron: "" });
  assert.equal(state.reloadNeeded.schedules, true, "turning a loaded run off needs a reload too");
  await f.tick("hourly");
  assert.equal(f.count("threads.spawn"), 0, "the still-registered job skips a run that was turned off");

  state = await f.rpc.pulse_settings_set!({ hourlyCron: "0 9 * * *" });
  assert.deepEqual(state.reloadNeeded, { schedules: false, storeDir: false });
  assert.deepEqual(state.validation.cronErrors, {});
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
  assert.deepEqual(valid.validation, { cronErrors: {}, sharedPins: {}, skillRuleWarnings: [] });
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
