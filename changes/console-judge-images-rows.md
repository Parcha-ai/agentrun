---
packages: @parcha/agentrun-serve
kind: feature
---
In the workflow editor, a decision node's `images` (a judge's, a pick's, a sift's, a judged route's) is a row for each image: its token, and its path picked among the names and paths the node may read (`{call.pages.0.image}`), or typed under Other…. The node's state picker offers each token as a value, so `page: "page_1"` is a pick. Before, `images` was a JSON box. Removing the last image removes the field.
