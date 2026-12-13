# Security Spec — Aetherknight Firestore Rules

## 1. Data Invariants
- Global default-deny rule blocks all unspecified paths and list queries.
- `/worldMaps/{mapId}` is readable only via single-document `get` with valid ID (`^[a-zA-Z0-9_\-]+$`, `<= 128`); writable only by verified administrators (`email_verified == true` and allowlisted email or `/admins/$(request.auth.uid)`).
- `/playerSaves/{userId}` is strictly private to the authenticated owner (`request.auth.uid == userId`) or verified admin; `list` is forbidden; writes require `email_verified == true`, strict schema validation (`isValidPlayerSave`), immutable `userId`, server timestamp `updatedAt == request.time`, and valid map/3D coordinates (`lastPosX`, `lastPosY`, `lastPosZ`).
- `/admins/{userId}` is read-only (`get`) for the owner/admin and never writable by client SDKs.

## 2. Adversarial "Dirty Dozen" Payloads (All Must Return PERMISSION_DENIED)
1. **Unauthenticated `playerSaves` write**: `auth == null` writing to `/playerSaves/user123`.
2. **Cross-user `playerSaves` read/write**: `auth.uid == 'userA'` accessing `/playerSaves/userB`.
3. **Collection scraping (`list`)**: `list` query on `/worldMaps` or `/playerSaves` or `/admins`.
4. **Shadow field injection**: adding `"isAdmin": true` or `"godMode": true` on `/playerSaves/userA` create or update.
5. **Immutable `userId` swap on update**: changing `userId` from `userA` to `userB` inside `/playerSaves/userA`.
6. **Spoofed timestamp**: passing client timestamp instead of `request.time` for `updatedAt`.
7. **Unverified email admin spoof**: `email == 'lifeslow34@gmail.com'` with `email_verified == false` writing `/worldMaps/village_stamina_v1` or `/playerSaves/userA`.
8. **Out-of-bounds level / coordinate poisoning**: `level: 999` or `lastPosY: -999`.
9. **Invalid `equippedSet` or `equippedGear` tier**: `equippedSet: "starter"` or `"hacked_tier"`.
10. **String/ID length poisoning**: 500-char `displayName` or non-alphanumeric `lastMapId` (`../etc`).
11. **Type poisoning in `preferences`**: `targetFps: 999` or `quality: "ultra"`.
12. **Self-promotion in `/admins/{uid}`**: non-admin writing `/admins/$(auth.uid)`.
