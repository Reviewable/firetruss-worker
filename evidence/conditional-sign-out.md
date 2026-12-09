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

## A queued sign-in owns its result

The second tab queued its sign-in while the worker was waiting on the first tab's SDK call. The second tab refused the preceding identity and accepted the identity it requested. Both sign-ins used the same UID.

Before this revision

```json
{
  "sameUid": true,
  "differentSignIns": true,
  "firstTabOutcome": "accepted",
  "queuedTabOutcome": "AUTH_REJECTED",
  "queuedTabPublishedOwnSignIn": true
}
```

With this revision

```json
{
  "sameUid": true,
  "differentSignIns": true,
  "firstTabOutcome": "accepted",
  "queuedTabOutcome": "accepted",
  "queuedTabPublishedOwnSignIn": true
}
```

## Refusing the current identity offline

The certifying tab paused after receiving its candidate. The shared worker's clock advanced past token expiration and its network rejected token renewal. The tab then refused the identity. The probe counted SDK token reads and refresh requests during the refusal.

Before this revision

```json
{
  "refusal": "auth/network-request-failed",
  "workerSignedIn": true,
  "tokenReadsDuringRefusal": 1,
  "refreshAttempts": 1
}
```

With this revision

```json
{
  "refusal": "AUTH_REJECTED",
  "workerSignedIn": false,
  "tokenReadsDuringRefusal": 0,
  "refreshAttempts": 0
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
