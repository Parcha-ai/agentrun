---
packages: @parcha/agentrun-serve
kind: feature
---
serve prices Nano Banana 2.1 and its edit on fal, and Nano Banana 3's svg-layering, by their token usage, and holds every token-billed image job at the most its request can bill. Each image's text and thinking are now held at the rest of the model's output token limit (32,768 tokens on Nano Banana 2.1, 65,536 on Nano Banana 3, from Google's model pages) rather than at a cap per thinking level, which a job could think past and then be booked under fal's cost. The booking is unchanged: the cost fal reports for the job (usage.cost), up to its hold. A default 1K image is now held at about $0.32 on Nano Banana 2.1 and $0.62 on Nano Banana 3, where it was $0.12. A Nano Banana 2.1 edit holds each input image once per output image, as fal bills it. svg-layering, an SVG of any length made in one request, is held at its whole output limit at the image rate.
