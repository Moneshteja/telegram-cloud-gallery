# Telegram Cloud Gallery

A private photo and video gallery that shows the media a Telegram **bot** or a **Telegram account** can see, grouped by date like a photo library.

- **Web app (GitHub Pages):** https://moneshteja.github.io/telegram-cloud-gallery/
- **Android APK download:** https://moneshteja.github.io/telegram-cloud-gallery/download.html (also in GitHub Releases: https://github.com/Moneshteja/telegram-cloud-gallery/releases/latest)
- **Web app (Cloudflare mirror):** https://cloud-gallery-n73rxn.freebuff.site
- **Sign in:** the owner uses the owner details. Anyone can create a normal account on the sign-in page. Passwords need 8 or more characters, with an uppercase letter, a lowercase letter and a number.
- **Where data lives:** after sign-in, everything stays in the user's own browser (bot token, Telegram sessions, chat list, media list, previews, cached files). The server only keeps sign-in accounts and sign-in details (time, IP address, browser text).
- **Android:** the APK (version 3.0) is the full website in an Android app. It has every feature of the site: sign-in, Telegram account login, bot login, chat sync, gallery, video player and backup. It opens https://moneshteja.github.io/telegram-cloud-gallery/ inside the app and adds saving of downloads to the phone's Downloads folder and a file picker for Backup. The GitHub Actions workflow builds the APK on each push to `main`.
- **iPhone / iPad:** no app. Use the website in Safari.

## Use the website or the app

1. Open https://moneshteja.github.io/telegram-cloud-gallery/ (or open the app) and sign in or create an account.
2. For a bot: in Telegram open **@BotFather**, send `/newbot`, follow the steps, copy the token (`123456789:AA…`), add the bot to your group or channel, then open **Connections** and connect the bot. The token is saved only in this browser (or in the app).
3. For a full chat history: open **Connections** → **Add account** and sign in with a Telegram phone number and login code. The session is saved only in this browser (or in the app).
4. Pick the chats you want and press **Sync new**. The app reads posts straight from Telegram and keeps them in its own database (IndexedDB).

### Gallery

- Photos, videos and files show newest first, grouped by day.
- Filter with All / Photos / Videos, date presets, From / To dates, or search captions.
- Tap an item to open the viewer. The Download button saves the file to the device.
- On a phone, the video player has swipe seek, swipe up for brightness (left) and volume up to 400% (right), double-tap play/pause, zoom modes and a Lock button.
- **Sync new** asks Telegram for new posts. Telegram keeps bot updates for 24 hours only, so open the site often.
- **Connections** manages local bots and Telegram accounts. Removing an account or bot deletes its local data.
- **Backup** sends folders from this device to a Telegram chat through a local bot or a Telegram account, straight from the browser (or the app).
- **Log out** clears this browser's data and ends the session.

## Bot limits (Telegram rules)

- A Telegram bot can download files up to **20 MB**. Photos and videos sent by a bot are limited by this.
- Posts older than 24 hours, or before the bot joined, are not sent to the bot. Use the Telegram account login to read full chat history.
- A bot with a webhook set cannot use polling. Remove the webhook first.
- In a group, make the bot an admin or turn off privacy mode in @BotFather (`/setprivacy` → Disable). In a channel the bot must be an admin.

## Accounts and sign-in details

- Anyone can self-register at the sign-in page (`POST /api/register`). New accounts are always normal users.
- The owner creates admin accounts through the Users page. Admins can see and remove all accounts except their own and the owner's. The owner account lives in `AUTH_CONFIG` and is not in the list.
- For each created account the server stores: username, password hash, role, created time, last sign-in time, last sign-in IP address and browser text, plus the last 20 sign-ins. The owner and admins see this in **Users**.
- Nothing else is sent to the server. Bot tokens, Telegram sessions, chat lists, media lists, previews and files stay in each user's browser.

## How it is hosted

Two parts:

1. **Static page files** (GitHub Pages): `https://moneshteja.github.io/telegram-cloud-gallery/` serves the files built from `web/src/`. The repository `Moneshteja/telegram-cloud-gallery` holds the source; the GitHub Actions workflow `.github/workflows/pages.yml` runs `npm ci`, `npm run build:web` with `CG_API_BASE` set to the Cloudflare address, builds the Android APK, and publishes the built files plus the APK download page (`download.html` and `CloudGallery.apk`). All page paths are relative, so they work under the `/telegram-cloud-gallery/` folder.
2. **Sign-in server** (Cloudflare through Freebuff Sites): `web/worker/index.mjs` serves the sign-in API (`/api/login`, `/api/register`, `/api/logout`, `/api/session`, `/api/users`). It only uses the D1 `settings` table for the user list. It does not store bots, sessions, media or files.

The GitHub Pages page calls the Cloudflare API by its full address. Sign-in uses a signed token kept in the browser (`Authorization: Bearer …`) instead of a cookie, so browsers that block cross-site cookies (Safari on iPhone) still work. Cross-origin calls are allowed only from `https://moneshteja.github.io` (which covers the `/telegram-cloud-gallery/` page; add more with the `ALLOWED_ORIGINS` environment value, comma-separated). The Cloudflare site also serves the same app at its own address.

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

GitHub Pages deploy: push to `main` in `Moneshteja/telegram-cloud-gallery`, or run the **Deploy web app to GitHub Pages** workflow by hand. The same workflow builds the APK and puts it on the download page and in the `apk-v3.0` release.

### Android APK build

```bash
bash android/build-apk.sh   # needs JDK 17+ and Android SDK; writes dist/CloudGallery.apk
```

- The app (`android/java/com/cloudgallery/app/MainActivity.java`) is a WebView of the website. It loads `https://moneshteja.github.io/telegram-cloud-gallery/`, so new site features arrive in the app without a new APK build.
- The shell adds: saving `<a download>` files to the phone's Downloads folder (the page's Download buttons and backups), a file picker for Backup, and full-screen video.
- The signing key copy `android/keystore/cloudgallery.jks.b64` is in the repo so every build has the same signature and installs over the old app. The key password is in the build script.
- Bump `versionCode` and `versionName` in `android/AndroidManifest.xml` for each APK release.

### Local test

`web/dev-test/` has a fake Telegram Bot API server and a local Wrangler config for the old local server flow. `register-test.mjs` tests the sign-in worker.

## Legacy files in this repo

The Next.js server (`app/`, `lib/`, `components/`) is the earlier phone-number version and is not used by the hosted website. Build it with `npm run build:next`.

`mobile/` is the source of the earlier on-device bot-only app (version 2.4). The APK no longer uses it; the app now shows the website.
