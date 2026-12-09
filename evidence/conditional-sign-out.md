# A stale refusal across two worker ports

Two Chrome tabs shared a Firebase Auth emulator session. The writer signed the same UID in twice, with different sign-in IDs. The peer paused certification of the first candidate until the second sign-in had replaced its extras. Both runs used the existing Reviewable extras storage.

With the released Firetruss and worker, the peer's delayed refusal signed out both tabs.

```json
{
  "differentSignIns": true,
  "delayedRefusal": "missingExtra",
  "writerKeptSecond": false,
  "peerAcceptedSecond": false,
  "writerEvents": [
    "accepted",
    "accepted",
    "signed-out"
  ],
  "peerEvents": [
    "held",
    "refused",
    "accepted",
    "signed-out"
  ]
}
```

With the companion Firetruss and worker changes, both tabs kept the replacement sign-in.

```json
{
  "differentSignIns": true,
  "delayedRefusal": "missingExtra",
  "writerKeptSecond": true,
  "peerAcceptedSecond": true,
  "writerEvents": [
    "accepted",
    "accepted"
  ],
  "peerEvents": [
    "held",
    "refused",
    "accepted"
  ]
}
```

The same setup was repeated with a fresh pair of sign-ins each time.

```json
{
  "trials": 8,
  "protectedSessions": 8
}
```

A separate control refused the current candidate. Both tabs signed out. They also signed out after a subsequent explicit logout.

```json
{
  "currentRefusal": "AUTH_REJECTED",
  "bothSignedOutAfterRefusal": true,
  "bothSignedInBeforeLogout": true,
  "bothSignedOutAfterExplicitLogout": true
}
```
