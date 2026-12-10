---
packages: @parcha/agentrun-serve
kind: feature
---
serve holds a fal job that fal bills in a unit no input counts exactly at a bounded maximum read from its input. On fal's MCP route it books the cost fal reports for the job, never over that maximum, or the maximum when fal reports none. The fal tool still books the hold when a job is submitted. A job with no bound is still refused unsent. 82 more fal models are priced this way and offered in the model listing.
- Seedance 2.0 (fast, mini and US) and 2.5 (flash and US): 15 endpoints billed per 1,000 tokens of output video. Each job is held at its model page's rate for its resolution, for its duration as named (the longest its OpenAPI allows for "auto": 15 s on 2.0, 30 s on 2.5), and a frame no larger than its resolution's short side squared times 21/9. A job with input videos or in draft mode stays refused.
- 67 models fal bills in "units" ($1 each): Seedream v5 and v5.5, Qwen Image 3, Kling v4 image, Grok Imagine image and video, Vidu Q4, LTX 2.5, Hailuo 2.3, PixVerse v5.5 and v5.6, Kandinsky 6 Pro, Mureka, SAM 3, Krea v2, Phota, Ideogram vector, Happy Horse, Wan 2.6 flash, motion-to-code and others. Each is held at its count, its length and the input images it bills, at the highest tier of every other setting its page prices.
Nano Banana 3, whose output reports fal's list-price cost (usage.cost), is booked at that cost on fal's MCP route, up to its hold.
