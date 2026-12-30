# Telegram Cloud Gallery

A private photo and video gallery that shows the media a Telegram **bot** or a **Telegram account** can see, grouped by date like a photo library.

- **Web app (GitHub Pages):** https://moneshteja.github.io/telegram-cloud-gallery/
- **Web app (Cloudflare mirror):** https://cloud-gallery-n73rxn.freebuff.site
- **Sign in:** the owner uses the owner details. Anyone can create a normal account on the sign-in page. Passwords need 8 or more characters, with an uppercase letter, a lowercase letter and a number.
- **Where data lives:** bot tokens, media lists, previews and cached files stay in the user's own browser. Telegram account logins (sessions) and chosen chats are saved, encrypted, to the signed-in site account (`/api/tg`), so the same Telegram accounts show on every device where the user signs in. The server also keeps sign-in accounts and sign-in details (time, IP address, browser text).
- **Android:** the APK in `android/` (built from `mobile/`) is a separate on-device app. It needs no server at all.
- **iPhone / iPad:** no app. Use the website in Safari.

## Use the website

1. Open https://moneshteja.github.io/telegram-cloud-gallery/ and sign in or create an account.
2. For a bot: in Telegram open **@BotFather**, send `/newbot`, follow the steps, copy the token (`123456789:AA…`), add the bot to your group or channel, then open **Connections** in the site and connect the bot. The token is saved only in this browser.
3. For a full chat history: open **Connections** → **Add account** and sign in with a Telegram phone number and login code. The session is saved to your sign-in account, so other devices you sign in to see the same Telegram account. Media still syncs per device.
4. Pick the chats you want and press **Sync new**. The browser reads posts straight from Telegram and keeps them in its own database (IndexedDB).

### Gallery

- Photos, videos and files show newest first, grouped by day.
- Filter with All / Photos / Videos, date presets, From / To dates, or search captions.
- Tap an item to open the viewer. The Download button saves the file to the device.
- On a phone, the video player has swipe seek, swipe up for brightness (left) and volume up to 400% (right), double-tap play/pause, zoom modes and a Lock button.
- **Sync new** asks Telegram for new posts. Telegram keeps bot updates for 24 hours only, so open the site often.
- **Connections** manages local bots and Telegram accounts. Removing an account or bot deletes its local data.
- **Backup** sends folders from this device to a Telegram chat through a local bot or a Telegram account, straight from the browser.
- **Log out** clears this browser's gallery data and ends the session.

## Bot limits (Telegram rules)

- A Telegram bot can download files up to **20 MB**. Photos and videos sent by a bot are limited by this.
- Posts older than 24 hours, or before the bot joined, are not sent to the bot. Use the Telegram account login to read full chat history.
- A bot with a webhook set cannot use polling. Remove the webhook first.
- In a group, make the bot an admin or turn off privacy mode in @BotFather (`/setprivacy` → Disable). In a channel the bot must be an admin.

## Accounts and sign-in details

- Anyone can self-register at the sign-in page (`POST /api/register`). New accounts are always normal users.
- The owner creates admin accounts through the Users page. Admins can see and remove all accounts except their own and the owner's. The owner account lives in `AUTH_CONFIG` and is not in the list.
- For each created account the server stores: username, password hash, role, created time, last sign-in time, last sign-in IP address and browser text, plus the last 20 sign-ins. The owner and admins see this in **Users**.
- Telegram accounts (sessions and chosen chats) are saved per site account through `/api/tg`, encrypted with a key made from `sessionSecret`. Each user can read only their own. Bot tokens, media lists, previews and files stay in each user's browser.

## Security

- **Passwords:** stored only as PBKDF2-SHA256 hashes (100,000 iterations, random salt). Plain passwords are never saved.
- **Sign-in limits:** sign-in allows 30 tries per 10 minutes per IP address; sign-up allows 20 per hour per IP address. Over the limit the worker answers `429` with `Retry-After`. Counters live in the D1 `rate_limits` table.
- **Security headers:** every worker response (API, page files, redirects, errors) sends Content-Security-Policy, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Permissions-Policy` (camera, microphone and location off) and `Strict-Transport-Security` (HSTS, one year).
- **Origins:** cross-origin calls are allowed only from `https://moneshteja.github.io` (plus `ALLOWED_ORIGINS` if set). POST and DELETE calls must come from the same site or an allowed origin.
- **Errors:** unexpected server errors are written to the Cloudflare log only. The browser gets a short generic message with no stack trace or file details. Debug mode is off.
- **Old code removed:** the unused Next.js server (`app/api`, old pages, old server `lib/` and `components/`) and the `next` and `telegram` packages were deleted. `npm audit --omit=dev` reports 0 vulnerabilities.

## Owner checklist (do these in Cloudflare and GitHub)

