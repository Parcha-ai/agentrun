// A cut, failed or deferred pi.assistant row is left out of pi's next request, so it does not count as an answer to a
// computer note; the note still stands and is not said again on a further new computer.
import assert from "node:assert/strict";
import { describe, test } from "node:test";

const { SERVER_NOTE_LABEL } = await import("@parcha/agentrun-kernel/kernel/cap");
const { computerNoteRow, dueComputerNotes, piComputerNote } = await import("../dist/runner/loop/computer-notes.js");
const { KINDS } = await import("../dist/runner/journal-kinds.js");

const REPLACED = `${SERVER_NOTE_LABEL}this computer replaced an earlier one.`;
const SPEC = { computerNote: REPLACED };
const NOTE = { words: REPLACED };

const piAnswer = (stopReason) => ({
  kind: "pi.assistant",
  model: [{ role: "assistant", content: [], stopReason }],
});

const cliErrorRow = () => ({
  kind: "pi.assistant",
  model: [{ role: "assistant", content: [], provider: "claude", model: "claude", stopReason: "error", errorMessage: "failed" }],
});

describe("dueComputerNotes: unanswered pi.assistant stops", () => {
  for (const stopReason of ["aborted", "error", "deferred"]) {
    test(`the note, then a ${stopReason} answer, then a new computer: not said again`, () => {
      const entries = [piComputerNote(NOTE, 1), piAnswer(stopReason)];
      assert.deepEqual(dueComputerNotes(SPEC, entries), []);
    });
  }

  test("a note that the computer's programs were ended: its row is marked, so it is not read as a new computer", () => {
    const [note, ...more] = dueComputerNotes({ computerNote: REPLACED, computerQuiet: true }, []);
    assert.deepEqual([note, more], [{ words: REPLACED, quiet: true }, []]);
    assert.equal(computerNoteRow(note).data.quiet, true);
    assert.equal(computerNoteRow(NOTE).data.quiet, undefined);
  });

  test("the note (placed), then only a CLI error row, then a new computer: not said again", () => {
    const entries = [computerNoteRow(NOTE), cliErrorRow()];
    assert.deepEqual(dueComputerNotes(SPEC, entries), []);
  });

  test("the note, then a whole answer, then a new computer: said again", () => {
    const entries = [piComputerNote(NOTE, 1), piAnswer("stop")];
    assert.deepEqual(dueComputerNotes(SPEC, entries), [NOTE]);
  });

  test("the note, a whole answer, then a cut one, then a new computer: said again", () => {
    const entries = [piComputerNote(NOTE, 1), piAnswer("stop"), piAnswer("aborted")];
    assert.deepEqual(dueComputerNotes(SPEC, entries), [NOTE]);
  });

  test("the note (placed), a callStart row, then a CLI error row, then a new computer: said again", () => {
    const entries = [computerNoteRow(NOTE), { kind: KINDS.callStart, data: { callId: "c-1" } }, cliErrorRow()];
    assert.deepEqual(dueComputerNotes(SPEC, entries), [NOTE]);
  });

  test("a pi.assistant row with no message or no stopReason counts as an answer", () => {
    assert.deepEqual(dueComputerNotes(SPEC, [piComputerNote(NOTE, 1), { kind: "pi.assistant" }]), [NOTE]);
    assert.deepEqual(dueComputerNotes(SPEC, [piComputerNote(NOTE, 1), { kind: "pi.assistant", model: [] }]), [NOTE]);
    assert.deepEqual(dueComputerNotes(SPEC, [piComputerNote(NOTE, 1), { kind: "pi.assistant", model: [{ role: "assistant" }] }]), [NOTE]);
  });
});
