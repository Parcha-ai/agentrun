---
packages: @parcha/agentrun-serve
kind: fix
---
Settings → Webhook and Settings → Slack show "Send a test" and each delivery row's "Redeliver" or "Post again" button only while the channel is configured and on (not disabled), including a webhook configured where the server starts. Logged delivery rows stay visible without a resend button when the channel is off or not set.
