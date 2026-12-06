---
packages: @parcha/agentrun
kind: fix
---
`agentrun deploy` of a workflow package sends the workflow file its manifest names (`workflow:`), at its path in the package. Before, the upload left it out, so the target read the package as an agentic one and refused it (422: "workflow is a JSON file in the package", and each sample's input checked against an agent's input). A path that could reach past the package (a backslash, absolute on POSIX or Windows, a drive letter, or one that resolves outside the folder) refuses the deploy before anything is read, as does a folder on the way to the file that is a symbolic link.
