---
packages: @parcha/agentrun
kind: fix
---
In `agentrun pi`, once a message whose answer was lost is sent again and taken, its "send the same words again" line is no longer repeated under the run's history; if that resend is lost too, the line is shown once. A refusal of a typed message is likewise not repeated under the history once a later send is taken, while other errors said before history is drawn (such as a message the run did not take) are still shown after it.
