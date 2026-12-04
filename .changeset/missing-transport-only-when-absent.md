---
"@efs/sdk": patch
---

`fs.write` and `efs.mirrors.add` reported every failure of the `/transports/<scheme>` lookup as `MissingTransport`, including a node outage or a wallet on the wrong chain, which told the caller to pass a transport UID when the real problem was the connection. Only an absent anchor (or a name that cannot exist) is now `MissingTransport`; any other read failure surfaces as itself, typed (`RpcError`, `WrongChain`, ...).

`fs.setOverview` on a deployment with no `/tags/system` anchor now gives its intended refusal (`InvalidArgument`: "the deployment has no '/tags/system' tag definition…"). It used to give a path-resolution `ParentNotFound` instead: the client's lookup throws for a missing anchor, but the orchestrator only checked for a zero UID. Found on a freshly deployed Humanode-like local chain whose bootstrap does not seed `/tags/system`.
