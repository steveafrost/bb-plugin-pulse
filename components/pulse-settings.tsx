// @jsxRuntime automatic
// @jsxImportSource react
//
// Those two pragmas pin the automatic JSX runtime for this file, as in
// task-settings.tsx: components/ is not in the plugin tsconfig's `include`.
//
// Four of Pulse's five settings sections: General, Capture runs, Sources and prompts,
// and Advanced. (Task integration is components/task-settings.tsx.)
//
// The settings shown here live in one plugin kv row (lib/pulse-settings.ts).
// Every section reads the whole row through `pulse_settings_get` and writes a patch
// through `pulse_settings_set`; the server validates, applies and publishes
// `pulse-changed`, which refreshes the other sections.
//
// Save rules: switches and selects save at once. A one-line field saves on blur or
// Enter (Escape puts the saved value back). A multiline field saves with its Save
// button. A field the user is editing keeps its own draft, so a realtime refresh
// never replaces what they typed, and input that fails validation stays on screen
// with the reason beside it instead of being dropped.
//
// Type-only imports from lib/pulse-settings and server: the app bundle carries no
// server code.
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  experimental_ProviderModelPicker as ProviderModelPicker,
  useRealtime,
  useRpc,
  type ExperimentalProviderModelPickerValue,
} from "@get-bb/plugin-sdk/app";
import type { PulseSettings, PulseSettingsPatch, PulseSettingsState, pulseSettingsContract } from "../lib/pulse-settings";
import type { RunName } from "../lib/prompts";
import type { rpcContract } from "../server";
import "../pulse-settings.css";

const errorText = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));
const cx = (...names: (string | false | null | undefined)[]) => names.filter(Boolean).join(" ");

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

type Save = (patch: PulseSettingsPatch) => Promise<boolean>;

/** One section's view of the settings row: load, refresh on `pulse-changed`, and write patches. */
function usePulseSettings() {
  const rpc = useRpc<typeof pulseSettingsContract>();
  const [state, setState] = useState<PulseSettingsState | null>(null);
  const [loadError, setLoadError] = useState("");
  const [saveError, setSaveError] = useState("");
  const [saving, setSaving] = useState(false);
  const mounted = useRef(true);
  /** Newest load wins: a slower earlier reply never replaces a newer one. */
  const loadSeq = useRef(0);
  /** Writes in flight. A load that started before a write must not put the old value back. */
  const writes = useRef(0);
  /** Writes run one at a time, in click order. */
  const tail = useRef<Promise<unknown>>(Promise.resolve());

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const next = await rpc.call("pulse_settings_get", null);
      if (!mounted.current || seq !== loadSeq.current || writes.current > 0) return;
      setState(next);
      setLoadError("");
    } catch (cause) {
      if (!mounted.current || seq !== loadSeq.current) return;
      setLoadError(errorText(cause));
    }
  }, [rpc]);

  useEffect(() => { void load(); }, [load]);
  useRealtime("pulse-changed", () => { void load(); });

  const save = useCallback<Save>((patch) => {
    writes.current += 1;
    loadSeq.current += 1; // any load already in flight is now stale
    setSaving(true);
    setSaveError("");
    const run = async () => {
      try {
        const next = await rpc.call("pulse_settings_set", patch);
        if (mounted.current) setState(next);
        return true;
      } catch (cause) {
        // The values on screen are the last ones the server confirmed: leave them alone.
        if (mounted.current) setSaveError(errorText(cause));
        return false;
      } finally {
        writes.current -= 1;
        if (mounted.current && writes.current === 0) setSaving(false);
      }
    };
    const result = tail.current.then(run, run);
    tail.current = result;
    return result;
  }, [rpc]);

  return { state, loadError, saveError, saving, save, load };
}

/**
 * A text field's unsaved edit. `null` means the field shows the saved value and follows it; a
 * string is what the user typed, and stays until it is saved or cancelled.
 */
function useDraft(saved: string) {
  const [draft, setDraft] = useState<string | null>(null);
  return {
    value: draft ?? saved,
    dirty: draft !== null && draft !== saved,
    set: (next: string) => setDraft(next),
    reset: () => setDraft(null),
    // A slow save must not erase typing that happened after submission.
    clearIfUnchanged: () => setDraft((current) => current === draft ? null : current),
  };
}
type Draft = ReturnType<typeof useDraft>;

