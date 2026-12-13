---
packages: @parcha/agentrun-serve
kind: fix
---
A run on the gateway's Qwen4 Max on Fireworks (`fireworks/qwen4-max`) now takes Fireworks' 262,144-token window instead of the gateway's 128,000 default, so pi compacts against the window the provider serves rather than at under half of it. The price was already Fireworks' one flat rate at any length. Other gateway models keep 128,000 unless their entry raises it. New tests pin the cost rates of the GLM 5.4, Qwen4 Max and Gemini 4 routes the gateway serves, so a catalog change that drops one to unpriced or zero fails.
