# pi-superagent

Read [PHILOSOPHY.md](PHILOSOPHY.md) before changing anything. Its principle, _take as little human attention as
possible, and give as much value as possible_, decides every design question here:

- The agent acts only when asked or when a written rule allows it, and speaks only when a person must act or can use
  a result. It stays quiet during work, and external actions stay within the requested scope.
- The main conversation routes, relays and can look at the work; it changes nothing. A work item's worker reads the
  sources, decides, implements and verifies. Each work item stays with its worker through verification and commit;
  unfinished work returns to a worker.
- Prefer a default to a setting, and an attribute of an existing concept to a new concept.
- The web UI shows first what waits for a person. A healthy state takes no space.

[README.md](README.md) explains how the system works and how to run, test and deploy it.
