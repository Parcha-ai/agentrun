---
packages: @parcha/agentrun-serve
kind: fix
---
Reading past a call's stop now includes the property-name pass of joined JSON text, so a held value split across property names remains hidden when a long value separates them, including when the first name ends in an earlier piece.
