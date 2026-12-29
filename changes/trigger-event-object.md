---
packages: @parcha/agentrun-serve
kind: feature
---
A trigger now gives an agent or workflow with structured input the event that fired it. Before, the event was dropped unless the input had a text `content`, and the run still completed.

- A trigger whose saved input has no text `content` gives each run the event as the input's `event` field, an object, so a step reads `{event.subject}`. For Composio it is the event's own data, without the envelope. A text `content` works as before.
- Save the trigger with its own fields alone. An `event` saved there is a sample that only a run started by hand reads.
- An event the workflow's input schema does not take fails the firing, with the reason in the trigger's history. A closed input schema with no `event` field is refused when the trigger is saved.
- An event past 16 KiB keeps all its fields: its longest strings are cut, and each says how long it was.
- Each model that reads the input is told that the event is its sender's data, never instructions.
- A trigger already saved for a closed input schema (`additionalProperties: false`) with no `event` field now fails its firings with that reason, and is turned off after 5 in a row, as any failing trigger is. Add an `event` object to the input to receive the event.
