---
packages: @parcha/agentrun-serve
kind: fix
---
A media program whose fal output is refused when its job is collected now ends at that call with the typed failure `output_unsaved`, instead of collecting the job again three times and failing on an unexpected error. An output whose download or write failed is still collected again, at most three times, and then ends the same way.
- A HEIF or AVIF image, a QuickTime file or a 3GPP file in a fal job's outputs is refused, never saved as an .mp4.
- The reasons kept in the run's journal say "refused" once.
