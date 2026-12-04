---
"@efs/sdk": patch
---

`fs.write` and `efs.mirrors.add` reported every failure of the `/transports/<scheme>` lookup as `MissingTransport`, including a node outage or a wallet on the wrong chain, which told the caller to pass a transport UID when the real problem was the connection. Only an absent anchor (or a name that cannot exist) is now `MissingTransport`; any other read failure surfaces as itself, typed (`RpcError`, `WrongChain`, ...).
