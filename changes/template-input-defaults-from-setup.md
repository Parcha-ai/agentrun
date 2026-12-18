---
packages: @parcha/agentrun-serve
kind: feature
---
A template's input may take its `default` from setup: `default: "${parameters.<name>}"`, that placeholder alone, naming a parameter of the input's type. Apply fills it with the parameter's value, typed as a trigger's input is (a list stays a list), so the agent's first run form starts at what setup answered (the console's run form and Playground now start each field that has a default at it, text, numbers and lists too, and send it as the form holds it); a parameter given no value, or one the input does not take, leaves the input no default, never the placeholder. An input's default only starts a form, so a required input may now have one; a parameter's default is still only for one that is not required. A default that holds a placeholder within other text is refused.
