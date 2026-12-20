# MegaTube — Security Findings

Scope: code audit only, no exploitation attempted, no secrets printed. **VERIFIED** = proven in code, **SUSPECTED** = depends on deployment/config outside the repo. Single-owner self-hosted context assumed unless noted; severities flag where assumptions matter.

## What is solid (VERIFIED)

- **Ownership before data access, everywhere private:** every API route serving private data (media stream, download, thumbnails, previews, candidates, custom thumbs, random pick, rename/delete/creator-assign, MEGA accounts, duplicates) authenticates first, then owner-checks (query-scoped `userId` or load-and-compare), returns uniform 404 for foreign ids, and only then decrypts file keys / opens MEGA sessions / serves files. Load-then-compare order is correct in media (`handler.ts:499-551`), download (`handler.ts:202-243`), thumbs, previews, and thumbnail-custom routes.
- **MEGA credentials:** AES-256-GCM envelope (`lib/mega/envelope.ts`), per-record random IV, passwords never stored, `encryptedSession` never serialized to clients, disconnect wipes session material.
- **Thumbnail upload** is the model implementation: owner check before body parse, 5 MB cap, magic-byte sniffing, ffmpeg transcode (strips metadata/polyglots), generated filenames, temp cleanup.
- **No SQL injection:** no `$queryRawUnsafe` in app/lib; search text is always bound; LIKE metachars escaped; ffmpeg via argv arrays (no shell).
- **No XSS sinks:** zero `dangerouslySetInnerHTML`/`innerHTML`; the only inline script is the static theme-init string.
- **Path handling** is numeric-id based across thumbs/previews/candidates/custom/media-cache, with regex-validated manifest fields and `path.basename` where disk data is re-read.
- **Error hygiene:** generic 500s, sanitized MEGA error taxonomy (`safeMegaErrorMessage`), no tokens/URLs in responses; logs truncate messages (minor exceptions below).

## Findings (severity-ranked)

### S1 — Creator avatar path traversal (VERIFIED, High in multi-user, Medium single-owner)
`PATCH /api/creators/[id]` stores an arbitrary `avatar` string (`app/api/creators/[id]/route.ts:68,114`); `GET …/photo` streams `path.join(CREATORS_DIR, creator.avatar)` and `DELETE …/photo` unlinks the same join (`photo/route.ts:45-51,124-133`). An authenticated user who owns a creator can set `avatar` to `../…` segments and read/delete arbitrary files reachable from `data/creators/`. No basename/containment check exists on this path.
**Fix:** server-set avatar values only (generated filename) or `path.basename` + containment assert; never accept a client-supplied path. Small, isolated change.

### S2 — Legacy unverified registration + email linking (VERIFIED pattern, High if publicly multi-user)
`/api/auth/register` creates accounts with **no email verification**, and Clerk linking matches by email (`lib/clerkUser.ts:56-74`); the legacy password login remains valid after linking. Pre-registering someone else's email therefore leaves a working backdoor password on the linked account. Also **SUSPECTED**: linking uses `primaryEmailAddress ?? emailAddresses[0]` without checking verification status in code — safety depends on Clerk project settings not in the repo.
**Fix:** verified-email requirement for legacy registration, or disable legacy registration entirely (Clerk is the front door); check Clerk email-verification status before linking.

### S3 — No rate limiting on credential endpoints (VERIFIED, Medium)
Only preview admin/meta/asset routes are limited (`lib/preview/rate-limit.ts`). Legacy login/register and MEGA connect/reauth (password + MFA code guessing through your server) are unlimited. Media/download/thumbnail-candidates (expensive synchronous generation) are also unlimited.
**Fix:** reuse the existing limiter with new scopes (e.g. auth 10/min/IP-ish per user-less bucket needs IP keying — limiter is currently per-user; extend with an IP-keyed variant).

