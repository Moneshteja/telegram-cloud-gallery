# Security review

## Findings

| # | Severity | File | Vulnerability | Status |
|---|----------|------|---------------|--------|
| 1 | HIGH | `android/keystore/cloudgallery.jks`; `android/build-apk.sh` | Committed Android signing private key and hardcoded password (`cloudgallery`) | Fixed in tree; key still needs rotation |
| 2 | HIGH | `app/api/media/route.ts`; `app/api/file/[id]/route.ts` | Legacy unauthenticated media enumeration and file retrieval | Fixed: legacy Next.js server deleted |
| 3 | MEDIUM | `web/worker/index.mjs` | No limit on sign-in and sign-up tries; bots could guess passwords | Fixed: per-IP rate limits |
| 4 | MEDIUM | `web/worker/index.mjs` | No security headers (CSP, HSTS, frame and type protection) | Fixed |
| 5 | LOW | `package.json` | Unused `next` and `telegram` packages and legacy server code (5 npm audit alerts) | Fixed: code and packages removed, 0 alerts |

## Remediation

### Finding 1 — Android signing key

- Removed the committed keystore and its base64 copy from the current tree.
- Added `android/keystore/*.jks`, `*.jks.b64`, `*.keystore` to `.gitignore`.
- `android/build-apk.sh` no longer contains a hardcoded password. It reads the key from `ANDROID_SIGNING_KEYSTORE` (path) or `ANDROID_SIGNING_KEYSTORE_BASE64` (base64) plus `ANDROID_SIGNING_KEYSTORE_PASSWORD` (and optional `ANDROID_SIGNING_KEY_ALIAS`).
- If no key is supplied, the script generates a throwaway dev key and prints a warning; that APK must not be shipped.
- The GitHub Pages workflow keeps deploying the web app. The APK build step is `continue-on-error`, and APK artifact/release upload is skipped when no APK was produced, so web deploys are not blocked while signing secrets are unavailable.
- History was not rewritten; the old key remains recoverable from public Git history. **The owner must rotate it** and configure `ANDROID_SIGNING_KEYSTORE_BASE64` / `ANDROID_SIGNING_KEYSTORE_PASSWORD` in repository secrets before shipping APK updates. Existing installs signed with the compromised key will need reinstalling.

### Finding 2 — Legacy Next.js API routes

- The legacy Next.js server was deleted from the repository: `app/api/**`, `app/layout.tsx`, `app/page.tsx`, `next.config.ts`, old server files in `lib/` and old UI files in `components/`.
- Only files still used by the web and mobile builds remain: `app/globals.css`, `components/Spinner.tsx`, `components/icons.tsx`, `lib/format.ts`.
- The routes `/api/media` and `/api/file/[id]` no longer exist. The hosted site uses only the static web app (GitHub Pages) and the Cloudflare worker (`web/worker/index.mjs`).

### Finding 3 — Rate limits on sign-in and sign-up

- `web/worker/index.mjs` counts tries per IP address in the D1 `rate_limits` table (created on first use, keyed by `CF-Connecting-IP`).
- Sign-in (`/api/login`): 30 tries per 10 minutes. Sign-up (`/api/register`): 20 per 60 minutes.
- Over the limit the worker answers `429` with a `Retry-After` header.
- Checked locally with the SQLite D1 mock: the 21st register try got `429`.
- The counter table stores only a key made from the IP address, a count and a reset time. No other personal data is kept there.

### Finding 4 — Security headers

- `withSecurityHeaders` adds these headers to API responses, page files, redirects and error responses:
  - `Content-Security-Policy` (scripts from self only; frames blocked; objects blocked)
  - `X-Frame-Options: DENY`
  - `X-Content-Type-Options: nosniff`
  - `Referrer-Policy: no-referrer`
  - `Permissions-Policy: camera=(), microphone=(), geolocation=()`
  - `Strict-Transport-Security: max-age=31536000; includeSubDomains`

### Finding 5 — Unused packages and code

- Removed `next` and `telegram` from `package.json` and removed the `dev`, `start` and `build:next` scripts.
- `npm audit --omit=dev` now reports 0 vulnerabilities (5 before).
- The temporary rate-limit workflow ran the build, typecheck, register test and audit on GitHub, and all passed.

### Other controls in place (checked, no change needed)

- Passwords are hashed with PBKDF2-SHA256 (100,000 iterations, random 16-byte salt) and compared in constant time.
- Each user can read only their own rows in `/api/tg`; the owner account is not in the user list.
- POST and DELETE calls must come from the same site or an allowed origin; CORS allows only listed origins.
- Wrong-sign-in messages do not say if a username exists. Unexpected errors are logged on the server only; the browser gets a generic message. Debug mode is off.
- No API keys or secrets are in the repository.

## Owner actions still open

These steps cannot be done from the repository and must be done by the owner:

1. **Cloudflare — `AUTH_CONFIG`:** make sure the site secret `AUTH_CONFIG` has a strong `password` and `sessionSecret` (JSON: `username`, `password`, `sessionSecret`). Rotate it if it was ever shared; this ends all old sessions.
2. **Cloudflare — D1 backups:** turn on Time Travel and scheduled daily backups for the `DB` database in the Cloudflare dashboard.
3. **Cloudflare — HTTPS:** turn on Always Use HTTPS for the site address (HSTS is already sent by the worker). Keep TLS mode on Full (strict) if a custom domain is used.
4. **Cloudflare — redeploy the worker:** build `npm run build:web` and deploy `web-dist/site.manifest.json` (preview, then production). GitHub Pages only deploys the static files.
5. **Cloudflare — optional cleanup:** delete old D1 media rows, chat rows and R2 files from earlier versions; the current worker does not read them. Set `ALLOWED_ORIGINS` only if the page is served from another address.
6. **GitHub / Android — rotate the signing key** from Finding 1 and add the new keystore to repository secrets.
