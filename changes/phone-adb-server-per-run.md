---
packages: @parcha/agentrun-computer
kind: fix
---
Two runs that use a phone on one machine no longer depend on each other's adb server. Each run's phone provider starts its own on a free loopback port and stops it when its last phone connection closes. Before, every run used the one server on port 5037, which, where each run has a user of its own, ended with the run that had started it, and the other runs' phones stopped answering until their time was up.
- `adbCli()` without `port` picks that free port itself, and its transport has a `stop()`. `adbCli(path, { port })` still uses the server on the port you give, and never stops it: pass `port: 5037` to share adb's default server. The `ADB_SERVER_PORT` constant is gone from the module.
- An `AdbTransport` of your own may have a `stop()`; the provider calls it when no phone connection is left.
- A run killed before it lets its phone go, on a host that does not end the run's processes by user, leaves its idle adb server behind.
