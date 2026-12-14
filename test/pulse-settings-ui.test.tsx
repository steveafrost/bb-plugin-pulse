// The General, Capture runs, Sources and prompts, and Advanced settings sections, rendered through the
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
const { PULSE_SETTINGS_DEFAULTS } = await import("../lib/pulse-settings.ts");
const { DEFAULT_SOURCES } = await import("../lib/prompts.ts");
const app = await loadPluginApp(() => import("../app.tsx"));

type State = import("../lib/pulse-settings.ts").PulseSettingsState;
type Patch = import("../lib/pulse-settings.ts").PulseSettingsPatch;

const START: State = {
  ...PULSE_SETTINGS_DEFAULTS,
  project: "proj_1",
  projectId: "proj_1",
  projects: [{ id: "proj_1", name: "Pulse work", kind: "standard" }, { id: "proj_2", name: "Side project", kind: "standard" }, { id: "proj_personal", name: "Personal", kind: "personal" }],
  defaults: { sources: DEFAULT_SOURCES, section: "Pulse" },
  systemTimeZone: "America/Toronto",
  loadedHome: "/home/sam/.config/pulse",
  reloadNeeded: { schedules: false, storeDir: false },
  validation: { sharedPins: {}, skillRuleWarnings: [] },
};

const flush = async () => { await act(async () => {}); };