// ---------------------------------------------------------------------------
// Building blocks
// ---------------------------------------------------------------------------

function Card({ busy, children }: { busy?: boolean; children: ReactNode }) {
  return <div className="pulse-settings" aria-busy={busy || undefined}>{children}</div>;
}

function Status({ children }: { children: ReactNode }) {
  return <p className="pulse-settings__status" role="status">{children}</p>;
}

/** The two messages every card ends with when something went wrong. */
function Problems({ saveError, loadError, loaded }: { saveError: string; loadError: string; loaded: boolean }) {
  return (
    <>
      {saveError ? <p className="pulse-settings__message pulse-settings__message--error" role="alert">Settings were not saved: {saveError}</p> : null}
      {loadError && loaded ? <p className="pulse-settings__message pulse-settings__message--error" role="status">Showing the last known settings: {loadError}</p> : null}
    </>
  );
}

type RowProps = {
  label: string;
  description?: ReactNode;
  /** The id of the control this row labels. Without one the label is plain text. */
  htmlFor?: string;
  descriptionId?: string;
  labelId?: string;
  /** The control on the right of the label. */
  control?: ReactNode;
  /** Content under the label line: a wide field, or what a switch or disclosure reveals. */
  children?: ReactNode;
  sub?: boolean;
};

/** A native-looking settings row: label and description on the left, the control on the right. */
function Row({ label, labelId, description, htmlFor, descriptionId, control, children, sub }: RowProps) {
  return (
    <div className={cx("pulse-settings__row", sub && "pulse-settings__row--sub")}>
      <div className="pulse-settings__head">
        <div className="pulse-settings__text">
          {htmlFor ? <label className="pulse-settings__label" htmlFor={htmlFor}>{label}</label> : <span id={labelId} className="pulse-settings__label">{label}</span>}
          {description ? <p className="pulse-settings__description" id={descriptionId}>{description}</p> : null}
        </div>
        {control ? <div className="pulse-settings__control">{control}</div> : null}
      </div>
      {children ? <div className="pulse-settings__body">{children}</div> : null}
    </div>
  );
}

function Switch({ id, checked, disabled, describedBy, onChange }: { id: string; checked: boolean; disabled?: boolean; describedBy?: string; onChange: () => void }) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-describedby={describedBy}
      className={cx("pulse-settings__switch", checked && "pulse-settings__switch--on")}
      disabled={disabled}
      onClick={onChange}
    >
      <span className="pulse-settings__thumb" aria-hidden="true" />
    </button>
  );
}

function Button({ children, onClick, disabled, primary, ...rest }: { children: ReactNode; onClick: () => void; disabled?: boolean; primary?: boolean; "aria-describedby"?: string; "aria-expanded"?: boolean; "aria-controls"?: string }) {
  return (
    <button type="button" className={cx("pulse-settings__btn", primary && "pulse-settings__btn--primary")} disabled={disabled} onClick={onClick} {...rest}>
      {children}
    </button>
  );
}

function Notice({ children, tone = "warning" }: { children: ReactNode; tone?: "warning" | "error" }) {
  return <p className={cx("pulse-settings__notice", `pulse-settings__notice--${tone}`)} role={tone === "error" ? "alert" : "status"}>{children}</p>;
}

type LineFieldProps = {
  id: string;
  draft: Draft;
  saved: string;
  placeholder?: string;
  mono?: boolean;
  describedBy?: string;
  ariaLabel?: string;
  savedError?: string;
  /** Why this text cannot be saved, or null. Checked while typing and again before saving. */
  validate?: (text: string) => string | null;
  onSave: (text: string) => Promise<boolean>;
};

/**
 * A one-line field that saves on blur or Enter. Invalid text is never saved and never dropped: it
 * stays in the field with the reason under it until the user fixes it or presses Escape.
 */
