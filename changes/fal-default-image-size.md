---
packages: @parcha/agentrun-serve
kind: fix
---
A fal job that names no `image_size`, on a model fal bills per megapixel, used to be refused as unpriceable, though fal would make it at the model's default size. The fal tool now quotes such a refused job once more at that default, read from the model's public OpenAPI (FLUX.1's is `landscape_4_3`, FLUX 3 Klein's `square_hd`: they differ, so none is assumed). It sends the job with that size named, so the size priced is the size made, and the tool's answer says which size it named (`sized`). The OpenAPI reading is the one per-second models already use for their length, kept an hour per model: one read gives both. A model whose OpenAPI states no default size is refused as before. A job that names its size, or one priced without a size, reads nothing more.
