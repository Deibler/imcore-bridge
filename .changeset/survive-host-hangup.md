---
"imcore-bridge": patch
---

Messages.app no longer closes when its host goes away mid-request. The injected side wrote its answer to a socket the host had already closed, the write raised SIGPIPE, and the signal's default action ended the app, so the next host found nothing to adopt, waited out the whole adopt window and launched Messages again. The socket now reports the failed write instead of raising the signal.

A host is also met as it arrives. The injected side watches the socket's directory and dials the moment a host binds, where it used to wait for its next timed attempt, up to five seconds away after a long absence. And the supervisor no longer waits to adopt a Messages.app that is not running: nothing is there to dial in, so it is launched at once.