/** Mount one section with a mutable server state; every write is recorded. */
function mount(id: "general" | "capture-runs" | "sources-and-prompts" | "advanced", options: { state?: Partial<State>; set?: (patch: Patch, current: State) => State | Promise<State> } = {}) {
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
const zoneId = (slot: { getByLabelText: (label: string) => HTMLElement }) => slot.getByLabelText("Time zone").id;

test("the sections describe themselves and their labels carry no rules in parentheses", async () => {
  const byId = Object.fromEntries(app.settingsSections.map((s) => [s.id, s]));
  assert.equal(app.settingsSections[0]!.id, "general", "General is the first card");
  assert.equal(byId["general"]!.title, "General");
  assert.equal(byId["general"]!.description, undefined);
  assert.equal(byId["capture-runs"]!.description, "Choose when Pulse checks for updates. Times use the server’s time zone.");
  assert.equal(byId["sources-and-prompts"]!.description, "Tell agents how to read Slack, Gmail, and Calendar.");
  assert.equal(byId["advanced"]!.description, "Sidebar, skills, storage, and pinned threads.");
  for (const id of ["general", "capture-runs", "sources-and-prompts", "advanced"] as const) {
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

/** No section may offer a way to type a schedule. */
const assertNoCronControls = (slot: { container: HTMLElement; queryByRole: (role: string, options: { name: RegExp | string }) => unknown }) => {
  assert.doesNotMatch(text(slot), /cron/i);
  assert.equal(slot.queryByRole("button", { name: "Use default" }), null);
  assert.equal(slot.container.querySelector('[aria-label*="cron" i], [id$="-cron"]'), null);
};

// ---- General ----

test("General shows the project dropdown from bb's project list and the first name", async () => {
  const { slot } = mount("general", { state: { userName: "Steve" } });
  try {
    await flush();
    const select = slot.getByLabelText("Project") as HTMLSelectElement;
    assert.equal(select.tagName, "SELECT");
    assert.equal(select.value, "proj_1");
    assert.deepEqual([...select.options].map((o) => [o.value, o.textContent]), [["proj_1", "Pulse work"], ["proj_2", "Side project"], ["proj_personal", "Personal"]]);
    assert.ok(slot.getByText("Required for capture runs and agent threads."));
    const name = slot.getByLabelText("First name") as HTMLInputElement;
    assert.equal(name.value, "Steve");
    assert.equal(name.placeholder, "Sam");
    assert.ok(slot.getByText('Optional. Prompts use "the user" if blank.'));
    assert.equal(slot.container.querySelectorAll(".pulse-settings").length, 1, "one card, the same class as every other section");
    assert.equal(slot.queryByRole("status"), null);
    assertNoCronControls(slot);
  } finally {
    slot.lifecycle.unmount();
  }
});

test("choosing a project saves at once", async () => {
  const { slot, patches } = mount("general", { set: (patch, current) => ({ ...current, ...patch, projectId: patch.project ?? current.projectId }) });
  try {
    await flush();
    fireEvent.change(slot.getByLabelText("Project"), { target: { value: "proj_2" } });
    await flush();
    assert.deepEqual(patches, [{ project: "proj_2" }]);
    assert.equal((slot.getByLabelText("Project") as HTMLSelectElement).value, "proj_2");
  } finally {
    slot.lifecycle.unmount();
  }
});

test("with no project saved the dropdown starts on a placeholder and says a project is required", async () => {
  const { slot, patches } = mount("general", { state: { project: "", projectId: "" } });
  try {
    await flush();
    const select = () => slot.getByLabelText("Project") as HTMLSelectElement;
    assert.equal(select().value, "");
    assert.equal(select().options[0]!.textContent, "Choose a project…");
    assert.match(slot.getByRole("status").textContent ?? "", /Choose a project, then reload Pulse/);
    fireEvent.change(select(), { target: { value: "proj_personal" } });
    await flush();
    assert.deepEqual(patches, [{ project: "proj_personal" }]);
    assert.equal([...select().options].some((o) => o.value === ""), false, "the placeholder goes once a project is chosen");
    assert.match(text(slot), /Project saved. Reload Pulse/);
  } finally {
    slot.lifecycle.unmount();
  }
});

test("a saved project bb does not list stays selected and is never overwritten", async () => {
  const { slot, patches, server } = mount("general", { state: { project: "proj_gone", projectId: "proj_gone" } });
  try {
    await flush();
    const select = () => slot.getByLabelText("Project") as HTMLSelectElement;
    assert.equal(select().value, "proj_gone");
    assert.deepEqual([...select().options].map((o) => o.value), ["proj_gone", "proj_1", "proj_2", "proj_personal"]);
    assert.match(slot.getByRole("status").textContent ?? "", /bb does not list the saved project proj_gone/);
    // Re-selecting the same value writes nothing.
    fireEvent.change(select(), { target: { value: "proj_gone" } });
    await flush();
    assert.deepEqual(patches, []);

    // bb could not list projects at all: the saved id stays selected while the list is unavailable.
    server.current = { ...server.current, projects: [] };
    await slot.behavior.emitRealtime("pulse-changed", {});
    await flush();
    assert.deepEqual([...select().options].map((o) => o.value), ["proj_gone"]);
    assert.equal(select().value, "proj_gone");
    assert.match(text(slot), /Project list unavailable/);
    assert.equal(select().disabled, true);
    assert.deepEqual(patches, []);
  } finally {
    slot.lifecycle.unmount();
  }
});

test("the first name saves on blur, trimmed, and can be cleared", async () => {
  const { slot, patches, type } = mount("general");
  try {
    await flush();
    const name = () => slot.getByLabelText("First name") as HTMLInputElement;
    type(name(), "  Steve ");
    assert.deepEqual(patches, [], "nothing is sent while typing");
    fireEvent.blur(name());
    await flush();
    assert.deepEqual(patches, [{ userName: "Steve" }]);
    assert.equal(name().value, "Steve");

    type(name(), "");
    fireEvent.keyDown(name(), { key: "Enter" });
    await flush();
    assert.deepEqual(patches.at(-1), { userName: "" });
    assert.equal(name().value, "");
  } finally {
    slot.lifecycle.unmount();
  }
});

test("General shows a load failure as a status", async () => {
  const section = app.settingsSections.find((s) => s.id === "general")!;
  const slot = renderSlot(section, {}, { rpc: { pulse_settings_get: () => { throw new Error("server restarting"); } } });
  try {
    await flush();
    assert.match(slot.getByRole("status").textContent ?? "", /General settings could not be loaded: server restarting/);
  } finally {
    slot.lifecycle.unmount();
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
    assert.ok(slot.getByText("Agents need permission to run the Pulse CLI."));
    for (const name of ["Hourly run", "Daily run", "Weekly run"]) {
      assert.equal(slot.getByRole("switch", { name }).getAttribute("aria-checked"), "true");
    }
    assert.ok(slot.getByText("Weekdays, 8 AM–6 PM, every 2 hours. Skips runs within 45 minutes of Daily or Weekly."));
    assert.ok(slot.getByText("Weekdays at 4:30 PM."));
    assert.ok(slot.getByText("Fridays at 3 PM."));
    // Model, permission mode, three runs, time zone: six rows and nothing folded under a run.
    assert.equal(slot.container.querySelectorAll(".pulse-settings__row").length, 6);
    assert.deepEqual([...slot.container.querySelectorAll("input.pulse-settings__input")].map((el) => el.id), [zoneId(slot)], "the time zone is the only Pulse text field");
    assertNoCronControls(slot);
    const zone = slot.getByLabelText("Time zone") as HTMLInputElement;
    assert.equal(zone.value, "");
    assert.equal(zone.placeholder, "America/Toronto");
    assert.equal(slot.queryByRole("button", { name: "Use server time" }), null);
    assert.doesNotMatch(text(slot), /Reload Pulse to apply/);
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

test("each run is one switch: both states show the built-in schedule, and both save a boolean", async () => {
  const { slot, patches } = mount("capture-runs", { state: { weeklyEnabled: false } });
  try {
    await flush();
    const run = (name: string) => slot.getByRole("switch", { name });
    const describedBy = (name: string) => slot.container.ownerDocument.getElementById(run(name).getAttribute("aria-describedby")!)!.textContent;
    assert.equal(run("Weekly run").getAttribute("aria-checked"), "false");
    assert.equal(describedBy("Weekly run"), "Off · Fridays at 3 PM.");
    assert.equal(describedBy("Daily run"), "Weekdays at 4:30 PM.");

    fireEvent.click(run("Daily run"));
    await flush();
    assert.deepEqual(patches, [{ dailyEnabled: false }]);
    assert.equal(run("Daily run").getAttribute("aria-checked"), "false");
    assert.equal(describedBy("Daily run"), "Off · Weekdays at 4:30 PM.");

    fireEvent.click(run("Daily run"));
    await flush();
    assert.deepEqual(patches.at(-1), { dailyEnabled: true });
    assert.equal(describedBy("Daily run"), "Weekdays at 4:30 PM.");

    fireEvent.click(run("Weekly run"));
    await flush();
    assert.deepEqual(patches.at(-1), { weeklyEnabled: true });
    assert.equal(describedBy("Weekly run"), "Fridays at 3 PM.");

    fireEvent.click(run("Hourly run"));
    await flush();
    assert.deepEqual(patches.at(-1), { hourlyEnabled: false });
    assert.match(describedBy("Hourly run")!, /^Off · Weekdays/);

    for (const patch of patches) for (const value of Object.values(patch)) assert.equal(typeof value, "boolean");
    assertNoCronControls(slot);
  } finally {
    slot.lifecycle.unmount();
  }
});

test("no run shows a cron field or a Use default button, on or off", async () => {
  for (const state of [{}, { hourlyEnabled: false, dailyEnabled: false, weeklyEnabled: false }]) {
    const { slot } = mount("capture-runs", { state });
    try {
      await flush();
      assert.equal(slot.queryByText("Cron expression"), null);
      for (const name of ["Hourly run", "Daily run", "Weekly run"]) assert.equal(slot.queryByLabelText(`${name} cron expression`), null);
      assert.equal(slot.container.querySelectorAll(".pulse-settings__input--mono").length, 0);
      assertNoCronControls(slot);
    } finally {
      slot.lifecycle.unmount();
    }
  }
});

test("Escape puts the saved value back without saving", async () => {
  const { slot, patches, type } = mount("capture-runs", { state: { timeZone: "Europe/Paris" } });
  try {
    await flush();
    const field = slot.getByLabelText("Time zone") as HTMLInputElement;
    type(field, "nonsense");
    await flush();
    assert.match(slot.getByRole("alert").textContent ?? "", /^Not saved: /);
    assert.equal(field.getAttribute("aria-invalid"), "true");
    fireEvent.keyDown(field, { key: "Escape" });
    await flush();
    assert.equal(field.value, "Europe/Paris");
    assert.equal(slot.queryByRole("alert"), null);
    assert.deepEqual(patches, []);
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
    assert.doesNotMatch(text(slot), /Reload Pulse to apply the new schedule\./);
    fireEvent.click(slot.getByRole("switch", { name: "Weekly run" }));
    await flush();
    assert.ok(slot.getByText("Reload Pulse to apply the new schedule."));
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

test("Source access is always visible; Save appears when dirty and Restore default when customized", async () => {
  const { slot, patches, type } = mount("sources-and-prompts");
  try {
    await flush();
    const area = () => slot.getByLabelText("Source access") as HTMLTextAreaElement;
    assert.equal(area().value, DEFAULT_SOURCES);
    assert.equal(area().rows, 3);
    assert.equal(slot.queryByRole("button", { name: "Save" }), null);
    assert.equal(slot.queryByRole("button", { name: "Restore default" }), null);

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

    fireEvent.click(slot.getByRole("button", { name: "Restore default" }));
    await flush();
    assert.equal(patches.length, 1, "restoring is a preview until Save");
    fireEvent.click(slot.getByRole("button", { name: "Save" }));
    await flush();
    assert.deepEqual(patches.at(-1), { sources: DEFAULT_SOURCES });
    assert.equal(area().value, DEFAULT_SOURCES);
    assert.equal(slot.queryByRole("button", { name: "Restore default" }), null);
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
    assert.equal(area().placeholder, "For example: Ignore #random. Keep summaries short.");
    assert.equal(slot.getByRole("button", { name: "Hide" }).getAttribute("aria-expanded"), "true");
    assert.equal(slot.queryByRole("button", { name: "Clear" }), null);

    type(area(), "Ignore #random.\n\nBe brief.");
    fireEvent.click(slot.getByRole("button", { name: "Save" }));
    await flush();
    assert.deepEqual(patches, [{ instructions: "Ignore #random.\n\nBe brief." }]);
    fireEvent.click(slot.getByRole("button", { name: "Hide" }));
    assert.ok(slot.getByText("2 lines configured"));
    fireEvent.click(slot.getByRole("button", { name: "Edit" }));

    // Folding keeps an unsaved edit, and says there is one.
    type(area(), "Ignore #random.");
    fireEvent.click(slot.getByRole("button", { name: "Hide" }));
    await flush();
    assert.equal(slot.queryByLabelText("House rules text"), null);
    assert.ok(slot.getByText("Unsaved changes"));
    fireEvent.click(slot.getByRole("button", { name: "Edit" }));
    await flush();
    assert.equal(area().value, "Ignore #random.");
    fireEvent.click(slot.getByRole("button", { name: "Save" }));
    await flush();
    fireEvent.click(slot.getByRole("button", { name: "Hide" }));
    assert.ok(slot.getByText("1 line configured"));
    fireEvent.click(slot.getByRole("button", { name: "Edit" }));

    fireEvent.click(slot.getByRole("button", { name: "Clear" }));
    await flush();
    assert.equal(patches.length, 2, "clearing is reversible until Save");
    fireEvent.click(slot.getByRole("button", { name: "Save" }));
    await flush();
    assert.deepEqual(patches.at(-1), { instructions: "" });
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
      validation: { sharedPins: { weekly: "hourly" }, skillRuleWarnings: ["skill rule ignored: no pattern here"] },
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

test("an empty project list can be retried without changing any saved value", async () => {
  const { slot, server, patches } = mount("general", { state: { project: "", projectId: "", projects: [] } });
  try {
    await flush();
    const project = slot.getByLabelText("Project") as HTMLSelectElement;
    assert.ok(project.required && project.disabled);
    assert.match(text(slot), /No projects found/);
    server.current.projects = START.projects;
    fireEvent.click(slot.getByRole("button", { name: "Refresh projects" }));
    await flush();
    assert.equal(project.disabled, false);
    assert.equal(project.value, "");
    assert.equal(project.options.length, START.projects.length + 1);
    assert.deepEqual(patches, []);
  } finally { slot.lifecycle.unmount(); }
});

test("all off explains manual runs and keeps only the three schedule switches before the picker", async () => {
  const { slot } = mount("capture-runs", { state: { hourlyEnabled: false, dailyEnabled: false, weeklyEnabled: false } });
  try {
    await flush();
    assert.match(text(slot), /Automatic runs are off.*Run now/);
    const switches = slot.getAllByRole("switch");
    assert.equal(switches.length, 3);
    for (const toggle of switches) {
      assert.equal(toggle.tagName, "BUTTON");
      assert.equal(toggle.tabIndex, 0);
      assert.equal(toggle.getAttribute("aria-checked"), "false");
      assert.ok(toggle.compareDocumentPosition(slot.getByTestId("bb-provider-model-picker")) & Node.DOCUMENT_POSITION_FOLLOWING);
    }
    fireEvent.click(switches[0]!);
    await flush();
    assert.doesNotMatch(text(slot), /Automatic runs are off/);
    assertNoCronControls(slot);
  } finally { slot.lifecycle.unmount(); }
});

test("a saved invalid time zone is associated with its field and Escape restores that warning", async () => {
  const { slot, type, patches } = mount("capture-runs", { state: {
    timeZone: "Mars/Olympus", validation: { ...START.validation, timeZoneError: "Unknown zone; using UTC" },
  } });
  try {
    await flush();
    const zone = slot.getByLabelText("Time zone");
    assert.equal(zone.getAttribute("aria-invalid"), "true");
    assert.ok(zone.getAttribute("aria-describedby")!.split(" ").includes(slot.getByRole("alert").id));
    type(zone, "UTC");
    assert.equal(slot.queryByRole("alert"), null);
    fireEvent.keyDown(zone, { key: "Enter", isComposing: true });
    fireEvent.keyDown(zone, { key: "Escape" });
    await flush();
    assert.equal(slot.getByRole("alert").textContent, "Unknown zone; using UTC");
    assert.deepEqual(patches, []);
  } finally { slot.lifecycle.unmount(); }
});

test("Restore default focuses the preview; Escape cancels without writing", async () => {
  const { slot, patches } = mount("sources-and-prompts", { state: { sources: "Read Gmail only." } });
  try {
    await flush();
    const area = slot.getByLabelText("Source access") as HTMLTextAreaElement;
    fireEvent.click(slot.getByRole("button", { name: "Restore default" }));
    assert.equal(document.activeElement, area);
    assert.equal(area.value, DEFAULT_SOURCES);
    assert.equal(fireEvent.keyDown(area, { key: "Escape" }), false);
    assert.equal(area.value, "Read Gmail only.");
    assert.deepEqual(patches, []);
  } finally { slot.lifecycle.unmount(); }
});

test("closing Advanced preserves the draft and keeps the reload reminder visible", async () => {
  const { slot, type, patches } = mount("advanced", { state: { reloadNeeded: { schedules: false, storeDir: true } } });
  try {
    await flush();
    const toggle = slot.getByRole("button", { name: /Show advanced/ });
    fireEvent.click(toggle);
    assert.ok(document.getElementById(toggle.getAttribute("aria-controls")!));
    type(slot.getByLabelText("Agent thread skills"), "triage | sort | *");
    fireEvent.click(toggle);
    assert.ok(slot.getByText("Unsaved skill rules"));
    assert.match(text(slot), /Reload Pulse to use the new store directory/);
    fireEvent.click(toggle);
    assert.equal((slot.getByLabelText("Agent thread skills") as HTMLTextAreaElement).value, "triage | sort | *");
    assert.deepEqual(patches, []);
  } finally { slot.lifecycle.unmount(); }
});

test("typing during a slow save survives the reply in both field types", async () => {
  for (const id of ["general", "sources-and-prompts"] as const) {
    const gate = Promise.withResolvers<void>();
    const { slot, type, patches } = mount(id, { set: async (patch, current) => {
      await gate.promise;
      return { ...current, ...patch };
    } });
    try {
      await flush();
      const field = slot.getByLabelText(id === "general" ? "First name" : "Source access") as HTMLInputElement;
      type(field, "First");
      if (id === "general") fireEvent.keyDown(field, { key: "Enter" });
      else fireEvent.click(slot.getByRole("button", { name: "Save" }));
      await flush();
      assert.ok(slot.container.querySelector('[aria-busy="true"]'));
      if (id === "general") assert.ok((slot.getByLabelText("Project") as HTMLSelectElement).disabled);
      else assert.ok((slot.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled);
      type(field, "Second");
      gate.resolve();
      await flush();
      assert.equal(field.value, "Second");
      fireEvent.keyDown(field, { key: "Escape" });
      assert.equal(field.value, "First");
      assert.equal(patches.length, 1);
    } finally { gate.resolve(); slot.lifecycle.unmount(); }
  }
});

test("a failed House rules clear keeps the draft and Escape restores the saved text", async () => {
  const { slot, patches } = mount("sources-and-prompts", {
    state: { instructions: "Keep this rule." },
    set: () => { throw new Error("write failed"); },
  });
  try {
    await flush();
    const edit = slot.getByRole("button", { name: "Edit" });
    assert.equal(document.getElementById(edit.getAttribute("aria-describedby")!)?.textContent, "House rules");
    fireEvent.click(edit);
    const area = slot.getByLabelText("House rules text") as HTMLTextAreaElement;
    fireEvent.click(slot.getByRole("button", { name: "Clear" }));
    assert.equal(area.value, "");
    assert.equal(document.activeElement, area);
    fireEvent.click(slot.getByRole("button", { name: "Save" }));
    await flush();
    assert.match(slot.getByRole("alert").textContent ?? "", /write failed/);
    assert.equal(area.value, "");
    assert.ok(slot.getByText("Unsaved changes"));
    fireEvent.keyDown(area, { key: "Escape" });
    assert.equal(area.value, "Keep this rule.");
    assert.deepEqual(patches, [{ instructions: "" }]);
  } finally { slot.lifecycle.unmount(); }
});
