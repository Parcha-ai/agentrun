---
packages: repo
kind: ci
---
The release's publish step checks every package at once, publishes every verified archive at once, then verifies them at once. It no longer waits, before each package, for npm to list the release packages it pins: npm does not check dependencies at publish, and those waits, one dependency layer after another, took 18 of beta.81's 20 minutes in that step. A check that stops (a registry probe that is not an authoritative 404, published bytes that differ, a hosted or dist-tag check that can't run) now stops the release before anything is published, where it used to stop it partway. The fresh installation still waits for npm to list every package and is still what completes a release. `scripts/verify-published.mjs --pins` and `releaseLayers` are gone.
