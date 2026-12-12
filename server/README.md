# Altered station portal service

The part of alteredradio.com that needs a server: station logins, the show list, and the private MP3 files. The pages themselves (`affiliates.html`, `portal.html`, `upload.html`) are static files in the root of this repo, served by GitHub Pages. They call this service over HTTPS.

Runs on Google Cloud: one Cloud Run service, Firestore for data, one private Cloud Storage bucket for audio. No database server to run.

## What it does

- Stations request access, log in, and are blocked until the show team approves them.
- Each show has a unique number. Files are served as `ALT<show>-<break>.mp3` and a whole show as one ZIP.
- Shows can be loaded weeks ahead. Stations see every published show; the public home page sees only the show whose air date has arrived.
- When a show is published, every approved station that asked for it is emailed once (needs a Resend key).

## Run it locally

```bash
cd server
npm install
npm test        # API tests, in-memory data, no Google Cloud needed
npm run dev     # http://localhost:3000, data in memory, files in ./.files
```

## Deploy to Cloud Run (first time)

Replace `PROJECT` and pick a region. Run from the `server/` folder.

```bash
PROJECT=your-project-id
REGION=us-east1
BUCKET=$PROJECT-altered-shows

gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com \
  firestore.googleapis.com secretmanager.googleapis.com --project $PROJECT

# Data. Skip if the project already has a Firestore (Native mode) default database.
# If the default database is taken by something else, create a named one instead
# (add --database=altered) and set FIRESTORE_DATABASE_ID=altered on the service.
gcloud firestore databases create --location=nam5 --project $PROJECT

# Private bucket for the audio. Nothing in it is ever public.
gcloud storage buckets create gs://$BUCKET --project $PROJECT --location $REGION \
  --uniform-bucket-level-access --public-access-prevention

# A service identity with only what it needs.
gcloud iam service-accounts create altered-portal --project $PROJECT
SA=altered-portal@$PROJECT.iam.gserviceaccount.com
gcloud projects add-iam-policy-binding $PROJECT --member serviceAccount:$SA --role roles/datastore.user
gcloud storage buckets add-iam-policy-binding gs://$BUCKET --member serviceAccount:$SA --role roles/storage.objectAdmin

# Secrets.
printf '%s' "$(openssl rand -base64 48)" | gcloud secrets create altered-session-secret --data-file=- --project $PROJECT
printf '%s' "$(openssl rand -hex 16)"    | gcloud secrets create altered-admin-setup-key --data-file=- --project $PROJECT
for s in altered-session-secret altered-admin-setup-key; do
  gcloud secrets add-iam-policy-binding $s --project $PROJECT --member serviceAccount:$SA --role roles/secretmanager.secretAccessor
done

gcloud run deploy altered-portal --source . --project $PROJECT --region $REGION \
  --service-account $SA --allow-unauthenticated --port 3000 \
  --cpu 1 --memory 512Mi --min-instances 0 --max-instances 3 \
  --set-env-vars "GCS_BUCKET=$BUCKET,SITE_URL=https://www.alteredradio.com,ALLOWED_ORIGINS=https://www.alteredradio.com,FIRST_SHOW_NUMBER=101" \
  --set-secrets "SESSION_SECRET=altered-session-secret:latest,ADMIN_SETUP_KEY=altered-admin-setup-key:latest"
```

Health check: `GET /api/health` returns `ok`.

## After the first deploy

1. Put the service URL in `assets/portal-config.js` (`API_BASE`) and merge to `main`.
2. Read the setup key: `gcloud secrets versions access latest --secret altered-admin-setup-key --project $PROJECT`.
3. Open `https://www.alteredradio.com/affiliates.html#setup`, enter the show team email, a password and the setup key. That creates the admin login and opens the upload page. The key works once: after an admin login exists it is refused, and it never changes an existing account. (A one-time marker, `meta/admin_bootstrap` in Firestore, makes sure only one setup can run. If setup was interrupted half way and no admin exists, delete that document and try again.) Every use is logged (`admin setup used`) and, with email on, sent to `NOTIFY_EMAIL` and the admin.
4. Add an "Affiliate Login" link to the site menu.

