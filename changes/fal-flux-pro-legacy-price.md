---
packages: @parcha/agentrun-serve
kind: fix
---
fal's `fal-ai/flux-pro` (FLUX.1 [pro], legacy) is priced again. fal marks it deprecated and unlisted, so its pricing API names no price for it, but fal still runs and bills it. Its jobs were unpriceable: the meter couldn't hold them. `FAL_OMITTED_PRICES` now names the price its model page states, $0.05 a megapixel rounded up to whole megapixels (https://fal.ai/models/fal-ai/flux-pro, read 2026-12-14). A job is priced by its `image_size` and `num_images`, like any per-megapixel endpoint; a 1440x1440 image is 2 megapixels, $0.10. A price fal's pricing API does state still wins over the table.
