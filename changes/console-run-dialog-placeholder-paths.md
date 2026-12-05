---
packages: @parcha/agentrun-serve
kind: fix
---
The console's Run dialog puts attached files in place of the example input's placeholder paths. Before, the paths of the files a person attached were added after the example's own `inputs/...` entries, so certificate-check, kyb-documents and document-review-batch were refused (422, too many items) until those invented paths were deleted by hand. Now, once a file is sent, the field holding the files' paths drops the example's `inputs/` entries and holds the attached files' paths; its other entries (a URL, say) and the input's other fields (`as_of`) stay as they are. Run with samples is unchanged: a sample's paths name its own files.
