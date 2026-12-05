---
packages: @parcha/agentrun-workflow-ui
kind: fix
---
In a call node's args form, Enter in a typed text argument now saves it, and Shift+Enter breaks the line. A line break the value ends on is dropped when it is saved. Enter used to add a line break, and leaving the box saved it into the value (`{"path": "x.pdf\n"}`), which names a file that doesn't exist. Line breaks inside the text are kept, so an llm prompt still holds several lines. Other boxes of several lines (a question's instructions, a route's criteria) are unchanged: Enter still breaks the line there. `DraftText` takes this as an opt-in `enterSaves` prop.
