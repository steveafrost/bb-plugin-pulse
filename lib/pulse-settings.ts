/**
 * Pulse's own settings: the project, the user's first name, and everything else.
 *
 * These options used to be flat fields on bb's native settings page. They now live
 * in one plugin kv row so the settings sections can group them, hide what is off,
 * and validate inline. The server migrates the native values into the row in two
 * stages (thirteen settings in 0.1.32, then the project and first name; see
 * server.ts), and after that declares no native field at all.
 *
 * The three runs have fixed schedules (`DEFAULT_CRON`). A run is on or off; older
 * rows and native settings stored a cron string per run, where empty meant off.
 *
 * This module holds only the shape, the defaults, the normalizer and the RPC
 * contract. It imports no server code, so the app bundle can take its types. The
 * server owns storage, validation that needs server modules (cron, skill rules)
 * and the live config.
 */
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { DEFAULT_SOURCES, type RunName } from "./prompts";

/** The single kv row that holds every moved setting. */
export const PULSE_SETTINGS_KEY = "pulseSettings";
/** Set once the native values were copied (or found already copied). */
export const PULSE_SETTINGS_MIGRATED_KEY = `${PULSE_SETTINGS_KEY}:legacy-settings-migrated`;
/** Set once the native project and first name were copied into the row. */
export const PULSE_GENERAL_MIGRATED_KEY = `${PULSE_SETTINGS_KEY}:general-settings-migrated`;

/** Hourly on weekday working hours; Daily after the 16:00 Hourly slot, which it covers. */
export const DEFAULT_CRON: Record<RunName, string> = { hourly: "0 8-18/2 * * 1-5", daily: "30 16 * * 1-5", weekly: "0 15 * * 5" };
export const DEFAULT_SECTION = "Pulse";
export const PERMISSION_MODES = ["default", "accept-edits", "auto", "full"] as const;
export type PermissionModeSetting = (typeof PERMISSION_MODES)[number];

const line = z.string().max(1_000);
const text = z.string().max(50_000);

export const pulseSettingsSchema = z
  .object({
    /** The bb project for capture run and agent threads. Empty until one is chosen. */
    project: line,
    /** The user's first name, for prompts. Empty means "the user". */
    userName: line,
    /** How agents reach Slack, Gmail and Calendar. Pasted into every prompt. */
    sources: text,
    /** House rules, appended to every capture run prompt. */
    instructions: text,
    /** One `skill-name | why | regex` rule per line, for agent threads. */
    skillRules: text,
    permissionMode: z.enum(PERMISSION_MODES),
    /** Whether each run fires on its built-in schedule (`DEFAULT_CRON`, server time). */
    hourlyEnabled: z.boolean(),
    dailyEnabled: z.boolean(),
    weeklyEnabled: z.boolean(),
    /** Sidebar section for Pulse threads. Empty means none. */
    section: line,
    /** IANA time zone. Empty means the server time zone. */
    timeZone: line,
    /** Store directory. Empty means $PULSE_HOME or ~/.config/pulse. */
    storeDir: line,
    /** Existing thread ids to reuse. Empty means Pulse manages the thread. */
    hourlyThread: line,
    dailyThread: line,
    weeklyThread: line,
  })
  .strict();
export type PulseSettings = z.infer<typeof pulseSettingsSchema>;
export type PulseSettingKey = keyof PulseSettings;

export const PULSE_SETTINGS_DEFAULTS: PulseSettings = {
  project: "",
  userName: "",
  sources: DEFAULT_SOURCES,
  instructions: "",
  skillRules: "",
  permissionMode: "default",
  hourlyEnabled: true,
  dailyEnabled: true,
  weeklyEnabled: true,
  section: DEFAULT_SECTION,
  timeZone: "",
  storeDir: "",
  hourlyThread: "",
  dailyThread: "",
  weeklyThread: "",
};
export const PULSE_SETTING_KEYS = Object.keys(PULSE_SETTINGS_DEFAULTS) as PulseSettingKey[];

/** Multiline fields keep their inner whitespace; every other text field is one trimmed line. */
const MULTILINE: ReadonlySet<PulseSettingKey> = new Set(["sources", "instructions", "skillRules"]);

/** Each run's switch, and the cron setting that held its schedule up to 0.1.32. */
export const RUN_ENABLED_KEYS = { hourly: "hourlyEnabled", daily: "dailyEnabled", weekly: "weeklyEnabled" } as const satisfies Record<RunName, PulseSettingKey>;
export const LEGACY_CRON_KEYS = { hourly: "hourlyCron", daily: "dailyCron", weekly: "weeklyCron" } as const satisfies Record<RunName, string>;
const RUNS = Object.keys(RUN_ENABLED_KEYS) as RunName[];
/** Every key bb's native settings page ever held for the settings that moved to the row. */
export const LEGACY_NATIVE_KEYS: readonly string[] = [
  ...(Object.keys(PULSE_SETTINGS_DEFAULTS) as PulseSettingKey[]).filter((key) => typeof PULSE_SETTINGS_DEFAULTS[key] === "string"),
  ...Object.values(LEGACY_CRON_KEYS),
];