## Email (optional, turns on automatic delivery notices and password reset)

Add a Resend API key as a secret and bind it:

```bash
printf '%s' "re_..." | gcloud secrets create altered-resend-api-key --data-file=- --project $PROJECT
gcloud secrets add-iam-policy-binding altered-resend-api-key --project $PROJECT --member serviceAccount:$SA --role roles/secretmanager.secretAccessor
gcloud run services update altered-portal --project $PROJECT --region $REGION \
  --update-secrets RESEND_API_KEY=altered-resend-api-key:latest \
  --update-env-vars "EMAIL_FROM=Altered with Fletcher Ford <info@alteredradio.com>,NOTIFY_EMAIL=info@alteredradio.com"
```

`alteredradio.com` has to be a verified sending domain in Resend first (DNS records at GoDaddy). Until then the service runs normally and skips email; the upload page offers a ready-to-send email instead.

## Settings

| Variable | Needed | Meaning |
|---|---|---|
| `SESSION_SECRET` | yes | 32+ characters. Signs login tokens. Changing it logs everyone out. |
| `ADMIN_SETUP_KEY` | yes | Lets the show team create the first admin login at `affiliates.html#setup`. Refused once an admin exists. Forgotten admin password: use "Forgot your password?". |
| `GCS_BUCKET` | yes | Private bucket for the MP3s. |
| `ALLOWED_ORIGINS` | yes | Sites allowed to call the API from a browser, comma separated. |
| `SITE_URL` | yes | Address used in emails. |
| `FIRST_SHOW_NUMBER` | no | Number of the very first show. Default 101. |
| `FIRESTORE_DATABASE_ID` | no | Named Firestore database. Default is the project's default database. |
| `RESEND_API_KEY`, `EMAIL_FROM`, `NOTIFY_EMAIL` | no | Email. See above. |
| `TIME_ZONE` | no | Decides when an air date has arrived. Default `America/Chicago`. |

## Notes

