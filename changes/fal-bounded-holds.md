---
packages: @parcha/agentrun-serve
kind: feature
---
serve holds a fal job that fal bills in a unit no input counts exactly at a bounded maximum read from its input. On fal's MCP route it books the cost fal reports for the job, never over that maximum, or the maximum when fal reports none. The fal tool still books the hold when a job is submitted. A job with no bound is still refused unsent. 131 more fal models are priced this way and offered in the model listing.
- Each priced setting is taken at the value the job names, else at its OpenAPI default. Only a setting the job leaves out and whose default fal does not state is held at its dearest value. A setting whose value the model decides during the job (a duration or size of "auto") is refused, not held at its dearest.
- Seedance 2.0 (fast, mini and US) and 2.5 (flash and US): 15 endpoints billed per 1,000 tokens of output video, at the model page's rate for the job's resolution, for its duration as named, and a frame no larger than its resolution's short side squared times 21/9. A job that leaves its duration to the model ("auto"), names input videos, or asks for draft mode is refused.
- 116 models priced from their model page's rate table: 66 billed in "units" ($1 each), 24 in videos, 21 in video segments and 5 in credits. Among them: Seedream v5 and v5.5, Qwen Image 3, Kling v4 image, Grok Imagine, Vidu Q1 to Q4, LTX 2.5, Hailuo 2.3, MiniMax Video-01, PixVerse v3.5 to v5.6, Kandinsky 6 Pro, Mureka, SAM 3, Krea v2, Phota, Ideogram vector, Ovi and Happy Horse.
Nano Banana 3, whose output reports fal's list-price cost (usage.cost), is booked at that cost on fal's MCP route, up to its hold.
