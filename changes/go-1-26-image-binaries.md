---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: fix
---
The computer daemon (`computerd`) and the server image's run helper (`agentrun-runas`) are built with Go 1.26.11, in place of Go 1.24, which no longer gets security fixes. Both `go.mod` files name `go 1.26.11`, so CI, the release and the image build the same Go; building the daemon from a checkout needs Go 1.26.11 or newer. The server image also carries Docker's static build of the Docker client 29.10.1 (built with Go 1.27.4) in place of Debian's `docker-cli` 26.1 (built with Go 1.24.4), and npm 11.21.3 in place of the 11.19.1 Node 24.22.3 ships (its bundled brace-expansion and undici are patched). No executable in the image reports Go 1.24.
