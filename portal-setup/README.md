# Altered station portal: setup

The station login (`affiliates.html`), station portal (`portal.html`) and show upload page (`upload.html`) are plain pages on this site. Accounts, show data and the MP3 files live in a Supabase project. Until that project is connected, the three pages show a "being set up" notice and the home page keeps its built-in text.

## One-time setup

1. Create a Supabase project (supabase.com). Any name; pick a US region.
2. In the project, open **SQL Editor**, paste all of `setup.sql` from this folder, and run it.
3. In **Authentication > URL Configuration**, set the Site URL to `https://www.alteredradio.com` and add `https://www.alteredradio.com/affiliates.html` to the redirect URLs.
4. In **Project Settings > API**, copy the Project URL and the `anon` public key into `assets/portal-config.js`.
5. On the live site, open `affiliates.html`, use **Request access** with your own email, and confirm the email.
6. Back in the SQL Editor, run the last line of `setup.sql` with your email filled in. That makes you the admin.
7. Add an "Affiliate Login" link to the site menu.

## How it works

- Each show gets the next free show number. `FIRST_SHOW_NUMBER` in `assets/portal-config.js` sets the number of the very first show.
- Files are stored as `<show number>_<air date>/ALT<show number>-<break>.mp3`, for example `101_2026-12-06/ALT101-01.mp3`.
- Stations request access on the login page. They see nothing until approved on the upload page.
- Stations see published shows only. Drafts are visible to the admin alone.
- The home page shows the published show whose air date has arrived, so loading shows weeks ahead never changes the public site early.
- "Email Stations About This Show" on the upload page opens a ready-to-send email to every approved station that asked for new-show emails.

## Not built yet

- Sending the new-show email with no button press.
- Pushing files to a station's own FTP server.
