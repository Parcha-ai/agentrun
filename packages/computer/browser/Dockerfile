# The image of a browser in a sandbox of its own that reaches only the hosts it is given: Debian's Chromium, the Node
# that runs its gate and its supervisor (src/listed-browser), and nothing a run has: no work folder, no key, no computerd,
# no agent's tools. The sandbox that starts from it is taken for hostile once a page has loaded, so the image holds
# nothing worth reading:
#
#   - agentrun-browser, root's, which a sandbox's maker runs once, as root, with its settings on stdin;
#   - two users with no shell, no home and no way to root: agentrun-gate (2520), which holds the browser's way out, its
#     way in and the secret, and agentrun-page (2521), Chromium's. No program in the image is setuid or setgid;
#   - Chromium with its own sandbox on, which needs a kernel that lets a user make a user namespace. A start where it
#     can't is refused in words, never made without it.
#
# Chromium is Debian's security release, which follows Chrome's extended stable channel. A browser that opens pages
# nobody vouches for must be a current one: move SNAPSHOT in install.sh when Debian publishes the next. A moved instant is
# a new hash, so a new image.
#
# Build it from the repository's root, once the package is built (dist/ is part of the recipe):
#
#   docker build -t "agentrun-browser:$(node packages/computer/browser/recipe.mjs)" -f packages/computer/browser/Dockerfile packages/computer
#
# Every step is install.sh's, so a plain Debian 13 sandbox takes the same build: unpack the recipe's files there
# (`node packages/computer/browser/recipe.mjs files` lists them) and run `sh browser/install.sh` as root.
FROM python:3.12-slim@sha256:b18b261e1b4974b4f321451ad5251ded85abb22c2b8b262da527dda1d031ab30

COPY browser/install.sh /tmp/agentrun-browser/browser/
COPY dist/browser-egress.js dist/child-env.js dist/chrome.js dist/entry.js dist/result.js /tmp/agentrun-browser/dist/
COPY dist/descriptors/env-names.js /tmp/agentrun-browser/dist/descriptors/
COPY dist/docker/egress-proxy.js dist/docker/egress-table.js /tmp/agentrun-browser/dist/docker/
COPY dist/listed-browser/config.js dist/listed-browser/devtools-relay.js dist/listed-browser/gate.js dist/listed-browser/main.js /tmp/agentrun-browser/dist/listed-browser/
RUN sh /tmp/agentrun-browser/browser/install.sh && rm -rf /tmp/agentrun-browser

USER root
CMD ["sleep", "infinity"]
