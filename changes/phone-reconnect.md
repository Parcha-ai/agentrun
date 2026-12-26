---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: fix
---
A phone whose connection is cut is waited for and connected to again, as a sandbox and a desktop are: the same phone, its apps as they were. A call that was on its way is never sent again and is reported as cut; a tap made meanwhile is not run, so the agent looks at the screen first. A phone that does not come back within the wait is let go, no new one takes its place, and its time ends at its last answer. A phone or desktop its provider says failed or stopped, or that started again, is let go at once, no longer only at the run's end.
