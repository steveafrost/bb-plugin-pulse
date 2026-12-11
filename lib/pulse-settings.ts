/**
 * Pulse's own settings: everything except the project and the user's first name.
 *
 * These thirteen options used to be flat fields on bb's native settings page. They
 * now live in one plugin kv row so the settings sections can group them, hide what
 * is off, and validate inline. The server migrates the native values into the row
 * once, on the first load after the upgrade (see server.ts), and never declares the
 * native keys again.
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

/** Hourly on weekday working hours; Daily after the 16:00 Hourly slot, which it covers. */
export const DEFAULT_CRON: Record<RunName, string> = { hourly: "0 8-18/2 * * 1-5", daily: "30 16 * * 1-5", weekly: "0 15 * * 5" };
export const DEFAULT_SECTION = "Pulse";
export const PERMISSION_MODES = ["default", "accept-edits", "auto", "full"] as const;
export type PermissionModeSetting = (typeof PERMISSION_MODES)[number];

const line = z.string().max(1_000);
const text = z.string().max(50_000);

export const pulseSettingsSchema = z
  .object({
    /** How agents reach Slack, Gmail and Calendar. Pasted into every prompt. */
    sources: text,
    /** House rules, appended to every capture run prompt. */
    instructions: text,
    /** One `skill-name | why | regex` rule per line, for agent threads. */
    skillRules: text,
    permissionMode: z.enum(PERMISSION_MODES),
    /** Cron in server time. Empty means the run is off. */
    hourlyCron: line,
    dailyCron: line,
    weeklyCron: line,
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
  sources: DEFAULT_SOURCES,
  instructions: "",
  skillRules: "",
  permissionMode: "default",
  hourlyCron: DEFAULT_CRON.hourly,
  dailyCron: DEFAULT_CRON.daily,
  weeklyCron: DEFAULT_CRON.weekly,
  section: DEFAULT_SECTION,
  timeZone: "",
  storeDir: "",
  hourlyThread: "",
  dailyThread: "",
  weeklyThread: "",
};
export const PULSE_SETTING_KEYS = Object.keys(PULSE_SETTINGS_DEFAULTS) as PulseSettingKey[];

/** Multiline fields keep their inner whitespace; every other field is one trimmed line. */
const MULTILINE: ReadonlySet<PulseSettingKey> = new Set(["sources", "instructions", "skillRules"]);

/**
 * A settings row that is always complete and well typed. A missing key takes its
 * default; a present string is kept (an empty cron means "off", so it must not turn
 * back into the default). Blank source access falls back to the default text, as the
 * prompts always did. A wrong type or an unknown permission mode reads as the default.
 */
export function normalizePulseSettings(raw: unknown): PulseSettings {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const out: Record<string, string> = {};
  for (const key of PULSE_SETTING_KEYS) {
    const value = r[key];
    if (typeof value !== "string") { out[key] = PULSE_SETTINGS_DEFAULTS[key]; continue; }
    out[key] = MULTILINE.has(key) ? value : value.trim();
  }
  if (!out.sources!.trim()) out.sources = DEFAULT_SOURCES;
  if (!(PERMISSION_MODES as readonly string[]).includes(out.permissionMode!)) out.permissionMode = "default";
  return out as PulseSettings;
}

/** What a write may carry: any subset of the settings, nothing else. */
export const pulseSettingsPatchSchema = pulseSettingsSchema.partial().strict();
export type PulseSettingsPatch = z.infer<typeof pulseSettingsPatchSchema>;

const runName = z.enum(["hourly", "daily", "weekly"]);

export const pulseSettingsStateSchema = pulseSettingsSchema
  .extend({
    /** The project chosen in bb's native settings. Empty until one is chosen. */
    projectId: z.string(),
    defaults: z.object({ sources: z.string(), hourlyCron: z.string(), dailyCron: z.string(), weeklyCron: z.string(), section: z.string() }).strict(),
    /** The server's own IANA time zone, used when `timeZone` is empty. */
    systemTimeZone: z.string(),
    /** The store directory this plugin load is using. */
    loadedHome: z.string(),
    /** Saved values that only apply after `bb plugin reload`. */
    reloadNeeded: z.object({ schedules: z.boolean(), storeDir: z.boolean() }).strict(),
    validation: z
      .object({
        /** Why bb would refuse a saved schedule. */
        cronErrors: z.partialRecord(runName, z.string()),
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
      "Read Pulse's settings (sources, house rules, skill rules, permission mode, schedules, sidebar section, time zone, store directory, pinned run threads) with their defaults, validation results and whether a reload is needed.",
  },
  pulse_settings_set: {
    input: pulseSettingsPatchSchema,
    output: pulseSettingsStateSchema,
    experimental_description:
      "Change one or more Pulse settings. Omitted settings keep their stored value. An empty cron turns that run off. Schedule and store directory changes apply after `bb plugin reload`.",
  },
});
