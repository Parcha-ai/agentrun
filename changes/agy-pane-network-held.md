---
packages: @parcha/agentrun-serve
kind: fix
---
An agy pane's network is now held by the network-only jail, as every other pane CLI's is where the full jail doesn't hold it. Before, agy always ran with the server's whole network: its language server listens on loopback, and the network-only jail took no listening socket. Now the jail makes agy's two listening sockets itself (`agentrun-jail pane --network-only --listen 2`). Each is on loopback and takes a connection from no peer, and agy reads its ports back as before. Nothing connects to them during a pane's session, agy included. So agy reaches its model proxy, bridge and MCP server on loopback and nothing else: no metadata service, no other host, no other server port. Its log line says `network: TCP to its own ports on loopback alone`.

This changes behavior on servers whose kernel gives the network-only jail (Linux 6.7, Landlock ABI 4, a seccomp listener) and TCP-MD5 (`CONFIG_TCP_MD5SIG`). Where the kernel lacks TCP-MD5, the jail refuses with why, and agy's network stays open with those words in the log, as before. agy still runs without the full jail at tier A or B, and its files stay unconfined.
