---
packages: @parcha/agentrun-serve
kind: fix
---
A fal job of Seedream v4, v4.5 or v5 lite (text-to-image and edit) is now held at `num_images` × `max_images` images, and a Wan 2.6 text-to-image job at its `max_images`.

Before, such a job was priced at `num_images` alone, while each of its generations can return up to `max_images` images and fal bills every one: a job with `num_images` 1 and `max_images` 6 was held, and on the model gateway charged, at one image of up to six. Each count is read at its default (1) where the job leaves it out, and a `max_images` that is not a whole number within the model's range leaves the job unpriced. A completed job is still booked at the images its output returns.
