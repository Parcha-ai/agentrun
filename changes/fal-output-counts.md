---
packages: @parcha/agentrun-serve
kind: fix
---
Three fal models whose outputs a second input multiplies are now held at the most fal could bill for a job, not at one output.

- Qwen Image Layered (and its LoRA endpoint), billed per image, returns one image a layer: a job is held at its `num_layers` images (4 by default) and booked at the images it returns.
- smart-resize makes `num_images_per_size` images for each of its `target_sizes`: a job is held at all of them at the 4K rate, $0.30 an image, unless every size is within 2048 x 2048 pixels and its `resolution` hint is 1K or 2K, then $0.15, plus the $0.05 fee for each request; it is booked at that hold.
- Bria product shot makes `num_results` shots for each placement: 10 with `placement_type` automatic, one for each placement `manual_placement_selection` names with manual placement (its default), one otherwise.