1. **Secret `AUTH_CONFIG`** on the Cloudflare site (Settings → Environment variables / secrets): JSON with `username`, `password`, `sessionSecret`. Without it login answers `503`. To end all old sessions, change the password or `sessionSecret` there and sign in again.
2. **Variable `ALLOWED_ORIGINS`** (optional): comma-separated extra page addresses that may call the API. The default allows `https://moneshteja.github.io` only.
3. **Daily backups:** turn on D1 Time Travel / scheduled backups in the Cloudflare dashboard for the `DB` database. Cloudflare keeps these only after you turn them on.
4. **HTTPS:** turn on **Always Use HTTPS** (and Automatic HTTPS Rewrites) for the site address in Cloudflare. The worker also sends HSTS.
5. **Redeploy the worker** after worker changes: build with `npm run build:web` (no `CG_API_BASE`), then deploy `web-dist/site.manifest.json` to the Cloudflare site (preview first, then production). The GitHub Pages workflow deploys only the static page files.
6. **Old data cleanup (optional):** old D1 media rows, chat rows and R2 files from earlier versions are no longer read and can be deleted.
7. **Android signing key:** rotate the old keystore, then set the GitHub secrets `ANDROID_SIGNING_KEYSTORE_BASE64` and `ANDROID_SIGNING_KEYSTORE_PASSWORD` (see `SECURITY-REVIEW.md`).

## How it is hosted

Two parts:

1. **Static page files** (GitHub Pages): `https://moneshteja.github.io/telegram-cloud-gallery/` serves the files built from `web/src/`. The repository `Moneshteja/telegram-cloud-gallery` holds the source; the GitHub Actions workflow `.github/workflows/pages.yml` runs `npm ci`, `npm run build:web` with `CG_API_BASE` set to the Cloudflare address, and publishes the built files. All page paths are relative, so they work under the `/telegram-cloud-gallery/` folder.
2. **Sign-in server** (Cloudflare through Freebuff Sites): `web/worker/index.mjs` serves the sign-in API (`/api/login`, `/api/register`, `/api/logout`, `/api/session`, `/api/users`). It uses the D1 `settings` table for the user list and for the encrypted Telegram account sync (`tg:<username>`), and the D1 `rate_limits` table for sign-in and sign-up limits. Both tables are created on first use. It does not store bots, media or files.

The GitHub Pages page calls the Cloudflare API by its full address. Sign-in uses a signed token kept in the browser (`Authorization: Bearer …`) instead of a cookie, so browsers that block cross-site cookies (Safari on iPhone) still work. Cross-origin calls are allowed only from `https://moneshteja.github.io` (which covers the `/telegram-cloud-gallery/` page) (add more with the `ALLOWED_ORIGINS` environment value, comma-separated). The Cloudflare site itself also serves the same app at its own address.

Environment and secrets for the Cloudflare site:

- **Secret** `AUTH_CONFIG`: JSON with `username`, `password` and `sessionSecret`. Not in this repo. Changing it ends old sessions.
- **Binding** `DB` (D1): only the `settings` table is used now (user list with sign-in details).
- The old D1 media rows, chat rows and R2 files from earlier versions are no longer read. They can be deleted later if wanted.

### Build, test, deploy

```bash
npm ci
npm run build:web        # writes web-dist/assets, web-dist/worker.mjs, web-dist/site.manifest.json
npm run typecheck
node web/dev-test/register-test.mjs   # worker test (uses web-dist/worker.mjs and a SQLite D1 mock)
```

For GitHub Pages the build sets `CG_API_BASE`:

```bash
CG_API_BASE=https://cloud-gallery-n73rxn.freebuff.site npm run build:web
```

Cloudflare deploy: the site ID is in `web/site.json`. Deploy the manifest `web-dist/site.manifest.json` with the Sites tool to `preview` first, then `production`. Build without `CG_API_BASE` for that deploy (the page and API share the same address).

GitHub Pages deploy: push to `main` in `Moneshteja/telegram-cloud-gallery`, or run the **Deploy web app to GitHub Pages** workflow by hand. Set the Pages source to **GitHub Actions** (done by `GITHUB_CREATE_OR_UPDATE_GITHUB_PAGES_SITE` once).

### Local test

`web/dev-test/` has a fake Telegram Bot API server and a local Wrangler config for the old local server flow. `register-test.mjs` tests the sign-in worker.

## Other files in this repo

- **Old Next.js server — removed.** The earlier phone-number (GramJS) server was deleted: `app/api/**`, the old Next.js pages (`app/layout.tsx`, `app/page.tsx`), `next.config.ts`, the old server code in `lib/` and the old UI files in `components/`. The `next` and `telegram` packages and the `build:next` script were removed too. Only files still used by the web and mobile builds remain: `app/globals.css`, `components/Spinner.tsx`, `components/icons.tsx`, `lib/format.ts`. Do not bring the old server back; the hosted site uses only the static web app and the Cloudflare worker.
- **Android APK** (`android/`, `mobile/`): the on-phone bot app. Build it with `bash android/build-apk.sh`. The signing keystore and built APK are not in this repo. For release builds, supply the signing key through `ANDROID_SIGNING_KEYSTORE` / `ANDROID_SIGNING_KEYSTORE_BASE64` and `ANDROID_SIGNING_KEYSTORE_PASSWORD` (see `SECURITY-REVIEW.md`).