function LineField({ id, draft, saved, placeholder, mono, describedBy, ariaLabel, savedError, validate, onSave }: LineFieldProps) {
  const errorId = `${id}-error`;
  const problem = draft.dirty ? validate?.(draft.value.trim()) : savedError;
  const commit = async () => {
    if (!draft.dirty) { draft.reset(); return; }
    const text = draft.value.trim();
    if (text === saved) { draft.reset(); return; }
    if (validate?.(text)) return;
    if (await onSave(text)) draft.clearIfUnchanged();
  };
  return (
    <>
      <input
        id={id}
        type="text"
        className={cx("pulse-settings__input", mono && "pulse-settings__input--mono")}
        value={draft.value}
        placeholder={placeholder}
        spellCheck={false}
        autoComplete="off"
        aria-label={ariaLabel}
        aria-invalid={problem ? true : undefined}
        aria-describedby={cx(describedBy, problem && errorId) || undefined}
        onChange={(event) => draft.set(event.target.value)}
        onBlur={() => { void commit(); }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Enter") { event.preventDefault(); void commit(); }
          if (event.key === "Escape" && draft.dirty) { event.preventDefault(); draft.reset(); }
        }}
      />
      {problem ? <p className="pulse-settings__field-error" id={errorId} role="alert">{draft.dirty ? "Not saved: " : ""}{problem}</p> : null}
    </>
  );
}

type AreaFieldProps = {
  id: string;
  draft: Draft;
  rows: number;
  placeholder?: string;
  mono?: boolean;
  describedBy?: string;
  disabled?: boolean;
  onSave: (text: string) => Promise<boolean>;
  /** Preview a replacement as a draft; nothing is written until Save. */
  replacement?: { label: string; value: string };
};

