---
packages: @parcha/agentrun
kind: feature
---
The CLI carries pi's terminal UI again (`lib/pi-tui.mjs`), now as a client of a regular pi run: it draws the run's history and live messages with pi's own components and sends what the person types to the run's door over the run's attach socket (Enter, Esc to stop a turn, Ctrl+D to leave while the run goes on). Every text the run sends is cut of its control characters before it is drawn, so a model's escape sequence cannot clear the screen or set the terminal's title. pi's session commands and the run's settings (`/new`, `/model`, `!command` and the like) are refused on the spot. `@parcha/agentrun` depends on `@earendil-works/pi-coding-agent` and `@earendil-works/pi-tui` again, at the versions the server runs, so an install holds one copy of each. Nothing starts it yet: `agentrun pi` comes next.
