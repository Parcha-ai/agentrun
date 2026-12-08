#!/bin/sh
# A stand-in for `agentrun-jail pane` on a host where neither tier holds (pane.go signalGate) and no seccomp listener can
# be had (pane_network.go: EBUSY, under a filter with a listener of its own): it refuses every pane, the network-only
# one too, as the real one does, with its words and exit 126, and runs nothing.
if [ "$2" = "--network-only" ]; then
  echo "agentrun-jail: gate: a network-only pane's network can't be held here: the sockets' listener: EBUSY: device or resource busy; nothing ran" >&2
  exit 126
fi
echo "agentrun-jail: pane: tier none; Landlock ABI 4; kernel 6.8.0" >&2
echo "agentrun-jail: gate: a pane's CLI must signal its own processes and no other: that needs a uid of its own (agentrun-runas) or Landlock ABI 6 (Linux 6.12), and here it runs as uids [1000 1000 1000] beside its caller's [1000 1000 1000] on Landlock ABI 4; nothing ran" >&2
exit 126
