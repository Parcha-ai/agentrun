---
packages: @parcha/agentrun-serve
kind: fix
---
The scrubber cuts a value of letters alone in mixed case (a capital first, and another after a lower-case letter) after `password:` or another password's name when text follows it on the line with no punctuation between: `password: CopperLumen then log in`. Before, it cut one only at the line's end, in quotes, after `=`, or with punctuation after it. A product's name in that place (`password: JavaScript apps need one`) is cut too. Words in lower case, capitalized words and hyphenated words stay (`password: required for login`), and so does a product's name after `api_key:` or `token:` with no punctuation after it.
