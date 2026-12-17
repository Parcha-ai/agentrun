---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel
kind: fix
---
Protected runs now count journal bookings and price increases that arrived after the last usage reading. A stale reading returns HTTP 503 with a one-second retry delay before any model request is sent. After three consecutive stale readings the runner pauses. Send a message once usage is current to continue.

A computer or browser time booking in a paid session stops the journal match. Admission can count that time and later bookings twice and refuse a request early. This does not change billed usage.
