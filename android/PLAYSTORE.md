# Google Play internal test

`.github/workflows/android-play.yml` tests, builds and signs the app and gives it to the internal
testers. This page covers the one-time setup and what to do when something goes wrong.

## When a new build appears

- **Every day at 04:17 UTC** from `main`, and on demand with `gh workflow run android-play.yml`. No other
  branch ships to testers.
- **Not before the app is on `main`.** GitHub offers both only once the workflow is there, so there are no
  new builds until then. [The first run](#9-check-the-first-run-from-main-operator) is started by hand.
- **Never without a change to the app.** The workflow compares with the build testers have, which it
  reads from Google Play. Tests, Markdown, the parity table and web texts the app doesn't use don't
  count.
- A newer run replaces a build that isn't uploading yet. A running upload always finishes.

The build number is the time in minutes, so it always rises. The version name ends in the commit,
such as `0.1.0+995eddbcf643`; the app shows it under Settings → App version.

## Setup

**Operator** marks what only a person with the accounts can do. Do the steps in this order.

### 1. Create the upload key (Operator)

Google signs what phones install with a key of its own (Play App Signing). This key only proves that
an upload comes from us.

```bash
umask 077
mkdir -p ~/shepherd-play && cd ~/shepherd-play
openssl rand -hex 24 > password
keytool -genkeypair -keystore upload.jks -alias upload -keyalg RSA -keysize 4096 -validity 10950 \
  -dname "CN=Shepherd" -storepass:file password
```

**Back it up now:** put `upload.jks` and its password together into the password manager. Never put
either into the repository, a chat or a log.

### 2. Give the key to GitHub (Operator)

```bash
base64 < upload.jks | tr -d '\n' | gh secret set PLAY_UPLOAD_KEYSTORE -R erwins-enkel/shepherd
tr -d '\n' < password | gh secret set PLAY_UPLOAD_KEYSTORE_PASSWORD -R erwins-enkel/shepherd
```

Then delete `~/shepherd-play`, once the backup is safe.

### 3. Get the first signed bundle (automatic, started by the Operator)

Google takes the first bundle only by hand. Start a run with `gh workflow run android-play.yml`, open it on
GitHub, and download `shepherd-android-<number>` from its artifacts. Unzip it to get
`app-release.aab`. The run warns that it uploads nothing yet; that is expected.

### 4. Create the app (Operator)

In the [Play Console](https://play.google.com/console), with the Erwins Enkel account:

1. **Create app:** name `Shepherd`, package name `run.shepherd.android`, default language **English (United
   States) – en-US**, app, free. The package name can never change.
2. **Add the German translation** (de-DE) to the store listing. The release notes are sent in both
   languages.

### 5. Upload the first build by hand (Operator)

**Testing → Internal testing → Create new release:**

1. Accept Play App Signing with a key made by Google.
2. Upload `app-release.aab`. The release name fills in once the upload is processed. **Leave it as it is:**
   the workflow reads the commit from it.
3. Paste the release notes, save and release:

```
<en-US>
The first test version of Shepherd for Android.

Please try:
• connecting by QR code (web: Settings → Access)
• reading and answering a session in the chat
• notifications when a session needs you
• starting a new task

There is no terminal in this app. What needs one opens in the browser.
</en-US>
<de-DE>
Die erste Testversion von Shepherd für Android.

Bitte probiert aus:
• Verbinden per QR-Code (Web: Einstellungen → Zugriff)
• eine Session im Chat lesen und beantworten
• Mitteilungen, wenn eine Session euch braucht
• eine neue Aufgabe starten

Ein Terminal gibt es in der App nicht. Was eins braucht, öffnet sich im Browser.
</de-DE>
```

### 6. Invite testers (Operator)

**Internal testing → Testers:** create a list (up to 100 people) and send them the link shown there. The
address must be the one of the Google account on the phone. Testers open the link, accept, and install
from Google Play.

### 7. Create the service account (Operator)

It lets the workflow upload to the tests and nothing else.

1. In the [Google Cloud console](https://console.cloud.google.com), pick or create a project, enable the
   **Google Play Android Developer API** and create a service account without any project role. Create a
   **JSON key** for it.
2. In the Play Console, **Users and permissions → Invite new user:** enter the service account's address.
   Give it no account permissions. Under **App permissions**, add Shepherd with exactly these two:
   **View app information** and **Release apps to testing tracks**.
3. Hand the key to GitHub and delete the file:

```bash
base64 < key.json | tr -d '\n' | gh secret set PLAY_SERVICE_ACCOUNT -R erwins-enkel/shepherd
rm key.json
```

New permissions can take a while to work. From now on everything is automatic.

### 8. Check it (Operator)

- Merge an app change into `main` and run `gh workflow run android-play.yml`. The run ends with "is with
  the testers", and the build shows up in the Play Console with notes in both languages.
- On a real phone, with the build from Google Play: sign in, chat, answer an agent's question, and get a
  notification while the app is closed.

### 9. Check the first run from main (Operator)

Once, right after the Android app landed on `main`. Until then builds came from a branch that no longer
ships. Start it, instead of waiting for the night:

```bash
gh workflow run android-play.yml
gh run list --workflow android-play.yml --limit 1
```

- The run is for `main`, and both jobs are green.
- It ends with "is with the testers". If it says the app didn't change since the last upload, testers
  already have this version; check the next run that builds.
- The Play Console shows the build under **Internal testing**, with notes in English and German.
- The version name ends in a commit of `main`: `git branch -r --contains <commit>` lists `origin/main`.
- A tester's phone gets it as an update of the installed app.
- The next morning there is a run with the event `schedule`.

## Release notes (every pull request that changes the app)

A `feat`, `fix` or `perf` pull request that changes the app adds `android/release-notes/<topic>.json`:

```json
{ "en": "You can now dictate a task.", "de": "Du kannst Aufgaben jetzt diktieren." }
```

One sentence a tester understands, at most 110 characters per language. The check in `android.yml` fails
without it. A build's notes are the files added since the build testers have, newest first, up to Google's
500 characters. Never change an old file; it would not be sent again.

## When something goes wrong

| What the run says                           | What to do                                                                                                                                                                     |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Warning: a secret is missing                | Steps 2 and 7. Until then nothing is uploaded, although the run is green.                                                                                                      |
| **Only a draft** (Google only takes drafts) | The app was never reviewed. The build waits under Internal testing: release it there. To end this for good, finish the app's setup in the Play Console and send it for review. |
| `403` or `401` from Google                  | Check the two permissions of the service account (step 7).                                                                                                                     |
| `CHANGES_ALREADY_IN_REVIEW`                 | Google is reviewing something. Re-run the workflow afterwards.                                                                                                                 |
| "Build … is not higher than …"              | A newer build is already there. Start a new run instead of repeating only the upload.                                                                                          |
| Google refuses the German notes             | Add the German translation (step 4).                                                                                                                                           |

**The upload key is lost or leaked (Operator):** make a new one (step 1), export its certificate with
`keytool -export -rfc -keystore upload.jks -alias upload -file upload_certificate.pem`, and choose
**Request upload key reset** on the Play app signing page. Then repeat step 2. Installed apps aren't
affected. ([Help](https://support.google.com/googleplay/android-developer/answer/9842756))

**The service account leaked (Operator):** delete its key in the Google Cloud console and create a new one
(step 7.3).

## Data safety answers

Apps that are only in the internal test
[don't need this form](https://support.google.com/googleplay/android-developer/answer/10787469). It is
needed for any wider test and may be asked for when the app is sent for review.

The app sends data only to the Shepherd server the user enters, and gets its notifications through Google.
Erwins Enkel receives nothing. Google still counts whatever leaves the phone as "collected" and names no
exception for a user's own server, so these are the cautious answers. **The Operator confirms them before
submitting.**

| Question                      | Answer                                                                                                                          |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Collects data?                | Yes                                                                                                                             |
| Shares data with others?      | No. The user starts every transfer, to a server they chose.                                                                     |
| Messages (other in-app)       | Prompts and replies to agents. Required, app functionality                                                                      |
| Photos, files and documents   | Only what the user attaches to a task. Optional, app functionality                                                              |
| Device or other IDs           | The address Google gives this phone for notifications, and the phone's name. App functionality                                  |
| Encrypted in transit?         | **No.** The app also accepts plain `http` for the phone itself and for Tailscale names, where Tailscale encrypts the connection |
| Can users ask for deletion?   | Yes: sign out in the app and delete the data on their own server                                                                |
| Ads, analytics, crash reports | None                                                                                                                            |
