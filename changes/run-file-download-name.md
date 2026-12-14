---
packages: @parcha/agentrun-serve
kind: fix
---
A run's file, or an agent's home file, downloaded under a name past ASCII now keeps its name. The `content-disposition` of a download carries the name itself as `filename*=UTF-8''…` (RFC 6266) beside an ASCII stand-in in `filename`, as a template's sample file already did. Before, the name went in `filename` alone with each character other than a letter, digit, `.`, `-` or `_` replaced by `_`, so `résumé final.txt` downloaded as `r_sum__final.txt`. The ASCII stand-in now keeps spaces and replaces only characters past printable ASCII, `"` and `\`. In both forms a control or format character (a bidi override or mark among them) and a lone surrogate become `_`, so a name can't show as another in a download dialog.