/** A multiline field with an explicit Save: a blur must not send half a prompt. */
function AreaField({ id, draft, rows, placeholder, mono, describedBy, disabled, onSave, replacement }: AreaFieldProps) {
  const area = useRef<HTMLTextAreaElement>(null);
  const submit = async () => {
    area.current?.focus();
    if (await onSave(draft.value)) draft.clearIfUnchanged();
  };
  return (
    <>
      <textarea
        ref={area}
        onKeyDown={(event) => {
          if (event.key === "Escape" && draft.dirty && !event.nativeEvent.isComposing) {
            event.preventDefault();
            draft.reset();
          }
        }}
        id={id}
        className={cx("pulse-settings__input", "pulse-settings__input--area", mono && "pulse-settings__input--mono")}
        rows={rows}
        value={draft.value}
        placeholder={placeholder}
        spellCheck={false}
        aria-describedby={describedBy}
        onChange={(event) => draft.set(event.target.value)}
      />
      {draft.dirty || replacement ? (
        <div className="pulse-settings__actions">
          {draft.dirty ? (
            <>
              <span className="pulse-settings__hint">Unsaved changes</span>
              <Button onClick={() => { draft.reset(); area.current?.focus(); }} disabled={disabled}>Cancel</Button>
              <Button primary disabled={disabled} onClick={() => { void submit(); }}>Save</Button>
            </>
          ) : replacement ? (
            <Button disabled={disabled} onClick={() => {
              draft.set(replacement.value);
              area.current?.focus();
            }}>{replacement.label}</Button>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

// ---------------------------------------------------------------------------
// General
// ---------------------------------------------------------------------------

function GeneralBody({ state, save, saving, load }: { load: () => Promise<void>; state: PulseSettingsState; save: Save; saving: boolean }) {
  const id = useId();
  const name = useDraft(state.userName);
  const [needsSetup] = useState(!state.project);
  const [refreshing, setRefreshing] = useState(false);
  const known = state.projects.some((project) => project.id === state.project);
  return (
    <>
      <Row
        label="Project"
        htmlFor={`${id}-project`}
        descriptionId={`${id}-project-description`}
        description="Required for capture runs and agent threads."
        control={
          <select
            id={`${id}-project`}
            className="pulse-settings__input pulse-settings__input--select"
            value={state.project}
            required
            disabled={saving || !state.projects.length}
            aria-describedby={`${id}-project-description`}
            onChange={(event) => { if (event.target.value !== state.project) void save({ project: event.target.value }); }}
          >
            {state.project ? null : <option value="">{state.projects.length ? "Choose a project…" : "No projects available"}</option>}
            {/* A saved project bb did not list (or could not list) stays selectable, so it is never lost. */}
            {state.project && !known ? <option value={state.project}>{state.project}</option> : null}
            {state.projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
          </select>
        }
      >
        {!state.projects.length ? (
          <div className="pulse-settings__inline">
            <span role="status">{state.project ? "Project list unavailable. Your selection is saved." : "No projects found. Create one in bb or try again."}</span>
            <Button disabled={refreshing || saving} onClick={() => {
              setRefreshing(true);
              void load().finally(() => setRefreshing(false));
            }}>{refreshing ? "Refreshing…" : "Refresh projects"}</Button>
          </div>
        ) : !state.project ? <Notice>Choose a project, then reload Pulse to finish setup.</Notice>
          : needsSetup ? <Notice>Project saved. Reload Pulse to finish setup.</Notice> : null}
        {state.project && !known && state.projects.length ? (
          <Notice>bb does not list the saved project <code>{state.project}</code>. Pulse keeps it until you choose another.</Notice>
        ) : null}
      </Row>
      <Row
        label="First name"
        htmlFor={`${id}-name`}
        descriptionId={`${id}-name-description`}
        description={'Optional. Prompts use "the user" if blank.'}
        control={
          <LineField id={`${id}-name`} draft={name} saved={state.userName} placeholder="Sam" describedBy={`${id}-name-description`} onSave={(text) => save({ userName: text })} />
        }
      />
    </>
  );
}

export function GeneralSettings() {
  const { state, loadError, saveError, saving, save, load } = usePulseSettings();
  return (
    <Card busy={saving}>
      {state ? <GeneralBody load={load} state={state} save={save} saving={saving} /> : (
        <Status>{loadError ? `General settings could not be loaded: ${loadError}` : "Loading general settings…"}</Status>
      )}
      <Problems saveError={saveError} loadError={loadError} loaded={state !== null} />
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Capture runs
// ---------------------------------------------------------------------------

type CaptureModel = { providerId: string; model: string; reasoningLevel: string };
const EMPTY_CAPTURE_MODEL: CaptureModel = { providerId: "", model: "", reasoningLevel: "" };

/** The provider, model and reasoning level for capture runs. Its own kv row and RPCs, as before. */
function ModelRow() {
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
    return () => { mounted.current = false; };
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

  useEffect(() => { void load(); }, [load]);
  useRealtime("pulse-changed", () => { void load(); });

  const save = useCallback(async (next: CaptureModel) => {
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
  }, [rpc]);

  if (value === null) {
    return <Status>{loadError ? `Model settings could not be loaded: ${loadError}` : "Loading model settings…"}</Status>;
  }

  const isCustom = !!(value.providerId || value.model || value.reasoningLevel);
  const pickerValue: ExperimentalProviderModelPickerValue = {
    providerId: value.providerId,
    model: value.model,
    reasoningLevel: value.reasoningLevel as ExperimentalProviderModelPickerValue["reasoningLevel"],
  };

  return (
    <Row
      label="Model and reasoning"
      description={isCustom
        ? `Using ${[value.providerId, value.model, value.reasoningLevel].filter(Boolean).join(" / ")} for capture runs.`
        : "Using thread default for capture runs."}
      control={
        <>
          {/* SDK 0.6.132 routes the picker by host or environment only, so it uses bb's primary machine. */}
          <div className="pulse-settings__model">
            <ProviderModelPicker
              value={pickerValue}
              disabled={saving}
              align="end"
              onChange={(next) => {
                void save({ providerId: next.providerId, model: next.model, reasoningLevel: next.reasoningLevel ?? "" });
              }}
            />
          </div>
          <Button disabled={saving || !isCustom} onClick={() => { void save(EMPTY_CAPTURE_MODEL); }}>Use thread default</Button>
        </>
      }
    >
      {saveError ? <p className="pulse-settings__field-error" role="alert">Settings were not saved: {saveError}</p> : null}
      {loadError ? <p className="pulse-settings__field-error" role="status">Showing the last known settings: {loadError}</p> : null}
    </Row>
  );
}

/** The three runs. Each is a switch: its schedule is built in and runs on server time. */
const RUNS: { run: RunName; key: "hourlyEnabled" | "dailyEnabled" | "weeklyEnabled"; label: string; schedule: string }[] = [
  {
    run: "hourly", key: "hourlyEnabled", label: "Hourly run",
    schedule: "Weekdays, 8 AM–6 PM, every 2 hours. Skips runs within 45 minutes of Daily or Weekly.",
  },
  { run: "daily", key: "dailyEnabled", label: "Daily run", schedule: "Weekdays at 4:30 PM." },
  { run: "weekly", key: "weeklyEnabled", label: "Weekly run", schedule: "Fridays at 3 PM." },
];

const PERMISSION_LABELS: Record<PulseSettings["permissionMode"], string> = {
  default: "Thread default",
  "accept-edits": "Accept edits",
  auto: "Auto",
  full: "Full",
};

const timeZoneProblem = (text: string) => {
  if (!text) return null;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: text });
    return null;
  } catch {
    return `"${text}" is not an IANA time zone (for example, America/Toronto)`;
  }
};

function RunRow({ spec, state, save, saving }: { spec: (typeof RUNS)[number]; state: PulseSettingsState; save: Save; saving: boolean }) {
  const id = useId();
  const on = state[spec.key];
  return (
    <Row
      label={spec.label}
      htmlFor={id}
      descriptionId={`${id}-description`}
      description={on ? spec.schedule : `Off · ${spec.schedule}`}
      control={
        <Switch id={id} checked={on} disabled={saving} describedBy={`${id}-description`} onChange={() => { void save({ [spec.key]: !on }); }} />
      }
    />
  );
}

function CaptureRunsBody({ state, save, saving }: { state: PulseSettingsState; save: Save; saving: boolean }) {
  const id = useId();
  const zone = useDraft(state.timeZone);
  return (
    <>
      <Row
        label="Permission mode"
        htmlFor={`${id}-permission`}
        descriptionId={`${id}-permission-description`}
        description="Agents need permission to run the Pulse CLI."
        control={
          <select
            id={`${id}-permission`}
            aria-describedby={`${id}-permission-description`}
            className="pulse-settings__input pulse-settings__input--select"
            value={state.permissionMode}
            disabled={saving}
            onChange={(event) => { void save({ permissionMode: event.target.value as PulseSettings["permissionMode"] }); }}
          >
            {(Object.keys(PERMISSION_LABELS) as PulseSettings["permissionMode"][]).map((mode) => (
              <option key={mode} value={mode}>{PERMISSION_LABELS[mode]}</option>
            ))}
          </select>
        }
      />
      <Row
        label="Time zone"
        htmlFor={`${id}-zone`}
        descriptionId={`${id}-zone-description`}
        description="Applies to prompt dates, not schedules. Blank uses server time."
        control={
          <div className="pulse-settings__inline">
            <LineField
              id={`${id}-zone`}
              draft={zone}
              saved={state.timeZone}
              placeholder={state.systemTimeZone}
              describedBy={`${id}-zone-description`}
              savedError={state.validation.timeZoneError}
              validate={timeZoneProblem}
              onSave={(text) => save({ timeZone: text })}
            />
            {state.timeZone ? <Button disabled={saving} onClick={() => { zone.reset(); void save({ timeZone: "" }); }}>Use server time</Button> : null}
          </div>
        }
      />
    </>
  );
}

export function CaptureRunsSettings() {
  const { state, loadError, saveError, saving, save } = usePulseSettings();
  return (
    <Card busy={saving}>
      {state ? (
        <>
          {RUNS.map((spec) => <RunRow key={spec.run} spec={spec} state={state} save={save} saving={saving} />)}
          {!RUNS.some(({ key }) => state[key]) ? (
            <Status>Automatic runs are off.{state.project ? " Use Run now on the Pulse board for a manual update." : ""}</Status>
          ) : null}
          {state.reloadNeeded.schedules ? <Notice>Reload Pulse to apply the new schedule.</Notice> : null}
        </>
      ) : null}
      <ModelRow />
      {state ? <CaptureRunsBody state={state} save={save} saving={saving} /> : (
        <Status>{loadError ? `Run settings could not be loaded: ${loadError}` : "Loading run settings…"}</Status>
      )}
      <Problems saveError={saveError} loadError={loadError} loaded={state !== null} />
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Sources and prompts
// ---------------------------------------------------------------------------

const lineCount = (text: string) => text.split("\n").filter((line) => line.trim()).length;

function SourcesBody({ state, save, saving }: { state: PulseSettingsState; save: Save; saving: boolean }) {
  const id = useId();
  const sources = useDraft(state.sources);
  const rules = useDraft(state.instructions);
  const [open, setOpen] = useState(false);
  const count = lineCount(state.instructions);
  const rulesStatus = rules.dirty ? "Unsaved changes"
    : count === 0 ? "No custom rules"
    : `${count} ${count === 1 ? "line" : "lines"} configured`;

  return (
    <>
      <Row
        label="Source access"
        htmlFor={`${id}-sources`}
        descriptionId={`${id}-sources-description`}
        description="List the tools to use. Blank restores the default instructions."
      >
        <AreaField
          id={`${id}-sources`}
          draft={sources}
          rows={3}
          describedBy={`${id}-sources-description`}
          disabled={saving}
          onSave={(text) => save({ sources: text })}
          replacement={state.sources !== state.defaults.sources ? { label: "Restore default", value: state.defaults.sources } : undefined}
        />
      </Row>
      <Row
        label="House rules"
        labelId={`${id}-rules-label`}
        descriptionId={`${id}-rules-description`}
        description={open ? "Added to every capture prompt." : rulesStatus}
        control={
          <Button
            aria-describedby={`${id}-rules-label`}
            aria-expanded={open}
            aria-controls={open ? `${id}-rules-panel` : undefined}
            onClick={() => setOpen(!open)}
          >{open ? "Hide" : "Edit"}</Button>
        }
      >
        {open ? (
          <div id={`${id}-rules-panel`} className="pulse-settings__field">
            <AreaField
              id={`${id}-rules`}
              describedBy={`${id}-rules-description`}
              draft={rules}
              rows={4}
              placeholder="For example: Ignore #random. Keep summaries short."
              disabled={saving}
              onSave={(text) => save({ instructions: text })}
              replacement={state.instructions ? { label: "Clear", value: "" } : undefined}
            />
            <label className="pulse-settings__sr" htmlFor={`${id}-rules`}>House rules text</label>
          </div>
        ) : null}
      </Row>
    </>
  );
}

export function SourcesAndPromptsSettings() {
  const { state, loadError, saveError, saving, save } = usePulseSettings();
  return (
    <Card busy={saving}>
      {state ? <SourcesBody state={state} save={save} saving={saving} /> : (
        <Status>{loadError ? `Source settings could not be loaded: ${loadError}` : "Loading source settings…"}</Status>
      )}
      <Problems saveError={saveError} loadError={loadError} loaded={state !== null} />
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Advanced
// ---------------------------------------------------------------------------

const PINS: { run: RunName; key: "hourlyThread" | "dailyThread" | "weeklyThread"; label: string }[] = [
  { run: "hourly", key: "hourlyThread", label: "Hourly" },
  { run: "daily", key: "dailyThread", label: "Daily" },
  { run: "weekly", key: "weeklyThread", label: "Weekly" },
];
const RUN_LABEL: Record<RunName, string> = { hourly: "Hourly", daily: "Daily", weekly: "Weekly" };

/** How many advanced settings differ from their defaults. */
export const advancedOverrides = (state: PulseSettingsState) =>
  [
    state.section !== state.defaults.section,
    state.skillRules.trim() !== "",
    state.storeDir !== "",
    ...PINS.map((pin) => state[pin.key] !== ""),
  ].filter(Boolean).length;

function PinField({ pin, id, state, save }: { pin: (typeof PINS)[number]; id: string; state: PulseSettingsState; save: Save }) {
  const draft = useDraft(state[pin.key]);
  return (
    <div className="pulse-settings__pin">
      <label className="pulse-settings__sublabel" htmlFor={id}>{pin.label}</label>
      <LineField id={id} draft={draft} saved={state[pin.key]} mono placeholder="Auto-managed" onSave={(text) => save({ [pin.key]: text })} />
    </div>
  );
}

function AdvancedBody({ state, save, saving, skills }: { skills: Draft; state: PulseSettingsState; save: Save; saving: boolean }) {
  const id = useId();
  const section = useDraft(state.section);
  const store = useDraft(state.storeDir);
  const shared = PINS.filter((pin) => state.validation.sharedPins[pin.run]);
  return (
    <>
      <Row
        sub
        label="Sidebar section"
        htmlFor={`${id}-section`}
        descriptionId={`${id}-section-description`}
        description="Pulse creates this section if needed. Leave blank for none."
        control={
          <LineField id={`${id}-section`} draft={section} saved={state.section} placeholder="None" describedBy={`${id}-section-description`} onSave={(text) => save({ section: text })} />
        }
      />
      <Row
        sub
        label="Agent thread skills"
        htmlFor={`${id}-skills`}
        descriptionId={`${id}-skills-description`}
        description="One rule per line. Use * to match every actionable item. At most 4 installed skills are used."
      >
        <AreaField
          id={`${id}-skills`}
          draft={skills}
          rows={3}
          mono
          placeholder="skill-name | why | regex"
          describedBy={`${id}-skills-description`}
          disabled={saving}
          onSave={(text) => save({ skillRules: text })}
        />
        {!skills.dirty && state.validation.skillRuleWarnings.length ? (
          <ul className="pulse-settings__warnings" aria-label="Skill rule warnings">
            {state.validation.skillRuleWarnings.map((warning, index) => <li key={index}>{warning}</li>)}
          </ul>
        ) : null}
      </Row>
      <Row
        sub
        label="Store directory"
        htmlFor={`${id}-store`}
        descriptionId={`${id}-store-description`}
        description="Stores items and run logs. Changes require a reload."
      >
        <LineField
          id={`${id}-store`}
          draft={store}
          saved={state.storeDir}
          mono
          placeholder="$PULSE_HOME or ~/.config/pulse"
          describedBy={`${id}-store-description`}
          onSave={(text) => save({ storeDir: text })}
        />
        {state.reloadNeeded.storeDir ? (
          <Notice>Reload Pulse to use this directory. Until then Pulse keeps using <code>{state.loadedHome}</code>.</Notice>
        ) : null}
      </Row>
      <Row
        sub
        label="Pinned run threads"
        description="Enter thread IDs to reuse, or leave blank for Pulse to manage."
      >
        <div className="pulse-settings__pins">
          {PINS.map((pin) => <PinField key={pin.key} pin={pin} id={`${id}-${pin.key}`} state={state} save={save} />)}
        </div>
        {shared.map((pin) => (
          <Notice key={pin.key}>
            {pin.label} and {RUN_LABEL[state.validation.sharedPins[pin.run]!]} share one thread ID. {pin.label} runs use Pulse's own thread until you change it.
          </Notice>
        ))}
      </Row>
    </>
  );
}

export function AdvancedSettings() {
  const { state, loadError, saveError, saving, save } = usePulseSettings();
  const id = useId();
  const [open, setOpen] = useState(false);
  const skills = useDraft(state?.skillRules ?? "");
  const custom = state ? advancedOverrides(state) : 0;
  return (
    <Card busy={saving}>
      <button
        type="button"
        className="pulse-settings__disclosure"
        aria-expanded={open}
        aria-controls={open ? `${id}-panel` : undefined}
        onClick={() => setOpen(!open)}
      >
        <svg className="pulse-settings__chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m9 18 6-6-6-6" />
        </svg>
        <span className="pulse-settings__label">{open ? "Hide advanced settings" : "Show advanced settings"}</span>
        {state ? (
          <span className={cx("pulse-settings__pill", custom > 0 && "pulse-settings__pill--on")}>{custom > 0 ? `${custom} custom` : "Defaults"}</span>
        ) : null}
      </button>
      {!open && skills.dirty ? <Status>Unsaved skill rules</Status> : null}
      {!open && state?.reloadNeeded.storeDir ? <Notice>Reload Pulse to use the new store directory.</Notice> : null}
      {open ? (
        <div id={`${id}-panel`} className="pulse-settings__panel">
          {state ? <AdvancedBody skills={skills} state={state} save={save} saving={saving} /> : (
            <Status>{loadError ? `Advanced settings could not be loaded: ${loadError}` : "Loading advanced settings…"}</Status>
          )}
        </div>
      ) : null}
      <Problems saveError={saveError} loadError={loadError} loaded={state !== null} />
    </Card>
  );
}
