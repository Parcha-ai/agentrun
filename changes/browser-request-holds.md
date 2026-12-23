---
packages: @parcha/pi-browser
kind: fix
---
Browser approvals apply only while the request is held. Standalone observers can still ask without a recorder. Cancelling a run or upload disables approvals immediately, even while the driver is waiting. Once recording stops, approvals stay disabled until the next recording. Under `ask` or `deny`, the durable adapter refuses browser calls when interception is unavailable.

Cancelling an observer connection also stops a pending WebSocket handshake. Under `allow`, browsing can continue after an observer outage. Cancelling a call or exceeding its reconnect deadline during setup discards the new driver and send watch.

When a child frame joins, concurrent calls wait for interception setup without interrupting an existing approval. Cancelled calls leave the queue immediately. Releasing, closing or replacing the browser ends obsolete waits without waiting for a frame to reply. A refused relaunch leaves other calls alone.

If interception becomes unavailable or the browser changes hands between actions, the batch reports how many actions ran. An action that opened another tab still reports the tab change.

After a person uses the browser, old snapshot IDs expire even during an interception gap. A batch refused before its first action can be retried after restart.

A read cancelled or timed out while queued to reconnect returns without waiting for the other call or retrying later. A session restored by another call stays open for the next read.
