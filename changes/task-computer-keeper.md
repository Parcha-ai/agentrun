---
packages: @parcha/agentrun-serve
kind: feature
---
One place in the server starts, wakes, pauses, replaces and deletes the computers that live as long as a coding task (`TaskComputerKeeper`). Several servers on one store make each change once, and a change whose server went down is taken over with the machine it had asked for. A machine is let in only once its outbound rule reads "deny", its time limit is set and a check from inside found no way out; one that fails any of these is stopped, and the task gets another. A vendor call with no clear answer is never repeated blind. A sweep compares the record with the vendor's list: it pauses idle computers and those at their limit, deletes the machines of closed tasks, and stops a machine that is no task's. It deletes no computer for its age. No server uses it yet.
