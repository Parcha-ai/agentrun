---
packages: @parcha/agentrun-serve
kind: fix
---
A run's served error, a streaming text block, and a graph or Timeline text stored cut no longer show the start of a long held value written percent-encoded. The redactor finds a held value in every spelling it knows, percent-encoded among them, but the readers that redact only a head of a long text read room for six characters of text per character of the value. A character outside ASCII percent-encoded is nine (three UTF-8 bytes, each `%XX`), so a held value of about 700 such characters or more could run past that room and its start was shown. The room is now nine characters per character, set in one place (`held-form.ts`) for every reader.
