---
packages: @parcha/agentrun-workflow-ui
kind: fix
---
The workflow editor works on a phone. A double tap on a node opens its properties, as a double-click does with a mouse: a touch screen may send no `dblclick`, so the canvas counts the taps itself, and a browser that sends one too opens the dialog once. A node's menu, and the palette an insert point opens, move left to end inside the view when the node is near its right edge, instead of running past it where only a sideways scroll reaches them. Under the `xl` width, where the code and the graph stack, the graph's header (with **Code**) comes first, then the code, then the graph, so Code stays at the top instead of under the whole file. A server check that failed says why under the graph's header, in words (the server's message, else its status), rather than only in the badge's title, which a touch screen cannot show; the problems list says the server's own problems are not listed while its check has failed.
