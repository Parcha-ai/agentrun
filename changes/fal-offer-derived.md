---
packages: @parcha/agentrun-serve
kind: feature
---
On a server's own fal key, the fal model listing (`GET /settings/fal/models`) now offers a video model with no hand-written length rule when fal's OpenAPI gives it one, marked `priced_by: "length"`. Before, every such model was left out, even though a job of it can now be priced at the `duration` it names.

- The listing never reads fal's OpenAPI for every model it shows. A reading kept from the last hour is used as it is, at most 6 video models a listing are read anew (together, within 5 s), those never tried or tried longest ago first, and a model whose reading isn't known yet is left out until a later listing reads it. So models whose reads keep failing can't take every listing's reads.
- A model whose OpenAPI gives no rule, or whose read fails, is left out as before. A model in a family billed by its settings is never read.
- A partial page includes a warning. In the console, choose **Check this page again** to look for more models on that page, or **More models** to continue to the next page.
