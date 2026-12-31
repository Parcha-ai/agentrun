---
packages: @parcha/agentrun-serve
kind: feature
---
A worker that waits for what its person alone can settle (an approval, a browser or a computer, a spent key, its spend cap or its model login) doesn't wake its lead while another worker is at work, starting or asleep. The next news that does wake the lead names it and what it waits for. Once no worker is at work, the lead is woken with the waits of its team, each told once: after a raise or an answer, the next wait is told again. A worker stopped as it stands at its spend cap is told as one that waits there. `stop` of the team tool names the workers that wait then, too. A worker's question, its end, and a turn that broke off by itself wake the lead at once. The launch hook's `news` names each worker the text says waits, with what it waits for.
