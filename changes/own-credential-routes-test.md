---
packages: repo
kind: ci
---
A test asks every route that takes a credential of its own, such as a connector's, a device's or a run's token, without one and with a made-up one, and expects 401 each time.
