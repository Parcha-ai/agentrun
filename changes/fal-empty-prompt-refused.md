---
packages: @parcha/agentrun-serve
kind: fix
---
A fal job whose model requires a prompt, sent with an empty prompt or one of only whitespace, is now refused before anything is held or sent, in the `fal` tool and in a media program's `media.run` alike. fal used to make such a job anyway, an output of nothing asked for. The rule follows each model's own input schema on fal, as the existing input-field check reads it: a model whose schema leaves the prompt optional still runs with an empty one, and a model whose schema can't be read is sent as before. The `fal` tool's refusal says the prompt is empty and to call again with one; a media program ends at that call with the new reason `prompt_empty`, in words that say the same.
