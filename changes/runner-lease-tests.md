---
packages: @parcha/agentrun-serve
kind: ci
---
Runner tests advance lease time during slow census and batch reads so a busy test machine cannot expire a claim between renewals.
