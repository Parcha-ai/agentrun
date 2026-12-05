---
packages: @parcha/agentrun-workflow-ui
kind: fix
---
A picker's open list and a dialog in the workflow views keep `styles.css`'s styles in a host app. They float above the page outside the host's `.agentrun-wf` element, so each now carries the class itself: a dialog in Headless UI's portal, a picker's list in a `div#agentrun-wf-portal-root` the views add to the body. Elements under the class also get `box-sizing: border-box`, so a full-width field fits its panel in a host with no CSS reset.
