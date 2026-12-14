# Changelog

Notable changes to Pulse, newest first. Source releases are tagged `vX.Y.Z`.

## 0.1.34

### Changed

- **Capture runs** places the Hourly, Daily and Weekly run switches first, keeps each schedule visible when off (`Off · …`), shows a note when all automatic runs are off, and clarifies that **Time zone** applies to prompt dates while schedules use server time.
- **General** adds a **Refresh projects** action when bb's project list is unavailable and guides first-time setup to reload Pulse after picking a project.
- **Sources and prompts** and **Advanced** protect unsaved drafts: **Restore default** and **Clear** stage a preview draft until **Save**, slow saves no longer wipe typing made after submission, Escape cancels multiline drafts (respecting IME composition), and folding **Advanced** preserves unsaved skill rules and reload notices.
- Settings cards adapt to pane width with CSS container queries (`@container`), improve off-state switch contrast, tighten section descriptions and accessibility attributes, and drop the unused `task-settings.css` stylesheet.

## 0.1.33

### Changed

- **Project** and **First name** moved from bb's native Configuration card to a new **General** section, the first of five. Pulse now declares no native setting, so every card on its settings page has the same background and border. Project is a dropdown of bb's projects; a saved project that bb does not list stays selected.
- Saved values move on their own, from any earlier version. On the first load, Pulse copies the native project and first name into the `pulseSettings` kv row (and, from 0.1.31 or earlier, the other thirteen settings in the same load). A value already in the row is kept. On that load the old fields still show in Configuration, marked as moved; the card goes away on the next load.
- `bb plugin config pulse` has no keys after the move. Read and change every setting with `pulse_settings_get` and `pulse_settings_set`, which now also carry `project`, `userName` and the project list.

### Removed

- Custom cron schedules. **Hourly run**, **Daily run** and **Weekly run** are switches on built-in schedules (every 2 hours from 8 AM to 6 PM on weekdays; weekdays at 4:30 PM; Fridays at 3:00 PM; server time). The settings `hourlyCron`, `dailyCron` and `weeklyCron` became `hourlyEnabled`, `dailyEnabled` and `weeklyEnabled`. A saved cron, default or custom, becomes "on" with the built-in schedule; an empty one stays "off". `validation.cronErrors` is gone from the settings RPCs.

## 0.1.32

### Changed

- Settings are grouped. The native Configuration card keeps **Project** and **First name**; the other thirteen settings moved to four sections: **Capture runs** (model, permission mode, a switch per run that reveals its cron field, time zone), **Sources and prompts** (source access, house rules behind Edit), **Task integration**, and **Advanced** (sidebar section, agent thread skills, store directory, pinned run threads; folded, with a count of customized settings).
- Saved values move on their own. The first load after the upgrade copies the thirteen native values into the `pulseSettings` plugin kv row; later loads declare only the two native fields. On that first load the old fields still show in Configuration, marked as moved, and go away on the next load.
- New RPCs `pulse_settings_get` and `pulse_settings_set` read and patch those settings, with inline validation (cron, time zone, skill rules, shared pinned threads) and a notice when a change needs `bb plugin reload`. `pulse_model_get` and `pulse_model_set` are unchanged.

## 0.1.31

### Fixed

- Skill rules split only on the first two `|`, so regex alternations (e.g. `foo|bar`, `(a|b)`) no longer truncate or fail to compile.
- Log and recover from store errors in `action-reconcile` and `settle()`, remove the sleep timer's `AbortSignal` listener when it fires, and handle `FSWatcher` errors.
- Rotate unpinned capture run threads when the capture provider changes, and omit incompatible `model`/`reasoningLevel` when reusing a thread on another provider.
- Serialize overlapping `startRun` calls per schedule, disable per-run `Run` buttons while a manual start is in flight, and stop the `Updating…` spinner when a run skips, waits, or records a failure.
- Navigate linked tasks with `pushState` + `popstate` instead of reloading the BB window.
- Fix panel lifecycle and UI bugs: clear recovered snapshot fetch errors without wiping action errors, keep the snapshot returned by unmount `pulse_seen`, cancel refetch/retry timers and close `TaskDialog` on unmount, portal `TaskDialog` and Keyboard shortcuts onto `document.body`, look past source filters for `N ready to review`, guard `clearFyis` Undo and overlapping optimistic overlays, ignore unrelated scrolls and clamp width in `HeaderPopover`, prevent clicks/text selection inside expanded details from collapsing cards, clear stale Quick Actions recommendations on reopen, flip bottom-edge item menus upward at full opacity, style the `Disable Task integration` button, prevent orphan line wraps in Run/Snooze menus, focus the Keyboard shortcuts dialog instead of refocusing `More`, and preserve BB's `page-header` container name and split-pane `Close pane` button.

## 0.1.30

- Deduplicate scheduled runs and startup catch-up so BB 0.51 overdue schedule firing does not race or run the same tick twice.
- Yield overdue Hourly runs while a Daily or Weekly run is already in flight.

## 0.1.29

- Copy custom legacy model settings to the picker on first start. Keep any saved picker selection.

## 0.1.28 (2026-11-19)

### Added

- A **Capture run model** settings section with the native provider and model picker. It stores the provider, model and reasoning level, with a "Use thread default" reset.

### Changed

- Pulse builds on Plugin SDK 0.6.132 and needs BB 0.49 or newer. The source repository continues to use `tsc` for typechecking.
- The Jev contract copy has no pinned default model. Jev chooses the model.
- Pulse drops stranded queued messages and pending retries in parallel. The reconcile pass checks running action threads in parallel.
- The Tasks settings section pauses its 30-second refresh while the page is hidden. It refreshes and resumes when the page is visible again.

### Fixed

- The quick menu and task dialog effects list all their dependencies. The task search effect no longer reads a ref in its cleanup.
- The snooze `until` input uses `z.iso.datetime()`.
