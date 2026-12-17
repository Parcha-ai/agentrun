---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: fix
---
A run whose computer's spec its provider refuses before any call to the vendor now fails in words that say what to change, and is never started again on a new machine. This covers labels that pack past what the vendor keeps (Modal's 512 bytes), an image, network form or user the provider can't take. Before, such a refusal was sorted with a vendor's machine refused or gone and said "<Provider> refused the sandbox, or no longer has it. Try again, and a new one starts.", though the vendor was never called and a new try is refused the same way.
- `ComputerError` gains `spec: true` on a `refused` create that is the provider's refusal of the spec itself (the hosted adapter's check, and its labels packed at create).
- The run's error stays `computer_unavailable` with `details.reason` `start_refused`, not retryable, and gains `details.spec: true`. Its message is `<Provider> could not start a <kind> computer: the run's computer settings were refused before <Provider> was called (<the check's words>). Change the agent's computer settings: starting the run again gets the same answer.` The generated TypeScript, Python and console clients are regenerated.
- A create its vendor answered with the machine gone, not found, stale, or refused with an HTTP status is tried exactly once more, on a new request, once what the failed try left is cleared within the start's budget. A refusal of the spec, or of this server's setup, is never tried again.
