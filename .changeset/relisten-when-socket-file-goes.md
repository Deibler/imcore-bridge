---
"imcore-bridge": patch
---

A host now binds its socket again when the file is deleted from under it. Deleting the file did not stop the server: it stayed bound to an inode nothing could dial by name, and the connection already open kept working, so nothing looked wrong. Once that connection dropped, Messages.app dialled a path with nothing behind it and every call failed until the host restarted. The host checks the path every ten seconds (`socketCheckMs`, 0 turns it off) and listens there again. A path another host has bound in the meantime is left to it, with one warning.