/**
 * A settings row that is always complete, well typed and in the current shape. A missing key
 * takes its default; a present string is kept. Blank source access falls back to the default
 * text, as the prompts always did. A wrong type or an unknown permission mode reads as the default.
 *
 * A run's switch reads from its boolean. A row or native setting from 0.1.32 or earlier has a
 * cron string instead: empty meant off, anything else meant on. The cron keys never come back out.
 */
export function normalizePulseSettings(raw: unknown): PulseSettings {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const out: Record<string, string | boolean> = {};
  for (const key of PULSE_SETTING_KEYS) {
    const fallback = PULSE_SETTINGS_DEFAULTS[key];
    if (typeof fallback === "boolean") continue;
    const value = r[key];
    if (typeof value !== "string") { out[key] = fallback; continue; }
    out[key] = MULTILINE.has(key) ? value : value.trim();
  }
  for (const run of RUNS) {
    const enabled = r[RUN_ENABLED_KEYS[run]];
    const cron = r[LEGACY_CRON_KEYS[run]];
    out[RUN_ENABLED_KEYS[run]] = typeof enabled === "boolean" ? enabled : typeof cron === "string" ? cron.trim().length > 0 : true;
  }
  if (!(out.sources as string).trim()) out.sources = DEFAULT_SOURCES;
  if (!(PERMISSION_MODES as readonly string[]).includes(out.permissionMode as string)) out.permissionMode = "default";
  return out as PulseSettings;
}

/**
 * Native (pre-move) values as a patch for the row: a cron string becomes its run's switch, so it
 * wins over the boolean already in the row. Keys the native page did not declare are left out.
 */
export function legacyPatch(raw: Record<string, unknown>): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const key of LEGACY_NATIVE_KEYS) if (key in raw) patch[key] = raw[key];
  for (const run of RUNS) {
    const cron = patch[LEGACY_CRON_KEYS[run]];
    delete patch[LEGACY_CRON_KEYS[run]];
    if (typeof cron === "string") patch[RUN_ENABLED_KEYS[run]] = cron.trim().length > 0;
  }
  return patch;
}

/** What a write may carry: any subset of the settings, nothing else. */
export const pulseSettingsPatchSchema = pulseSettingsSchema.partial().strict();
export type PulseSettingsPatch = z.infer<typeof pulseSettingsPatchSchema>;

const runName = z.enum(["hourly", "daily", "weekly"]);

export const pulseSettingsStateSchema = pulseSettingsSchema
  .extend({
    /** The saved project id, trimmed. Empty until one is chosen. */
    projectId: z.string(),
    /** bb's projects, for the Project dropdown. Empty when bb could not list them. */
    projects: z.array(z.object({ id: z.string(), name: z.string(), kind: z.enum(["personal", "standard"]).optional() }).strict()),
    defaults: z.object({ sources: z.string(), section: z.string() }).strict(),
    /** The server's own IANA time zone, used when `timeZone` is empty. */
    systemTimeZone: z.string(),
    /** The store directory this plugin load is using. */
    loadedHome: z.string(),
    /** Saved values that only apply after `bb plugin reload`. */
    reloadNeeded: z.object({ schedules: z.boolean(), storeDir: z.boolean() }).strict(),
    validation: z
      .object({
        timeZoneError: z.string().optional(),
        /** A run whose pinned thread is already another run's: run to the owner. */
        sharedPins: z.partialRecord(runName, runName),
        skillRuleWarnings: z.array(z.string()),
      })
      .strict(),
  })
  .strict();
export type PulseSettingsState = z.infer<typeof pulseSettingsStateSchema>;

export const pulseSettingsContract = defineRpcContract({
  pulse_settings_get: {
    input: z.null(),
    output: pulseSettingsStateSchema,
    experimental_description:
      "Read Pulse's settings (project, first name, sources, house rules, skill rules, permission mode, which runs are on, sidebar section, time zone, store directory, pinned run threads) with their defaults, validation results and whether a reload is needed.",
  },
  pulse_settings_set: {
    input: pulseSettingsPatchSchema,
    output: pulseSettingsStateSchema,
    experimental_description:
      "Change one or more Pulse settings. Omitted settings keep their stored value. hourlyEnabled, dailyEnabled and weeklyEnabled turn a run's built-in schedule on or off. Schedule and store directory changes apply after `bb plugin reload`.",
  },
});
