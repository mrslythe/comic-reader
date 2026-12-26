# Panels: a comic reader for iPhone

A home-screen web app that reads **CBR and CBZ** comics from your **Google Drive**.

- Browse Drive folders (My Drive and Shared with me) and tap a comic to open it
- Streaming (default): comics opened from Drive are removed from the phone after you move on, keeping only the last 1, 3 or 10. Your page is remembered. Choose "Keep every comic" in Settings to save them all for offline reading
- Library that lists every comic in your comics folder on Google Drive (and its subfolders), with a "Continue reading" card and your page saved for every comic. The folder is picked automatically from the first comic you open; change it with "Use as Library" in the Drive browser. Comics not on the phone show a ☁ badge and download when tapped
- Page-by-page mode: swipe or tap the left/right edge to turn pages, pinch or double-tap to zoom, switch between whole page and fit width
- Vertical scroll mode (webtoon style) with pinch zoom
- "Get all" downloads a whole folder to read offline, for example before a flight
- You can also import CBR/CBZ files from the iPhone Files app

Everything runs on the phone. Comics go straight from Google Drive to your phone and never pass through any other server.

## One-time setup

### 1. Turn on GitHub Pages
In this repo: **Settings → Pages → Build and deployment → Source: Deploy from a branch**, then choose branch `Movie-league` and folder `/ (root)` and press **Save**.
After a minute the app is live at `https://mrslythe.github.io/comic-reader/`.

### 2. Create a Google OAuth Client ID (about 5 minutes)
1. Go to <https://console.cloud.google.com/> and create a new project (any name, for example "Panels").
2. Open **APIs & Services → Library**, search for **Google Drive API** and press **Enable**.
3. Open **Google Auth Platform** (or "OAuth consent screen"). Press **Get started** and fill in:
   - App name: `Panels`, plus your email for support
   - Audience: **External**
   - Contact email: yours. Then agree and **Create**.
4. Under **Audience → Test users**, press **Add users** and add your own Gmail address.
5. Under **Clients**, press **Create client**:
   - Application type: **Web application**
   - **Authorized JavaScript origins**: `https://mrslythe.github.io`
   - **Authorized redirect URIs**: `https://mrslythe.github.io/comic-reader/` (with the slash at the end)
   - Press **Create** and copy the **Client ID** (it ends in `.apps.googleusercontent.com`).

This site's Client ID is already built into `js/drive.js`. To use a different one, paste it in the app's Settings, which also shows the exact origin and redirect URI with Copy buttons.

### 3. Install it on your iPhone
1. Open the app's address in **Safari**.
2. Tap **Share → Add to Home Screen**.
3. Open **Panels** from the home screen and tap **Google Drive**, sign in, and open a comic.

Because the app is in Google's "testing" mode for your personal use, Google shows a "Google hasn't verified this app" screen. Tap **Continue**. Google sign-ins from browser apps last one hour. After that, the app asks you to sign in again the next time you browse Drive. Comics already saved on the phone never need a sign-in.

## Good to know
- Saved comics are stored inside the app. Remove one with **Edit** in the library, or all of them in Settings. Deleting the app from the home screen also deletes them.
- Very large comics (several hundred MB) may be too big for older iPhones to unpack.
- Password-protected archives aren't supported.

## Files
- `index.html`, `css/app.css`: layout and styles
- `js/app.js`: library, Drive browser, settings
- `js/reader.js`: the reader and its gestures
- `js/drive.js`: Google sign-in and Drive API
- `js/importer.js`, `vendor/libarchive/`: unpacking CBR/CBZ ([libarchive.js](https://github.com/nika-begiashvili/libarchivejs), MIT)
- `js/db.js`: on-phone storage (IndexedDB)
- `sw.js`, `manifest.webmanifest`: offline support and home-screen install
