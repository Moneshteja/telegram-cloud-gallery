# Security review

## Findings

| # | Severity | File | Lines | Vulnerability | Confidence |
|---|----------|------|-------|---------------|------------|
| 1 | HIGH | `android/keystore/cloudgallery.jks`; `android/keystore/cloudgallery.jks.b64`; `android/build-apk.sh` | `android/build-apk.sh:34,78-95` (original) | Committed Android signing private key and hardcoded password (`cloudgallery`) | 10/10 |
| 2 | HIGH | `app/api/media/route.ts`; `app/api/file/[id]/route.ts` | `10-65`; `16-29` | Legacy unauthenticated media enumeration and file retrieval | 9/10 |

## Remediation

### Finding 1 — Android signing key

- Removed the committed keystore and its base64 copy from the current tree.
- Added `android/keystore/*.jks`, `*.jks.b64`, `*.keystore` to `.gitignore`.
- `android/build-apk.sh` no longer contains a hardcoded password. It reads the key from `ANDROID_SIGNING_KEYSTORE` (path) or `ANDROID_SIGNING_KEYSTORE_BASE64` (base64) plus `ANDROID_SIGNING_KEYSTORE_PASSWORD` (and optional `ANDROID_SIGNING_KEY_ALIAS`).
- If no key is supplied, the script generates a throwaway dev key and prints a warning; that APK must not be shipped.
- The GitHub Pages workflow keeps deploying the web app. The APK build step is `continue-on-error`, and APK artifact/release upload is skipped when no APK was produced, so web deploys are not blocked while signing secrets are unavailable.
- History was not rewritten; the old key remains recoverable from public Git history. Rotate it and configure `ANDROID_SIGNING_KEYSTORE_BASE64` / `ANDROID_SIGNING_KEYSTORE_PASSWORD` in repository secrets before shipping APK updates. Existing installs signed with the compromised key will need reinstalling.

### Finding 2 — Legacy Next.js API routes

- The Next.js server (`app/`, `lib/`, `components/`) is legacy and is not used by the hosted website (GitHub Pages + Cloudflare worker). Its routes are only reachable when someone runs that server locally.
- No change was made to bind the dev server to localhost, because this repository's dev/preview flow runs on `0.0.0.0` and the legacy server is not deployed. The routes remain as they are; do not expose this legacy server on a public host without adding authentication.
- If the legacy server is ever deployed, add authentication to `/api/media` and `/api/file/[id]` first.
