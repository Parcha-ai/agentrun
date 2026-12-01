---
packages: repo, @parcha/agentrun-serve, @parcha/agentrun
kind: breaking
---
The Python connector in `connector/` is renamed for publishing: the distribution is `parcha-agentrun-connector`, the import package `agentrun_connector` and the command `agentrun-connector` (also `python -m agentrun_connector`). It was `agentrun-cli`, `agentrun_cli` and `agentrun`, the same names as the PyPI package `agentrun-cli`, a different company's product, and its command clashed with the Node CLI's `agentrun`. Wire formats and the state directory are unchanged.
- Who breaks: anyone who installed the connector from a checkout and runs `agentrun setup`, `agentrun connect`, `agentrun remote ...` or `python -m agentrun_cli`. Run the same commands as `agentrun-connector ...`.
- Upgrading: install the new name (`uv tool install ./connector` from a checkout, or `pipx install parcha-agentrun-connector` once it is on PyPI), then, where you used them, run `agentrun-connector connect --telemetry ...` again and merge its regenerated Claude Code hook fragment, and `agentrun-connector startup enable` again, so the hooks and the login startup entry run the new environment. Then remove the old one with `uv tool uninstall agentrun-cli`. Existing connections and state are kept.
- The `agentrun-serve` and `agentrun-cli` skills and `docs/native-agents.md` give the install line and the `agentrun-connector` command, and say that the PyPI package `agentrun-cli` is not this project.
- The connector's sdist is named `parcha_agentrun_connector-<version>.tar.gz` (PEP 625) and carries `PKG-INFO`; its metadata carries the README and project URLs.
