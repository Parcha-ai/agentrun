---
packages: @parcha/agentrun-kernel, @parcha/agentrun-serve
kind: fix
---
A run that ends past a cap under a cent now says its figures to the decimals the cap takes. A $0.012 run past a $0.005 cap used to read "The run cost $0.01, $0.01 over its cap of $0.01." It now reads "The run cost $0.012, $0.007 over its cap of $0.005." The over-cap row on a run's timeline follows the same rule. A cap of whole cents, or one within 1% of whole cents, keeps its words in cents exactly as before. The cap check, admission, holds and settles are unchanged: only the words are.
