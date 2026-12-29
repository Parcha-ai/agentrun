---
packages: @parcha/agentrun-serve
kind: fix
---
`openai/gpt-image-2.6/sunburst/text-to-image` is now priced instead of sent unpriced. Its output reports no usage, so a job is booked at its quote, and the quote sits close to fal's bill.
The quote is three parts, plus $0.0001 for rounding:
  - its images, at GPT Image 2.5's table for the size and quality;
  - its prompt tokens, at $5 per 1M;
  - a stated allowance of 500 reasoning tokens, at $10 per 1M.
Reasoning past the allowance is fal's to bill and is not refused. Only quality high, xhigh or max, at a size the table names exactly (or 1920x1080), with png, jpeg or webp output and a prompt of at most 2,048 bytes, is priced. Every other tier is left unpriced by name rather than booked at a worst case:
  - low and medium quality;
  - "auto" quality and size, and any other size;
  - gif and svg output;
  - a longer prompt.
Flare and both tiers' edits stay unpriced.