### S4 — No security headers (VERIFIED, Medium)
No CSP, HSTS, X-Content-Type-Options, frame-ancestors, or Referrer-Policy anywhere (`next.config.ts` has no `headers()`; proxy sets none). Consequences: clickjacking of authenticated pages, MIME-sniffing exposure on the creator-photo upload (S6), no CSP backstop behind a future XSS.
**Fix:** baseline header set in `next.config.ts` (nosniff, frame-ancestors 'self', referrer-policy, CSP allowing Clerk's domains + ws for HMR in dev).

### S5 — Legacy session tokens plaintext at rest (VERIFIED, Medium)
`Session.token` stored raw (7-day expiry); DB read ⇒ live hijack. PBKDF2-SHA256 at 150k iterations is acceptable but below current OWASP guidance (~600k for SHA-256); verify path uses a manual compare loop and a timing side-channel for unknown emails.
**Fix:** store SHA-256 hashes of session tokens; raise iterations on next password change; `timingSafeEqual`.

### S6 — Creator photo upload trusts client MIME (VERIFIED, Medium-Low)
Type check is `file.type` only — no magic sniff, no decode, no transcode (contrast thumbnail-upload). Extension derived from untrusted MIME; file served back with extension-based Content-Type and no nosniff header. Also an un-awaited `createWriteStream(...).write(buffer)` race.
**Fix:** mirror the thumbnail-upload pipeline (sniff + ffmpeg transcode + await finish).

### S7 — Cross-user diagnostics exposure (VERIFIED, Low)
`/api/media/stats` and `/api/download/stats` require only authentication and return global data: absolute cache directory path, live job video ids of other users, process memory. Any self-registered legacy user can read them.
**Fix:** owner/admin-gate these (reuse `canManagePreviews`-style check or owner-of-any-account), drop absolute paths.

### S8 — CSRF posture relies solely on SameSite (VERIFIED, Low)
No Origin/Referer/token checks anywhere. Legacy cookie is `SameSite=Lax`; Clerk `__session` attributes are Clerk-managed (unverifiable here). Several **state-changing GETs** exist (preview-meta enqueue, thumbnail-candidates generation, thumb heal writes, media duration persistence) — top-level cross-site GETs bypass Lax's POST protection, though impact is resource-exhaustion/prank-level within owner scope.
**Fix:** move generation triggers to POST (or accept + document); consider Origin check on multipart POSTs.

### S9 — Global envelope key, no rotation (VERIFIED, Low)
One `MEGA_SESSION_ENCRYPTION_KEY` encrypts every session + file key; format pinned to `v1.`; no keyring/re-encryption tooling; no AAD binding ciphertexts to rows (transplantable blobs given DB write access). Acceptable for single-owner self-hosting; document as a known limitation, add keyring support only if multi-user hosting becomes real.

### S10 — Minor items (VERIFIED, Info/Low)
- `npm audit --omit=dev`: 12 advisories (2 critical/8 high) — all transitive, mostly tooling/Windows-only reachability; schedule `npm audit fix`.
- `<iframe>` embed player has no `sandbox` attribute; safe while `embedUrl` only comes from seeding (no runtime writer exists).
- Clerk-linking warning logs include plaintext email; a few truncations of upstream error text reach logs (not responses).
- `parseInt` id parsing accepts `"1abc"` → 1 (harmless under ownership checks).
- `allowedDevOrigins` RFC1918 wildcards are dev-only by Next semantics; no prod effect.
- Legacy cookie omits `Secure` on plain-HTTP LAN/Tailscale deployments (documented tradeoff; the HTTPS dev path fixes this where used).

## Authentication architecture note (VERIFIED)

Clerk is primary; legacy password auth is a fully retained parallel system (register/login/session endpoints live, login pages redirect to Clerk). Two identity systems for one user table is the largest **architectural** security smell: it doubles the credential-attack surface (S2/S3/S5) for a fallback nobody needs if Clerk is the front door. The cleanest hardening step is removing legacy registration/login (keep session-cookie verification only if a migration need exists) — a product decision, flagged not prescribed.
