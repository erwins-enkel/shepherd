---
title: Shepherd for Android
description: Install the native Android app, pair it with your server, and see what it does on a phone, tablet or foldable and what still needs the browser.
---

Shepherd has a native app for Android 10 and newer. It is modelled on the iPhone app and built
around the chat: you read what an agent says, answer it, and take its work to the merge.

## Get the app

The app is in a **closed test on Google Play**. Only invited testers can install it there; there is
no public download yet.

Anyone can build it from source. You need JDK 21 and the Android SDK:

```bash
cd android
./gradlew :app:assembleDebug
adb install app/build/outputs/apk/debug/app-debug.apk
```

[`android/README.md`](https://github.com/erwins-enkel/shepherd/blob/main/android/README.md) lists the
SDK packages.

Builds from Google Play say when a newer version is there, above the session list and under
**Settings → App version**. A build of your own doesn't check.

## Connect it to your server

1. In the web app, open **Settings → Access → Connect phone → Show QR code**.
2. In the app, choose **Connect with QR code** and scan it.

You can also type the address and password. The phone must be able to reach the server, for example
through Tailscale. See
[Connect the iPhone or Android app with a QR code](/getting-started/#connect-the-iphone-or-android-app-with-a-qr-code).

Add as many servers as you like. Their sessions share one list. **Rename** in the settings gives a
server a name of your own.

Use Shepherd 2.14 or newer on the server. Push notifications and answering terminal prompts from the
phone need it.

## What you can do

- **Needs you:** the herd starts with the sessions that wait for you. Answer a question, have red CI
  fixed or merge a ready pull request right in the list. A merge still asks you to confirm. Pull
  requests that Shepherd fixes or merges by itself aren't listed there. If something couldn't be
  checked, the heading says so.
- **Sessions:** below that, what works on its own takes one line each, then come the other groups.
  The line at the top counts the herd and shows the usage window that is nearest to its limit.
- **Repos and Menu:** pick a repository, group by it or open its settings under **Repos**. **Menu** has
  usage, the filters for status and origin, finished sessions, owed steps, servers and settings.
- **Command bar:** finds sessions, repositories and actions. Tap the magnifying glass or pull the
  list down.
- **Shelve:** press and hold a session, or open its menu, to put it aside. The command bar does it for the
  open session. It waits in a folded
  **Shelved** group at the bottom until you unshelve it, also when you shelved it in the browser.
- **Chat:** read the conversation, reply with text, photos, files or your voice, and send saved
  steers.
- **Questions and prompts:** answer an agent's questions and permission prompts with buttons.
- **Plans and epics:** review and approve plans, edit the build queue, start and steer epics.
- **Next, finished and owed:** one list for all servers. Start or queue several issues at once, edit tasks
  that wait, and hand the steps a merged pull request left open to an agent.
- **Pull requests:** see what CI and the reviews say, then merge. A session's PR tab lists every
  check; from there you create or close the pull request, change its draft state or request a review.
- **Recaps:** open a session's recap with its visual blocks and changed files. Diagrams show as text.
- **Continue with:** go on with another CLI or model, or move a session to a connected machine.
- **New tasks:** start them with options and attachments, here or on a connected machine.
- **Connected machines:** handle their sessions like the server's own: merge, end, decide on plans,
  answer review comments. You shelve them, and control their epics, on the machine itself.
- **Settings:** repository settings, usage, and updates of the server and its tools.

## Notifications

The app asks for permission after the first connection and then registers with each server by itself.
There is nothing to set up on the server. Choose the kinds of notifications per server in the app's
settings. Phones without Google services get none.

Android stops notifications for an app you force-stop in the system settings, until you open it again.

## Tablets and foldables

On a tablet or an unfolded foldable, the session list stays beside the open session. Folding,
unfolding and rotating keep the open session, its tab and the text you were writing.

## Accessibility

The app works with TalkBack and with Android's largest font size. What a swipe or a long press does
on a session is also available as a TalkBack action.

## What still needs the browser

- The terminal. The app has no terminal view; where you need one, it opens the session in the browser.
- The server's own settings, apart from the repository settings.
