# Changelog

Notable changes to Pulse, newest first. Source releases are tagged `vX.Y.Z`.

## Unreleased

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
