// The Capture runs, Sources and prompts, and Advanced settings sections, rendered through the
// SDK's frontend test harness: what shows by default, what a switch or disclosure reveals,
// inline validation that never drops what was typed, immediate and explicit saves, and drafts
// that survive a realtime refresh.
import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost", pretendToBeVisual: true });
for (const key of ["window", "document", "HTMLElement", "Element", "Node", "KeyboardEvent", "MutationObserver", "navigator"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: (dom.window as any)[key] });
}
(globalThis as any).CSS = { escape: (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, (char) => `\\\\${char}`) };
(globalThis as any).requestAnimationFrame = dom.window.requestAnimationFrame.bind(dom.window);
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const { loadPluginApp, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { act, fireEvent } = await import("@testing-library/react");
const { advancedOverrides } = await import("../components/pulse-settings.tsx");
const { PULSE_SETTINGS_DEFAULTS, DEFAULT_CRON } = await import("../lib/pulse-settings.ts");
const { DEFAULT_SOURCES } = await import("../lib/prompts.ts");
const app = await loadPluginApp(() => import("../app.tsx"));

type State = import("../lib/pulse-settings.ts").PulseSettingsState;
type Patch = import("../lib/pulse-settings.ts").PulseSettingsPatch;

const START: State = {
  ...PULSE_SETTINGS_DEFAULTS,
  projectId: "proj_1",
  defaults: { sources: DEFAULT_SOURCES, hourlyCron: DEFAULT_CRON.hourly, dailyCron: DEFAULT_CRON.daily, weeklyCron: DEFAULT_CRON.weekly, section: "Pulse" },
  systemTimeZone: "America/Toronto",
  loadedHome: "/home/sam/.config/pulse",
  reloadNeeded: { schedules: false, storeDir: false },
  validation: { cronErrors: {}, sharedPins: {}, skillRuleWarnings: [] },
};

const flush = async () => { await act(async () => {}); };

/** Mount one section with a mutable server state; every write is recorded. */
function mount(id: "capture-runs" | "sources-and-prompts" | "advanced", options: { state?: Partial<State>; set?: (patch: Patch, current: State) => State | Promise<State> } = {}) {
  const server = { current: { ...START, ...options.state } as State };
  const patches: Patch[] = [];
  const section = app.settingsSections.find((s) => s.id === id)!;
  const slot = renderSlot(section, {}, {
    rpc: {
      pulse_model_get: () => ({ providerId: "", model: "", reasoningLevel: "" }),
      pulse_model_set: (input: unknown) => input,
      pulse_settings_get: () => server.current,
      pulse_settings_set: async (input: unknown) => {
        const patch = input as Patch;
        patches.push(patch);
        server.current = options.set ? await options.set(patch, server.current) : { ...server.current, ...patch };
        return server.current;
      },
    },
  });
  const type = (element: Element, value: string) => fireEvent.change(element, { target: { value } });
  return { slot, server, patches, type };
}
const text = (slot: { container: HTMLElement }) => slot.container.textContent ?? "";

test("the sections describe themselves and their labels carry no rules in parentheses", async () => {
  const byId = Object.fromEntries(app.settingsSections.map((s) => [s.id, s]));
  assert.equal(byId["capture-runs"]!.description, "Model, permissions, and schedules for automated runs.");
  assert.equal(byId["sources-and-prompts"]!.description, "How agents reach Slack, Gmail, and Calendar, plus custom run instructions.");
  assert.equal(byId["advanced"]!.description, "Sidebar placement, agent skill rules, storage path, and pinned run threads.");
  for (const id of ["capture-runs", "sources-and-prompts", "advanced"] as const) {
    const { slot } = mount(id);
    try {
      await flush();
      if (id === "advanced") { fireEvent.click(slot.getByRole("button", { name: /Show advanced settings/ })); await flush(); }
      const labels = [...slot.container.querySelectorAll(".pulse-settings__label, .pulse-settings__sublabel")].map((el) => el.textContent ?? "");
      assert.ok(labels.length > 0);
      for (const label of labels) assert.doesNotMatch(label, /[()]/, label);
    } finally {
      slot.lifecycle.unmount();
    }
  }
});

// ---- Capture runs ----

test("Capture runs shows the model, permission mode, three runs and the time zone", async () => {
  const { slot } = mount("capture-runs");
  try {
    await flush();
    assert.ok(slot.getByText("Model and reasoning"));
    assert.ok(slot.getByTestId("bb-provider-model-picker"));
    assert.ok(slot.getByRole("button", { name: "Use thread default" }));
    const select = slot.getByLabelText("Permission mode") as HTMLSelectElement;
    assert.deepEqual([...select.options].map((o) => o.textContent), ["Thread default", "Accept edits", "Auto", "Full"]);
    assert.ok(slot.getByText("Capture runs call the Pulse CLI from a shell and need command permission."));
    for (const name of ["Hourly run", "Daily run", "Weekly run"]) {
      assert.equal(slot.getByRole("switch", { name }).getAttribute("aria-checked"), "true");
    }
    assert.match(text(slot), /Every 2 hours from 8 AM to 6 PM on weekdays\. Runs on server time\. Skips a slot within 45 minutes of a Daily or Weekly run\./);
    assert.match(text(slot), /At 4:30 PM on weekdays\. Runs on server time\./);
    const zone = slot.getByLabelText("Time zone") as HTMLInputElement;
    assert.equal(zone.value, "");
    assert.equal(zone.placeholder, "America/Toronto");
    assert.equal(slot.queryByRole("button", { name: "Use server time" }), null);
    assert.doesNotMatch(text(slot), /take effect after reloading/);
  } finally {
    slot.lifecycle.unmount();
  }
});

test("the permission mode saves as soon as it changes", async () => {
  const { slot, patches } = mount("capture-runs");
  try {
    await flush();
    fireEvent.change(slot.getByLabelText("Permission mode"), { target: { value: "accept-edits" } });
    await flush();
    assert.deepEqual(patches, [{ permissionMode: "accept-edits" }]);
    assert.equal((slot.getByLabelText("Permission mode") as HTMLSelectElement).value, "accept-edits");
  } finally {
    slot.lifecycle.unmount();
  }
});

test("a run's cron field shows only while the run is on; off saves an empty cron and on restores it", async () => {
  const { slot, patches } = mount("capture-runs", { state: { dailyCron: "15 9 * * *", weeklyCron: "" } });
  try {
    await flush();
    assert.equal((slot.getByLabelText("Daily run cron expression") as HTMLInputElement).value, "15 9 * * *");
    assert.match(text(slot), /Custom schedule\. Runs on server time\./);
    assert.equal(slot.queryByLabelText("Weekly run cron expression"), null, "an off run hides its schedule");
    assert.equal(slot.getByRole("switch", { name: "Weekly run" }).getAttribute("aria-checked"), "false");

    fireEvent.click(slot.getByRole("switch", { name: "Daily run" }));
    await flush();
    assert.deepEqual(patches.at(-1), { dailyCron: "" });
    assert.equal(slot.queryByLabelText("Daily run cron expression"), null);
    assert.equal(slot.getByRole("switch", { name: "Daily run" }).getAttribute("aria-checked"), "false");

    fireEvent.click(slot.getByRole("switch", { name: "Daily run" }));
    await flush();
    assert.deepEqual(patches.at(-1), { dailyCron: "15 9 * * *" }, "the schedule it had comes back");
    assert.equal((slot.getByLabelText("Daily run cron expression") as HTMLInputElement).value, "15 9 * * *");

    // A run that was off when the page opened has nothing to remember: it takes the default.
    fireEvent.click(slot.getByRole("switch", { name: "Weekly run" }));
    await flush();
    assert.deepEqual(patches.at(-1), { weeklyCron: DEFAULT_CRON.weekly });
    assert.match(text(slot), /Fridays at 3 PM\. Runs on server time\./);
  } finally {
    slot.lifecycle.unmount();
  }
});

test("an invalid cron is reported inline, kept in the field and never sent", async () => {
  const { slot, patches, type } = mount("capture-runs");
  try {
    await flush();
    const field = () => slot.getByLabelText("Hourly run cron expression") as HTMLInputElement;
    type(field(), "99 * * * *");
    await flush();
    assert.match(slot.getByRole("alert").textContent ?? "", /^Not saved: /);
    assert.equal(field().getAttribute("aria-invalid"), "true");
    fireEvent.blur(field());
    await flush();
    assert.deepEqual(patches, [], "nothing invalid reaches the server");
    assert.equal(field().value, "99 * * * *", "the text is still there to fix");

    type(field(), "");
    fireEvent.blur(field());
    await flush();
    assert.match(slot.getByRole("alert").textContent ?? "", /turn this run off/);
    assert.deepEqual(patches, []);

    type(field(), " 0 9 * * 1-5 ");
    await flush();
    assert.equal(slot.queryByRole("alert"), null);
    fireEvent.keyDown(field(), { key: "Enter" });
    await flush();
    assert.deepEqual(patches, [{ hourlyCron: "0 9 * * 1-5" }]);
    assert.equal(field().value, "0 9 * * 1-5");

    fireEvent.click(slot.getByRole("button", { name: "Use default" }));
    await flush();
    assert.deepEqual(patches.at(-1), { hourlyCron: DEFAULT_CRON.hourly });
    assert.equal(slot.queryByRole("button", { name: "Use default" }), null);
  } finally {
    slot.lifecycle.unmount();
  }
});

test("Escape puts the saved value back without saving", async () => {
  const { slot, patches, type } = mount("capture-runs");
  try {
    await flush();
    const field = slot.getByLabelText("Daily run cron expression") as HTMLInputElement;
    type(field, "nonsense");
    fireEvent.keyDown(field, { key: "Escape" });
    await flush();
    assert.equal(field.value, DEFAULT_CRON.daily);
    assert.equal(slot.queryByRole("alert"), null);
    assert.deepEqual(patches, []);
  } finally {
    slot.lifecycle.unmount();
  }
});

test("a schedule the server already holds as invalid says so", async () => {
  const { slot } = mount("capture-runs", { state: { weeklyCron: "61 * * * *", validation: { ...START.validation, cronErrors: { weekly: "minute 61 is out of range" } } } });
  try {
    await flush();
    assert.match(slot.getByRole("alert").textContent ?? "", /This schedule is not valid: minute 61 is out of range/);
  } finally {
    slot.lifecycle.unmount();
  }
});

test("the time zone validates inline, saves on blur and resets to server time", async () => {
  const { slot, patches, type } = mount("capture-runs");
  try {
    await flush();
    const zone = () => slot.getByLabelText("Time zone") as HTMLInputElement;
    type(zone(), "Mars/Olympus");
    fireEvent.blur(zone());
    await flush();
    assert.match(slot.getByRole("alert").textContent ?? "", /"Mars\/Olympus" is not an IANA time zone/);
    assert.deepEqual(patches, []);
    assert.equal(zone().value, "Mars/Olympus");

    type(zone(), "Europe/Paris");
    fireEvent.blur(zone());
    await flush();
    assert.deepEqual(patches, [{ timeZone: "Europe/Paris" }]);
    assert.equal(slot.queryByRole("alert"), null);

    fireEvent.click(slot.getByRole("button", { name: "Use server time" }));
    await flush();
    assert.deepEqual(patches.at(-1), { timeZone: "" });
    assert.equal(zone().value, "");
    assert.equal(slot.queryByRole("button", { name: "Use server time" }), null);
  } finally {
    slot.lifecycle.unmount();
  }
});

test("the reload notice shows only when a saved schedule differs from the loaded one", async () => {
  const { slot } = mount("capture-runs", {
    set: (patch, current) => ({ ...current, ...patch, reloadNeeded: { schedules: true, storeDir: false } }),
  });
  try {
    await flush();
    assert.doesNotMatch(text(slot), /Schedule changes take effect after reloading Pulse\./);
    fireEvent.click(slot.getByRole("switch", { name: "Weekly run" }));
    await flush();
    assert.ok(slot.getByText("Schedule changes take effect after reloading Pulse."));
  } finally {
    slot.lifecycle.unmount();
  }
});

test("a failed save says so and leaves the confirmed values on screen", async () => {
  const { slot } = mount("capture-runs", { set: () => { throw new Error("kv unavailable"); } });
  try {
    await flush();
    fireEvent.click(slot.getByRole("switch", { name: "Hourly run" }));
    await flush();
    assert.match(slot.getByRole("alert").textContent ?? "", /Settings were not saved: kv unavailable/);
    assert.equal(slot.getByRole("switch", { name: "Hourly run" }).getAttribute("aria-checked"), "true");
  } finally {
    slot.lifecycle.unmount();
  }
});

// ---- Sources and prompts ----

test("Source access is always visible; Save appears when dirty and Reset default when customized", async () => {
  const { slot, patches, type } = mount("sources-and-prompts");
  try {
    await flush();
    const area = () => slot.getByLabelText("Source access") as HTMLTextAreaElement;
    assert.equal(area().value, DEFAULT_SOURCES);
    assert.equal(area().rows, 3);
    assert.equal(slot.queryByRole("button", { name: "Save" }), null);
    assert.equal(slot.queryByRole("button", { name: "Reset default" }), null);

    type(area(), "Use the slack CLI.");
    await flush();
    assert.ok(slot.getByText("Unsaved changes"));
    fireEvent.blur(area());
    await flush();
    assert.deepEqual(patches, [], "a multiline field waits for Save");
    fireEvent.click(slot.getByRole("button", { name: "Save" }));
    await flush();
    assert.deepEqual(patches, [{ sources: "Use the slack CLI." }]);
    assert.equal(slot.queryByRole("button", { name: "Save" }), null);

    fireEvent.click(slot.getByRole("button", { name: "Reset default" }));
    await flush();
    assert.deepEqual(patches.at(-1), { sources: DEFAULT_SOURCES });
    assert.equal(area().value, DEFAULT_SOURCES);
    assert.equal(slot.queryByRole("button", { name: "Reset default" }), null);
  } finally {
    slot.lifecycle.unmount();
  }
});

test("Cancel drops a draft and shows the saved text again", async () => {
  const { slot, patches, type } = mount("sources-and-prompts");
  try {
    await flush();
    type(slot.getByLabelText("Source access"), "half a thought");
    fireEvent.click(slot.getByRole("button", { name: "Cancel" }));
    await flush();
    assert.equal((slot.getByLabelText("Source access") as HTMLTextAreaElement).value, DEFAULT_SOURCES);
    assert.deepEqual(patches, []);
  } finally {
    slot.lifecycle.unmount();
  }
});

test("House rules stay folded until Edit, then save, count their lines and clear", async () => {
  const { slot, patches, type } = mount("sources-and-prompts");
  try {
    await flush();
    assert.ok(slot.getByText("No custom rules"));
    const edit = slot.getByRole("button", { name: "Edit" });
    assert.equal(edit.getAttribute("aria-expanded"), "false");
    assert.equal(slot.queryByLabelText("House rules text"), null);

    fireEvent.click(edit);
    await flush();
    const area = () => slot.getByLabelText("House rules text") as HTMLTextAreaElement;
    assert.equal(area().rows, 4);
    assert.equal(area().placeholder, "Appended to every capture run prompt (for example, channels to ignore or a writing-style skill).");
    assert.equal(slot.getByRole("button", { name: "Done" }).getAttribute("aria-expanded"), "true");
    assert.equal(slot.queryByRole("button", { name: "Clear" }), null);

    type(area(), "Ignore #random.\n\nBe brief.");
    fireEvent.click(slot.getByRole("button", { name: "Save" }));
    await flush();
    assert.deepEqual(patches, [{ instructions: "Ignore #random.\n\nBe brief." }]);
    assert.ok(slot.getByText("2 lines configured"));

    // Folding keeps an unsaved edit, and says there is one.
    type(area(), "Ignore #random.");
    fireEvent.click(slot.getByRole("button", { name: "Done" }));
    await flush();
    assert.equal(slot.queryByLabelText("House rules text"), null);
    assert.ok(slot.getByText("Unsaved changes"));
    fireEvent.click(slot.getByRole("button", { name: "Edit" }));
    await flush();
    assert.equal(area().value, "Ignore #random.");
    fireEvent.click(slot.getByRole("button", { name: "Save" }));
    await flush();
    assert.ok(slot.getByText("1 line configured"));

    fireEvent.click(slot.getByRole("button", { name: "Clear" }));
    await flush();
    assert.deepEqual(patches.at(-1), { instructions: "" });
    assert.ok(slot.getByText("No custom rules"));
    assert.equal(area().value, "");
  } finally {
    slot.lifecycle.unmount();
  }
});

// ---- Advanced ----

test("Advanced is folded by default and says whether anything is customized", async () => {
  const plain = mount("advanced");
  try {
    await flush();
    const toggle = plain.slot.getByRole("button", { name: /Show advanced settings/ });
    assert.equal(toggle.getAttribute("aria-expanded"), "false");
    assert.match(toggle.textContent ?? "", /Defaults/);
    assert.equal(plain.slot.queryByLabelText("Sidebar section"), null);
    assert.equal(plain.slot.queryByLabelText("Store directory"), null);
  } finally {
    plain.slot.lifecycle.unmount();
  }
  const custom = mount("advanced", { state: { section: "Inbox", hourlyThread: "thr_h" } });
  try {
    await flush();
    assert.match(custom.slot.getByRole("button", { name: /Show advanced settings/ }).textContent ?? "", /2 custom/);
  } finally {
    custom.slot.lifecycle.unmount();
  }
  assert.equal(advancedOverrides(START), 0);
  assert.equal(advancedOverrides({ ...START, section: "", skillRules: "a | b | *", storeDir: "~/p", hourlyThread: "1", dailyThread: "2", weeklyThread: "3" }), 6);
});

test("opening Advanced shows the four controls, and each saves", async () => {
  const { slot, patches, type } = mount("advanced");
  try {
    await flush();
    fireEvent.click(slot.getByRole("button", { name: /Show advanced settings/ }));
    await flush();
    assert.equal(slot.getByRole("button", { name: /Hide advanced settings/ }).getAttribute("aria-expanded"), "true");

    const section = slot.getByLabelText("Sidebar section") as HTMLInputElement;
    assert.equal(section.value, "Pulse");
    assert.equal(section.placeholder, "None");
    type(section, "Inbox");
    fireEvent.blur(section);
    await flush();
    assert.deepEqual(patches.at(-1), { section: "Inbox" });

    const skills = slot.getByLabelText("Agent thread skills") as HTMLTextAreaElement;
    assert.equal(skills.rows, 3);
    assert.equal(skills.placeholder, "skill-name | why | regex");
    type(skills, "triage | sort it | *");
    fireEvent.click(slot.getByRole("button", { name: "Save" }));
    await flush();
    assert.deepEqual(patches.at(-1), { skillRules: "triage | sort it | *" });

    const store = slot.getByLabelText("Store directory") as HTMLInputElement;
    assert.equal(store.placeholder, "$PULSE_HOME or ~/.config/pulse");
    assert.ok(store.classList.contains("pulse-settings__input--mono"));
    type(store, "~/pulse-two");
    fireEvent.keyDown(store, { key: "Enter" });
    await flush();
    assert.deepEqual(patches.at(-1), { storeDir: "~/pulse-two" });

    for (const [label, key] of [["Hourly", "hourlyThread"], ["Daily", "dailyThread"], ["Weekly", "weeklyThread"]] as const) {
      const pin = slot.getByLabelText(label) as HTMLInputElement;
      assert.equal(pin.placeholder, "Auto-managed");
      type(pin, `thr_${key}`);
      fireEvent.blur(pin);
      await flush();
      assert.deepEqual(patches.at(-1), { [key]: `thr_${key}` });
    }
    assert.match(slot.getByRole("button", { name: /Hide advanced settings/ }).textContent ?? "", /6 custom/);
  } finally {
    slot.lifecycle.unmount();
  }
});

test("Advanced shows skill rule warnings, the store reload notice and a shared pin", async () => {
  const { slot } = mount("advanced", {
    state: {
      skillRules: "no pattern here", storeDir: "~/pulse-two", hourlyThread: "thr_same", weeklyThread: "thr_same",
      reloadNeeded: { schedules: false, storeDir: true },
      validation: { cronErrors: {}, sharedPins: { weekly: "hourly" }, skillRuleWarnings: ["skill rule ignored: no pattern here"] },
    },
  });
  try {
    await flush();
    assert.match(slot.getByRole("button", { name: /Show advanced settings/ }).textContent ?? "", /4 custom/);
    fireEvent.click(slot.getByRole("button", { name: /Show advanced settings/ }));
    await flush();
    assert.match(slot.getByRole("list", { name: "Skill rule warnings" }).textContent ?? "", /skill rule ignored: no pattern here/);
    assert.match(text(slot), /Reload Pulse to use this directory\. Until then Pulse keeps using \/home\/sam\/\.config\/pulse\./);
    assert.match(text(slot), /Weekly and Hourly share one thread ID\. Weekly runs use Pulse's own thread until you change it\./);
  } finally {
    slot.lifecycle.unmount();
  }
});

// ---- Realtime ----

test("a realtime refresh never replaces a field being edited, and still updates the others", async () => {
  const { slot, server, patches, type } = mount("advanced", { state: { section: "Inbox" } });
  try {
    await flush();
    fireEvent.click(slot.getByRole("button", { name: /Show advanced settings/ }));
    await flush();
    const section = () => slot.getByLabelText("Sidebar section") as HTMLInputElement;
    const store = () => slot.getByLabelText("Store directory") as HTMLInputElement;
    type(section(), "Half typ");

    // Another window (or the CLI) changes both settings while this one is mid-edit.
    server.current = { ...server.current, section: "Elsewhere", storeDir: "~/from-elsewhere" };
    await slot.behavior.emitRealtime("pulse-changed", {});
    await flush();
    assert.equal(section().value, "Half typ", "the draft survives the refresh");
    assert.equal(store().value, "~/from-elsewhere", "a field nobody is editing follows the server");
    assert.deepEqual(patches, []);

    type(section(), "Half typed, then finished");
    fireEvent.blur(section());
    await flush();
    assert.deepEqual(patches, [{ section: "Half typed, then finished" }]);
    assert.equal(section().value, "Half typed, then finished");
  } finally {
    slot.lifecycle.unmount();
  }
});

test("a multiline draft survives a realtime refresh until it is saved", async () => {
  const { slot, server, patches, type } = mount("sources-and-prompts");
  try {
    await flush();
    type(slot.getByLabelText("Source access"), "Use the slack CLI.");
    server.current = { ...server.current, sources: "Changed elsewhere.", instructions: "A rule." };
    await slot.behavior.emitRealtime("pulse-changed", {});
    await flush();
    assert.equal((slot.getByLabelText("Source access") as HTMLTextAreaElement).value, "Use the slack CLI.");
    assert.ok(slot.getByText("1 line configured"), "the row nobody is editing updated");
    fireEvent.click(slot.getByRole("button", { name: "Save" }));
    await flush();
    assert.deepEqual(patches, [{ sources: "Use the slack CLI." }]);
  } finally {
    slot.lifecycle.unmount();
  }
});

test("a load failure shows a status, and a later refresh recovers", async () => {
  let fail = true;
  const section = app.settingsSections.find((s) => s.id === "sources-and-prompts")!;
  const slot = renderSlot(section, {}, {
    rpc: { pulse_settings_get: () => { if (fail) throw new Error("server restarting"); return START; } },
  });
  try {
    await flush();
    assert.match(slot.getByRole("status").textContent ?? "", /Source settings could not be loaded: server restarting/);
    fail = false;
    await slot.behavior.emitRealtime("pulse-changed", {});
    await flush();
    assert.ok(slot.getByLabelText("Source access"));
  } finally {
    slot.lifecycle.unmount();
  }
});
