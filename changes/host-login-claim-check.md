---
packages: @parcha/agentrun-serve
kind: fix
---
A run on a model login its host supplies (`model_access`) gets it only for the claim that holds the run. The server now checks each login ask against its own records before it asks the launch hook's host, and again before it hands the answer on: an ask from a runner that lost its claim, for a run that ended, for another connection, or with a second worker key in one claim is refused, and the turn fails with `model_login_unanswered` and the reason. A run whose runner restarted gets its login as before. This is a consistency check: it does not stop a runner that is itself compromised, because runners share the server's store.
- Such a run no longer runs `codemode` scripts where scripts are not jailed (`AGENTRUN_SCRIPT_JAIL` unset or `off`): the call answers that nothing was run, and the run goes on. With `AGENTRUN_SCRIPT_JAIL=required` nothing changes.
