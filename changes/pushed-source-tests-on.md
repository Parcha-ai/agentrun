---
packages: repo
kind: ci
---
Two serve tests of pushed trigger sources that were switched off run again: a pushed source's event fires its trigger once, and a trigger's own hook path takes every event of one request as its own firing. They kept their triggers in a store apart from the server's, where a fired run has no row; they now use the server's own store, with a runner beside it.
