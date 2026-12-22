---
packages: @parcha/agentrun-serve
kind: fix
---
GPT Image 2.5 text to image (Flare and Sunburst) leaves a prompt over 2,048 bytes unpriced, by name, rather than booking it at its quote. Its output reports no usage, so a job is booked at its quote, and the quote holds the prompt at a token a byte. English runs about 4 bytes a token, so a long prompt was overcharged: 1.5x at 4 KB and up to 2.65x at fal's 32,000 characters. A prompt of up to 2,048 bytes is priced as before.
