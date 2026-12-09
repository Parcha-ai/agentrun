---
packages: @parcha/agentrun-serve
kind: ci
---
`harness-look.test.mjs` no longer fails now and then on "a write landing while the runner reads a file is refused". That test resets a sealed file's times so its change time is new, which makes the runner's look read it again. A reset in the same coarse kernel tick as the fixture's own left the change time, and with it the whole stat line, as the seal's digest cache held it. The look then read nothing, and the mid-read write never landed. The test now repeats the reset until the change time actually moves (`moveChangeTime`), and so does `rewriteKeepingTimes`, which asserts the same.