- Each upload request is one MP3, capped at 30 MB (Cloud Run's request limit is 32 MB).
- Login tokens are sent as an `Authorization` header, not a cookie, because the pages and this service are on different sites. Downloads are form posts carrying a separate five-minute token in the body, so it never appears in request logs or browser history. Deploy the service and the pages together: older pages download with `GET ?t=`, which the service no longer accepts.
- Login, sign-up, password and setup requests are rate limited per client address (IPv6 per /48 for login, per /64 otherwise). The service trusts exactly one proxy hop (`trust proxy` = 1), which is right for Cloud Run on its own. If a load balancer is ever put in front of Cloud Run, raise it to 2.
- A station's new delivery address only gets show notices after someone at that address presses the confirmation link (`affiliates.html#delivery=...`). This needs email to be on. Addresses saved before this check existed are not used: notices go to the login email until the station saves and confirms the address again.
- New station requests are emailed a confirmation link (`affiliates.html#confirm=...`, good for two weeks). The `NOTIFY_EMAIL` notice goes out only after it is pressed; if the link cannot be emailed, the notice goes out at once marked "email unverified". The upload page marks stations whose login email is not confirmed (including logins made before this check, until they confirm or reset their password), and approving one takes an explicit "approve anyway" (`force: true` on the API). Anyone can still start a sign-up for any address, which sends that address one confirmation email (sign-up is limited to 10 per 15 minutes and 20 a day per client address, with IPv6 counted per /48 for the daily limit). That email says "Someone asked" and never repeats what the caller typed. All sign-ups together get at most 200 confirmation emails per 24-hour window on each instance. The count is kept in memory only: each running instance has its own, and a new or restarted instance starts from zero, so this is a brake on bulk sending rather than an exact service-wide limit. Over the cap the request is still saved, unconfirmed, and `NOTIFY_EMAIL` gets one notice for that instance's window, not one per request. Known trade-off: someone with 10 or more addresses (IPv4 addresses or IPv6 /48s) can use up the cap within a day, and real stations that sign up after that get no confirmation email that day. They can still prove their address with "Forgot your password?", or the show team can check with them and approve anyway. Deleting a station is logged (`station deleted`).
- After 10 wrong passwords in a row (from any addresses) a login is locked for 15 minutes. A lock that starts within 24 hours of the end of the last one lasts twice as long as it did, up to 24 hours. Tries during a lock that come without a trusted device are not recorded at all, right or wrong, so they neither extend the lock nor reveal anything. Wrong passwords from a trusted device always count, during a lock too.
  - **Who gets in during a lock:** only a browser this login has used before, and only with the right password. Every successful login, password reset or admin setup gives the browser a device token. The token is signed with `SESSION_SECRET` for that one account and a random value. The service stores only a hash of the random value, on that account, and keeps at most 10 per account (the newest). A token is good for 90 days, and each login with it gives a new token for the same device, good for another 90 days. A token for one login does nothing for another. Everyone else gets 429 during a lock, right password or not, and nothing is written. This applies to the show team login too.
  - **How the token travels:** the service offers it as an `HttpOnly; Secure; SameSite=Lax` cookie (path `/api/login`), but with the current setup that cookie does nothing. The pages call this service from another site without credentials, so browsers do not keep or send it. It would only work if the service were moved under the site's own domain and the pages sent credentials. What works today is the copy returned in the login answer: the pages keep it in `localStorage`, next to the login token, and send it with the next login. Like the login token, any script running on the site could read it.
  - **Limits on the token:** a device token is not a password. It only gets past the lock. A device stops being trusted after 5 wrong passwords in a row, so a stolen token cannot be used to guess. Every try is decided and counted in one store step (a Firestore transaction), so tries sent all at once cannot get more than these limits allow. That transaction path has not been run against Firestore: the repo has no Firestore emulator set up, so the tests cover the same logic through the in-memory store only. Logging out of the pages keeps the device token, because a browser that loses it loses its way in during a lock. It is not a login on its own.
  - **Getting in from a new browser:** use "Forgot your password?" (needs email). A reset lifts the lock and forgets every previously trusted browser. Waiting is not enough against someone who keeps at it: a single address can send 10 wrong passwords the moment each lock ends. A login without a trusted browser can therefore be kept locked indefinitely (lock lengths grow to 24 hours and repeat). With email off, the show team then has to lift it in the data store. A trusted browser that gets the password wrong 5 times in a row during such an attack loses its trust too.
  - **Guessing limits:** each address (IPv4 address, or IPv6 /48 for login) gets 10 login tries per 15 minutes on each running instance, right or wrong. A try that carries a device token the login still trusts is counted per device instead (also 10 per 15 minutes), so a neighbour on a shared address (carrier NAT, the same /48) cannot use up a trusted browser's tries. Forged tokens, and tokens for other logins, fail the signature check before anything is read and are counted per address. A signed token the login no longer trusts (dropped, pushed out by newer ones, or from before a reset) is counted both per device and per address. Only one token per request is looked at. Until a login is locked, each address can guess against it, which is why long passwords matter, especially for the show team.
  - **What a lock reveals:** a locked login answering 429 tells whoever sent those wrong passwords that the email has a login (sign-up's 409 already reveals that).
- A station gets at most 5 delivery-address confirmation emails in 24 hours. With email off, a new delivery address is refused (503) before anything is counted.
- `GET /api/current-show` is kept in memory for a minute per instance and limited to 60 requests a minute per address. Saving, uploading or publishing a show clears the copy only on the instance that took the change, so other instances can serve the old show for up to a minute. Browsers may keep the answer another 10 seconds (`max-age=10`).
- Not built: pushing files to a station's own FTP server.
- The Firestore and Cloud Storage adapters have not been run against a real project yet; the tests use the in-memory and local-folder adapters.
