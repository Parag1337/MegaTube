# MegaTube — Render Deployment Checklist

**Status: BLOCKED.** Do not deploy until every item in §1 and §2 is signed off.
This checklist is operational documentation only. It does not deploy anything,
does not contain credentials, and does not authorize production access.

## 1. Non-negotiable preconditions

1. **Rotate the exposed Render PostgreSQL credentials.**
   - Create a new password/role credential in Render.
   - Update the Web Service `DATABASE_URL` to the new **Internal Database URL**.
   - Confirm the old credential no longer authenticates.
   - Remove old copies from dashboards, notes, shells, and CI variables.
   - Record the rotation date and verifier outside this repository.
2. **Patch the production dependency advisory.** At audit time
   `npm audit --omit=dev` reported 9 vulnerabilities (1 critical, 7 high,
   1 moderate), including a critical `next@16.3.4` advisory. Upgrade Next.js
   to a patched release, rebuild, and repeat the regression suite before
   deployment. Do not rely on the fact that a vulnerable feature is unused;
   verify the deployed endpoint surface.
3. **Apply the outstanding additive migration**
   `20261112100000_phase51_remediation_job_accounting` in a controlled
   maintenance window (see §4). The current application writes
   `claimCount` / `recoveryCount`; deploying the code before the columns exist
   will fail preview-job queries.
4. **Back up the production database** (Render snapshot or `pg_dump`) and
   verify the restore procedure before touching migrations.
5. **Confirm single-instance execution.** The durable worker, rate limiter,
   Delete All in-flight guard, and media-cache locks are process-local.
   Run exactly one Web Service instance. Do not scale horizontally and do not
   add Redis/R2/microservices as part of this deployment.
6. **Configure the production Clerk instance.** The local build used Clerk
   development keys. Set production keys, allowed origins, and redirect URLs,
   then verify sign-in/sign-out against the deployed origin.
7. **Add baseline security headers.** The local production response did not
   set HSTS, a Content-Security-Policy, `X-Content-Type-Options`,
   `X-Frame-Options`, or a Referrer-Policy. Add them at the platform/proxy or
   Next.js config layer and verify Clerk still functions.
8. **Confirm persistent storage or accept cache loss.** Thumbnails, the media
   cache, and preview sidecars live under `data/` (default) or the configured
   cache directories. Render's default filesystem is ephemeral. Either attach
   a persistent disk to the single instance or document that thumbnails,
   remuxed media, and previews regenerate after every restart/deploy. MEGA
   originals are never stored locally and are unaffected.

## 2. Required Render configuration

Build command:

```bash
npm ci && npx prisma generate && npm run build
```

Start command:

```bash
npm start
```

Use Node.js 22 (Next.js 16 requires a current Node LTS). Run migrations as a
separate one-off command or Render pre-deploy step; do **not** run
`prisma migrate deploy` concurrently from every instance.

Environment variables (values are set only in Render; never commit them):

| Variable | Required | Notes |
|---|---|---|
| `DATABASE_URL` | Yes | Render **Internal** PostgreSQL URL, `sslmode` as required by Render |
| `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` | Yes | Clerk production instance key |
| `CLERK_SECRET_KEY` | Yes | Clerk production secret; never expose to the browser |
| `MEGA_SESSION_ENCRYPTION_KEY` | Yes | 64 hex chars; `npm run keygen`; rotating it invalidates linked MEGA sessions |
| `AUTH_PEPPER` | Only for legacy local auth | Keep if legacy password rows are still used |
| `PREVIEW_ADMIN_EMAILS` | Optional | Comma-separated operator allowlist; leave unset only for a single-owner deployment |
| `PREVIEW_WORKER_DISABLED` | Optional | Leave unset; the durable worker must run |
| `FFMPEG_PATH` / `FFMPEG_BIN` | Optional | Set only if `ffmpeg` is not on `PATH` in the Render image |
| `MEDIA_CACHE_DIR`, `PREVIEW_CACHE_DIR`, `THUMBS_DIR` | Optional | Point at the persistent disk if attached |
| `PREVIEW_*`, `MEDIA_*`, `VIDEOS_PER_PAGE` | Optional | Tune only with measured evidence; defaults are the tested values |

`DATABASE_URL` must be the internal hostname for the Web Service's region.
Never place the production URL in `.env`, `.env.local`, or `.env.render`.

## 3. Build and start verification (staging or production shell)

```bash
npm ci
npx prisma generate
npm run build
npx prisma migrate status
```

Expected: build exits 0, TypeScript completes, and migration status reports
"Database schema is up to date!" before the new version starts handling
traffic.

After start:

```bash
curl -fsS "$APP_URL/" -o /dev/null -w 'home=%{http_code}\n'
curl -fsS "$APP_URL/sign-in" -o /dev/null -w 'signin=%{http_code}\n'
curl -sS "$APP_URL/api/preview/admin/stats" -o /dev/null -w 'unauth_stats=%{http_code}\n'
```

Expected: `home=200`, `signin=200`, `unauth_stats=401`. For a known private
video slug while signed out, expect a real `404` (not a streamed 200 shell):

```bash
curl -sS "$APP_URL/video/$PRIVATE_SLUG" -o /dev/null -w 'private=%{http_code}\n'
```

Check the service log for `[preview] durable worker started` and no migration
or worker crash loop. Then run the production-build E2E smoke set from a
trusted local checkout (never against production data unless the fixtures are
disposable and the owner has approved it):

```bash
E2E_BASE_URL="$APP_URL" \
E2E_CLERK_USER_ID="<disposable-test-user>" \
E2E_CLERK_EMAIL="<disposable-test-email>" \
npx playwright test tests/e2e/auth.spec.mjs tests/e2e/auth-navigation.spec.mjs \
  tests/e2e/preview.spec.mjs tests/e2e/timeline.spec.mjs \
  --project=chrome --workers=1
```

Do not use a real owner account or real MEGA credentials in smoke tests.

## 4. Migration procedure

The last audited production state was missing
`20261112100000_phase51_remediation_job_accounting`. It adds two additive
columns and a partial index; existing rows keep their `attempts`.

Preferred procedure:

1. Announce maintenance / pause preview generation if the UI allows it.
2. Take a database backup and record the restore target.
3. In the Render Web Service shell (or a one-off job using the internal URL):
   ```bash
   npx prisma migrate status
   npx prisma migrate deploy
   npx prisma migrate status
   ```
4. Verify the columns exist:
   ```bash
   psql "$DATABASE_URL" -c '\d "PreviewGenerationJob"'
   ```
   Expect `claimCount`, `recoveryCount`, and
   `PreviewGenerationJob_recovery_idx`.
5. Start the new application version.
6. Watch the first worker claims and confirm no `column does not exist`
   errors. Existing jobs are recovered by the normal lease scan.

Do not run `prisma migrate reset` and do not edit applied migration files.

## 5. Post-deploy verification

- Signed-out private video page: `404`; no player, title, thumbnail, or media.
- Signed-out preview/media APIs: `401`.
- Non-owner authenticated preview/media APIs: `404` (no existence leak).
- Admin preview routes: `401` signed out, owner-only when signed in.
- One hover preview at a time; cached previews do not flash the loading badge;
  cold previews show it until playback and clear on failure/leave.
- Timeline sprite/VTT loads, hover seeks, and click-to-seek works on both an
  MP4 and an MPEG-TS source.
- Failed preview jobs retry with specific error codes; exhausted jobs remain
  terminal until explicitly retried.
- Delete All removes only the caller's idle previews and leaves active streams,
  active generation, other users' sidecars, and MEGA originals untouched.
- Worker restart recovers expired leases; no duplicate claims.
- Media cache eviction/cleanup runs without deleting live streams or originals.
- Browser console has no page errors, failed requests, or hydration warnings.

## 6. Rollback

1. Roll the Web Service back to the previous successful release in Render.
2. Keep the additive migration applied; the previous app tolerates the new
   nullable/defaulted columns. Do not drop columns as part of a hurried
   rollback.
3. Re-run the health checks and the smoke set above.
4. If the rollback is caused by the worker, set `PREVIEW_WORKER_DISABLED=1`
   for the rollback window and preserve job rows for diagnosis. Do not delete
   preview sidecars or queue rows.
5. Record the incident, release IDs, migration state, and follow-up owner.

## 7. Remaining blockers after this checklist was written

- Render PostgreSQL credential rotation is **not verified**.
- The production migration status is **unverified**; the Phase 5.1 remediation
  migration must be applied.
- `npm audit` still reports a critical Next.js advisory until the dependency
  update is performed and re-tested.
- Cross-process Delete All protection and distributed rate limiting are not
  implemented; single-instance deployment only.
- WebKit E2E is not executed on this host because `libicu74` and
  `libjpeg-turbo8` are missing. Firefox and Chromium cover browser behavior;
  WebKit remains an unverified browser surface.
- Live MEGA linking E2E is skipped because `MEGA_TEST_EMAIL` /
  `MEGA_TEST_PASSWORD` are absent. Fake-row and disposable-user coverage is
  used instead; real MEGA linking on the production account must be verified
  manually by the owner.

**Verdict: NO-GO until the blockers in §1 and §7 are closed.**
