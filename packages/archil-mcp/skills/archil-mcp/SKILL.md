---
name: archil-mcp
description: How Archil disks perform under archil-mcp. Load before running file-heavy commands (test runners, linters, find, tar) on /mnt/archil.
---

Opening a file on an Archil disk asks the Archil server each time (about a millisecond), except beneath a `checkoutPaths` checkout, where the client answers locally, so file-heavy commands run markedly faster with `checkoutPaths` on the narrowest subtrees they read.
