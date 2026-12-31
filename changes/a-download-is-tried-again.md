---
packages: @parcha/agentrun-serve
kind: fix
---
Building the server image no longer stops on one bad answer from a server it downloads from. Every pinned download (npm, the Android SDK files, platform-tools, Docker's client, FFmpeg, x264 and zlib) is tried up to five times, after a failed fetch or a wrong sha256, over https alone. A file with another sum is never kept or unpacked. The addresses, the pinned sums and the finished image's contents are unchanged.
