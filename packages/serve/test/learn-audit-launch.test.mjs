// Which served runs a shadow audit can run again (learn/audit.ts auditableLaunch): one whose whole context is its recorded
// input. A run over the API; or one a schedule or a plain webhook started, whose input carries the trigger's message, its
// payload and the previous result. Never one handed files, nor one whose trigger gives the run more than its input:
// GitHub's checkout, an email's thread (its tools read that thread alone), a webhook conversation's later events. The
// trigger's kind is the one the run's own launch reads back (run-launch.ts keepInputOrigin), the label every trigger
// context keys off (the checkout, the thread scope).
import assert from "node:assert/strict";
import { test } from "node:test";

const { auditableLaunch } = await import("../dist/learn/audit.js");

const trigger = { id: "trigger-1", firing_key: "firing-1" };
const origin = (source, extra = {}) => ({ kind: "trigger", trigger_id: trigger.id, source, owner: source === "schedule", ...extra });
const fired = (source, extra = {}) => ({ trigger, inputOrigin: origin(source), ...extra });

test("a run over the API, a schedule's and a plain webhook's are auditable", () => {
  assert.equal(auditableLaunch({}), true, "over the API");
  assert.equal(auditableLaunch(fired("schedule")), true, "a schedule's");
  assert.equal(auditableLaunch(fired("webhook")), true, "a webhook's");
  assert.equal(auditableLaunch(fired("webhook", { trigger: { ...trigger, attrs: { event: "lead.created" } } })), true, "a webhook's, with its event's attrs");
});

test("a trigger that gives its run more than its input is not: GitHub's checkout, an email's thread, the other sources", () => {
  for (const source of ["github", "email", "composio", "feed", "slack"]) assert.equal(auditableLaunch(fired(source)), false, source);
});

test("a webhook conversation's run is not: its later events reach the run as messages", () => {
  assert.equal(auditableLaunch(fired("webhook", { trigger: { ...trigger, attrs: { conversation: "team:channel:1" } } })), false);
});

test("an origin that is not the run's own trigger's is never read as a schedule's or a webhook's", () => {
  assert.equal(auditableLaunch({ trigger, inputOrigin: origin("schedule", { trigger_id: "another" }) }), false, "another trigger's origin");
  assert.equal(auditableLaunch({ trigger }), false, "a trigger with no origin");
  assert.equal(auditableLaunch({ inputOrigin: origin("schedule") }), false, "an origin with no trigger");
});

test("a run handed files is not, whatever started it", () => {
  assert.equal(auditableLaunch({ files: ["file-1"] }), false, "over the API");
  assert.equal(auditableLaunch(fired("schedule", { files: ["file-1"] })), false, "a schedule's");
  assert.equal(auditableLaunch({ files: [] }), true, "an empty list is none");
});
