---
packages: @parcha/agentrun-serve
kind: fix
---
A feed trigger reads XML with fast-xml-parser 5.12.1, pinned exact, in place of 4.5.7, for the advisories fixed in 5.12.0 and 5.12.1. RSS, Atom and their items read as before: no entity is expanded, a document that declares one is still refused, and malformed XML is refused in the same words. One case keeps its old behavior on purpose: version 5 refuses a whole document that has an element named `__proto__`, `constructor` or `prototype`, so the feed reader renames such an element before the parser keys it, and the feed is read as it was with 4.5.7. No feed field is read from those elements. The new version adds fast-xml-builder, `@nodable/entities`, path-expression-matcher, xml-naming, is-unsafe and anynum to the server's runtime dependencies (all MIT), and strnum moves from 1.1.2 to 2.5.1.
