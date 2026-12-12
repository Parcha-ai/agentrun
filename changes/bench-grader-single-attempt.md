---
packages: @parcha/agentrun-computer-bench
kind: fix
---
The computer benchmark grader makes one model request per grade. A response without a usable verdict records unknown with the rationale “The grader's answer was not the JSON asked for.” If the structural checks pass but are insufficient and a second request would previously have rescued the grade, the run now reports fail and goes to human review with “the grader can't tell”.
