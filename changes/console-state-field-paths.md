---
packages: @parcha/agentrun-serve
kind: feature
---
In the workflow editor, a node's state picker lists the fields of what earlier nodes write, from each one's out schema (`call.text`, `call.pages.0.image` after a `pdf_pages` call), and the input's fields, each with its type. Before, it listed `call` alone, and a field of it had to be typed under Other…. A `{placeholder}` typed in a field completes these paths once a `.` follows the name.
