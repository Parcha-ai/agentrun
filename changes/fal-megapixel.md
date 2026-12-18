---
packages: @parcha/agentrun-serve
kind: fix
---
serve counts a fal megapixel as fal bills it: 1024 x 1024 pixels, each image rounded up to a whole one. It counted a million pixels, so a 1024x1024 image (`square_hd`) on a model fal bills per megapixel was held and booked at two megapixels, twice fal's price for it. fal's model pages bill per megapixel "by rounding up to the nearest megapixel" (FLUX.1 dev, schnell, pro 1.1) and price "a 1024x1024 image" at one megapixel's rate (FLUX 3 Klein). Sizes from 1,000,001 to 1,048,576 pixels per image now count as one megapixel instead of two; landscape_4_3 (1024x768) stays one, and 1536x1536 is three either way.
