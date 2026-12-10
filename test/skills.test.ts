// Skill rules: `name | why | regex`. Only the first two `|` separate fields.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSkillRules } from "../lib/skills.ts";
import type { PulseItem } from "../types";

const item = (kind = "reply") => ({ id: "slack:1", source: "slack", kind, title: "t" }) as unknown as PulseItem;
const matches = (text: string, line: string, kind?: string) => parseSkillRules(line)[0]!.match(item(kind), text);

test("an ungrouped alternation keeps every branch of the regex", () => {
  const line = "delta-pr | PR work | shop/world|delta|meteorite";
  const [rule] = parseSkillRules(line);
  assert.equal(rule!.name, "delta-pr");
  assert.equal(rule!.why, "PR work");
  for (const text of ["a shop/world change", "on Delta now", "an old Meteorite PR"]) assert.equal(matches(text, line), true, text);
  assert.equal(matches("a calendar invite", line), false);
});

test("a grouped alternation keeps every branch of the regex", () => {
  const line = "delta-pr | PR work | (the )?pr|open (a )?pr";
  assert.equal(matches("open a pr for this", line), true);
  assert.equal(matches("review the PR", line), true);
  assert.equal(matches("lunch on Friday", line), false);
});

test("a `*` rule matches every item that is not an FYI", () => {
  const line = "triage | always | *";
  assert.equal(matches("anything", line, "reply"), true);
  assert.equal(matches("anything", line, "fyi"), false);
});

test("an invalid regex is skipped with a warning", () => {
  const warns: string[] = [];
  const rules = parseSkillRules("bad | why | (unclosed\ngood | why | ok", (m) => warns.push(m));
  assert.deepEqual(rules.map((r) => r.name), ["good"]);
  assert.equal(warns.length, 1);
  assert.match(warns[0]!, /bad regex/);
});

test("comments and blank lines are ignored without a warning", () => {
  const warns: string[] = [];
  const rules = parseSkillRules("# a comment\n\n   \n  # indented comment\nvault | docs | vault\n", (m) => warns.push(m));
  assert.deepEqual(rules.map((r) => r.name), ["vault"]);
  assert.deepEqual(warns, []);
});

test("malformed lines are skipped with a warning", () => {
  const warns: string[] = [];
  const rules = parseSkillRules(["only-a-name", "name | why-but-no-regex", "name | why |   ", "bad name | why | x", " | why | x"].join("\n"), (m) => warns.push(m));
  assert.deepEqual(rules, []);
  assert.equal(warns.length, 5);
  for (const w of warns) assert.match(w, /skill rule ignored/);
});

test("an empty why is kept as an empty string", () => {
  const [rule] = parseSkillRules("vault || vault|intranet");
  assert.equal(rule!.why, "");
  assert.equal(rule!.match(item(), "the intranet page"), true);
});
