# Shepherd for Android

A native app for running Shepherd from an Android phone, modelled on the iPhone app
(`native/Apps/ShepherdIOS`). It is chat only: it has no terminal and never opens a `/pty`
connection. It runs on phones, tablets and foldables. How far it is from the iPhone app is in the
[parity table](#parity-with-the-iphone-app); what operators need to know is on
[docs.shepherd.run/android](https://docs.shepherd.run/android/).

## Requirements

- JDK 21. Gradle finds it even when another `java` comes first on the `PATH`.
- Android SDK with `platforms;android-37.2` and `build-tools;37.0.0`, and `ANDROID_HOME` pointing at
  it.

Bun is not needed to build the app.

## Layout

| Path             | Contents                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app/`           | The Compose app: `server/` holds sign-in, storage and connections, `herd/` the rules for groups, badges and progress, `commands/` the command bar's search, pins and pull, `chat/` the conversation, its Markdown and drafts, `steers/` the saved steers, `prompts/` questions and terminal prompts, `actions/` what the operator does to a session, `merge/` the rules for pull requests and artifacts, `task/` the new task with its draft and attachments, `machines/` the words for where a task runs and the tasks that wait, `queues/` what could start next, what is finished and what is still owed, `push/` the notifications, `ui/` the screens |
| `client/`        | The generated API client, its JSON settings and helpers the contract can't express                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `build-logic/`   | The Gradle task that turns `ui/messages` into string resources                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `parity/`        | What the iPhone app does and how far Android is, one file per area                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `release-notes/` | What testers read in Google Play, one file per change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

## Build and test

From `android/`:

```bash
./gradlew :app:assembleDebug                                     # app/build/outputs/apk/debug/
./gradlew :app:testDebugUnitTest :client:test :build-logic:test  # all unit tests
./gradlew :app:testDebugUnitTest --tests '*ServerAddressTest'    # one class
./gradlew :app:lintDebug
./gradlew :client:validateContract                               # OpenAPI Generator's validation
```

`.github/workflows/android.yml` runs all of it on pull requests that touch the app or the contract, and
builds the release bundle too.

**The debug build is "Shepherd Dev"** (`run.shepherd.android.dev`). It installs next to the version from
Google Play. With both installed, Android asks which one opens a pairing link.

**The release build is minified.** Without an upload key it is unsigned:

```bash
./gradlew :app:bundleRelease                                     # app/build/outputs/bundle/release/
```

What only breaks there won't show up in a debug build, so try a change to libraries, serialization or push
in a release build as well. To install one, sign it with a throwaway key through
`PLAY_UPLOAD_KEYSTORE_FILE` and `PLAY_UPLOAD_KEYSTORE_PASSWORD` (alias `upload`) and run
`:app:assembleRelease`.

## Builds for testers

`.github/workflows/android-play.yml` uploads builds to the internal test on Google Play.
[PLAYSTORE.md](PLAYSTORE.md) has the setup, the keys and what to do when an upload fails.

**A `feat`, `fix` or `perf` pull request that changes the app adds a release note** for testers:
`release-notes/<topic>.json` with one sentence in English and German.

## Try it against a server of your own

Start a throwaway server as described in `.claude/skills/verify/SKILL.md`, then forward its port into
the emulator. The app accepts plain http only for the device itself and for Tailscale names, so
`10.0.2.2` doesn't work.

```bash
adb reverse tcp:<port> tcp:<port>
adb install -r app/build/outputs/apk/debug/app-debug.apk
adb shell am start -n run.shepherd.android.dev/run.shepherd.android.MainActivity  # then enter http://localhost:<port>
```

To pair without a camera, open the link behind the QR code (Settings → Access). The inner quotes keep
the device's shell from splitting it at the `&`:

```bash
adb shell "am start -a android.intent.action.VIEW -d 'shepherd://pair?server=<encoded address>&code=<code>' run.shepherd.android.dev"
```

## Sign-in and what is stored

- **One way in, three doors:** the in-app scanner, a `shepherd://pair` link from the system camera, and
  address with password all end in one access token. Every sign-in adds a server. A link to one that is connected is refused.
- **Storage:** tokens are encrypted with a key that can't leave the Android Keystore. They and the
  server list live in `noBackupFilesDir`, and the rules in `res/xml` keep all app data out of backups
  and phone-to-phone transfers.
- **Logs:** never log a token, password, pairing code, response body or JSON error. JSON errors quote
  the text they failed on.
- **State belongs to a server:** `ServerConnection` owns everything known about one server and ends
  with it. `Servers` holds the list.
- **Disconnect or remove:** a disconnected server leaves the list but keeps its token, drafts and
  notifications. Removing one revokes the token and deletes everything about it on the phone. If the server
  doesn't confirm, a notice names it, since its token may still work.
- **No server waits for another:** changes are locked per address, and every connection has its own OkHttp
  `Dispatcher`. A second one carries what goes through to a connected machine, which may hang while its
  server answers.

## The live session list

- **`EventStream`** keeps the `/events` socket: it reconnects by itself after 1 to 30 seconds and tells
  the server whether the app is in use (presence).
- **`SessionFeed`** turns it into the list. The socket opens first, then everything is read, and
  events that arrive during a read are applied again on top of its answer. A new event belongs in
  `FeedState.kt`.
- **Only while visible:** in the background the socket is closed. Returning reads everything again.
- **Failures show:** a first load that fails is an error, never an empty list. Later the old list stays,
  marked as out of date.
- **`herd/` is ported from Swift** (`native/Sources/ShepherdAppCore`), test cases included. Change a rule
  on both sides.
- **Shelved** (`HerdStage.Shelved`) follows the web app; the iPhone app doesn't have it. It wins over every other
  stage, starts folded, leaves its epic's group, and counts only while its agent works.
- **Activity fuse** (`ActivityFuse`) follows the web app (`ui/src/lib/fuse.ts`); the iPhone app has cells instead. It has
  its own clock, because the list is only worked out again every 20 seconds. `MotionRest` stops its light after a
  minute without input and in the background, and reads Android's animation setting itself: Compose misses a change
  made while the app is in the background.

### What needs you

- **`NeedsYou`** decides which sessions are on top, and only there. What waits for a person always counts; red CI and
  a ready pull request count unless an automation takes care of them. What can't be read never counts as taken care of.
- **Fail closed:** the heading says "Nothing needs you" only if everything the rule goes by was read from every server
  and machine and no filter hides anyone. Otherwise it says so and names who couldn't be read.
- **Once:** a session on top is missing from its group, and the heading of its epic or repository counts it as above.
- **Answers** (`InPlaceAnswer`): one question with one choice, or a complete terminal prompt, has its buttons in the
  row. Everything else opens the sheet or the session. They go through `AskAnswerFlow` and `PromptAnswer` like in the
  chat; "Fix CI" goes through `PrFollowUp` and "Merge" through `PrMerge` with its confirmation.
- **Nothing moves under a finger:** the list is frozen while it is touched, buttons ignore taps for 350 ms after the rows
  changed, and a row whose action runs or failed is held (`HerdControls.held`) until its outcome was seen.
- **Amber** is for New, what works and the active tab. Warnings in the herd are written in Ink with a ⚠.

## Large screens

- **Two columns** (`Panes`) when the window is at least 600 dp wide and 480 dp high: the list, and beside it
  the open session, epic or recap. The height keeps a phone in landscape at one column.
- **One layout for both.** Compose saves state by position in the composition, so list and detail keep
  theirs only because one and two columns share `Panes`. Two separate layouts would lose the tab and the
  draft when a device folds.
- **Shared session state:** `HerdScreen` is told which session is open beside it and leaves that one's sheets
  to `SessionScreen`; otherwise both would show them.
- **Above the tabs** everything scrolls within a part of the height (`Strips`), less of it with a large
  font. Without that, the conversation has no room at the largest font.

## Command bar and app shortcuts

- **Opening:** pull the list down and let go; pulling further reads everything again (`CommandPull`). Ctrl+K
  does it with a keyboard, also over an open session or epic. So does the button next to New. TalkBack has
  both as actions of the list's heading.
- **`CommandBar`** is ported from Swift (`IOSCommandBarPresentation`), test cases included. Unlike the iPhone
  app it searches every session that isn't archived, whatever view and repository are picked.
- **Shelve** is there for the open session if its menu has it (`CommandSession.shelved`). It ranks a little lower:
  the German title starts with the task number, and the keyboard's action key would shelve instead of open.
- **Pins** (`CommandPins`) belong to the app, not to a server: at most nine. A pinned session goes only when its
  server is live and no longer lists it.
- **The app icon's menu** is `res/xml/shortcuts.xml`, with a copy in `src/debug` for the other package name.
  Android clears the task a static shortcut starts in, so it leads to `ShortcutActivity`, which brings the app
  forward as it was.
- **`QuickActions`** passes the choice on inside the app. Never put it into `MainActivity`'s intent: other apps
  can start that one, and Dictate Task starts a recording.
- **Dictate Task** records once the app is on the screen. If consent or permission is missing, it asks, and the
  operator presses the microphone afterwards. Neither shortcut sends anything.

## Several servers and connected machines

- **`SessionKey`** is a server plus a session id. Two servers may use the same id, so rows, navigation and
  saved state never hold a bare one.
- **`FeedState.herd` has the server's own sessions only.** Those of connected machines are in
  `FeedState.machines` (`MachineHerd`). Whatever is about one session asks `session(id)` and `herdOf(id)`, and
  sends only while `reaches(id)`.
- **Missing isn't "none" for a machine.** Its details are read one by one (`MachinePart`). A plan, merge or queue
  is decided on only if `MachineHerd.current` says that what it depends on was read since the machine was last in reach.
- **Each session shows once** (`MergedHerd`): from its own server if that one lists it, else from the first
  server that mirrors it and reaches the machine. A server that is connected but never loaded its list hides
  nothing. Who a server is comes from `/api/instance` (`ServerIdentity`) and is saved.
- **A missing server is named.** The list is called empty only when every connected server has loaded.
- **Requests for a mirrored session** go through `ServerConnection.sessionsOn(host)`, `actionsOn(host)` and
  `plansOn(host)`, which send `X-Shepherd-Expected-Host`: the server refuses if the session is on another machine.
  Of the 502s only `machine_unauthorized`, and `machine_unreachable` with the reason `disconnected`, surely did
  nothing; any other one may have arrived (`passedOn`, `Written.Lost`).
- **Mirrored sessions** have everything the server passes on (`FORWARDED` in `src/remote-instances/forward.ts`).
  Not among it: shelving (what is shelved there still shows as such), moving to another machine, signing off
  protected files, the steps owed after a merge, subagents and Codex speed. A machine's repository defaults can't be read, so a switch without a setting of its own offers On and Off.
- **Epics of machines** (`FeedState.remoteEpics`, `EpicPlaces`) can only be looked at: no server route controls them.
  Their path is a checkout there, so never ask `EpicDirectory` or `EpicControl` about one. A child that an epic sent to
  another machine is in that epic's group.
- **Moving a session** (`ContinueWith`) is for the server's own sessions with a branch of their own. Only an answer that
  nothing started on the other machine keeps the sheet open. Without a clear one it closes, so the move isn't sent again.

## The chat

- **Polling:** `SessionChat.poll` reads every 2 seconds while the agent works, otherwise every 8, and
  only while the Chat tab is on the screen.
- **A reply is sent once.** It has an HTTP client of its own (`forReplies`) that never repeats a
  request and waits 120 seconds, because the server may have to resume the session first.
- **`SendProblem`** separates "not sent" from "may have arrived". Every failure keeps the draft. A
  message that shows up in the transcript after all takes its notice and draft away.
- **Saved steers** (`steers/`, rules ported from `SteerLibrary.swift`) go the same way as a reply, one at a
  time, and never touch the draft. The server takes only the whole list, so every change is applied to a
  freshly read one. Showing only their icons in the bar is a setting of the phone, the same for every server.
- **A new photo** comes from the phone's camera app, which writes it into `cacheDir/camera` through a
  `FileProvider`. The app must hold the camera permission for that, because it declares it for scanning.
  `CameraPhoto` removes where the photo was taken before it is copied; a photo that keeps it isn't sent.
- **Attached files** are copied to the app, uploaded into the session's worktree and named in the message by
  their path in backticks (`ReplyText`), as on the web: Claude Code turns a bare image path into a chip and
  can lose the Enter. A file that isn't uploaded holds the reply back. Files of sessions that are gone are
  deleted when the first chat opens.
- **Drafts and waiting messages** are stored per server and session (`SavedChats`). Only removing
  the server deletes them.
- **`ChatTimeline` is ported from Swift**, test cases included. Change a rule on both sides.

## New task

- **`NewTask`** holds the draft and its rules. It belongs to the server connection, so an upload or a
  start goes on when the screen closes.
- **One start per draft.** The request and its `Idempotency-Key` are stored before they are sent.
  Without a clear answer, an unchanged draft repeats exactly that request, so the server can't start it
  twice. Any edit makes a new request. Servers that don't know the key yet can't promise this, so the
  text asks to check the list first.
- **`StartProblem`** separates "refused", "not reached", "may have started" and "interrupted" (it may
  be running, but its key is used up). All of them keep the
  prompt and the attachments. A held task isn't a failure and isn't a session; it waits in the Next view, and
  the form leads there.
- **Cancelling** only asks the server. The answer to the start says what became of it: `Canceled` (nothing runs,
  its key is used up), or a session if the agent came first. Starts on another machine can't be cancelled here.
- **What isn't picked follows the repo.** `RunConfig` resolves CLI, model and both efforts, and what it resolves is
  sent, picked or not: the server has no default of its own for the effort after the plan. Sandbox, plan gate and
  autopilot are sent only when picked (the last two are off without planned code); `Sandbox` resolves the profile only
  to show it. The effort after the plan counts only for code with a plan gate. While the server would hold Claude back
  and both CLIs are ready, Codex replaces the global default, never a pick or the repo's CLI, and never where the
  operator picked a sandbox: the server runs Codex without one, and the form says so.
- **Commands** (`Commands`): typing `/` or `$` lists those of Claude or Codex, `#` the issues. Claude's command
  goes to the front of the prompt, Codex's to the cursor. Unlike on the iPhone, one picked from the button keeps
  what is written. A command only one CLI knows holds that CLI while it is in the prompt, before any pick.
- **The issue list** applies the operator's saved filter itself (`IssueFilter`), with the server's rules.
  `ServerQueues` owns the filter for this and the Next view. Author and labels aren't saved.
- **Attachments are copied at once** into `noBackupFilesDir`, because access to a picked file ends with
  the process. Start stays blocked until every upload is done.
- **Drafts** are stored per server (`SavedDrafts`) until the task starts, the draft is discarded or the
  server is removed. New Task opens where one waits.
- **With several servers** there is one repository list (`RepoChoices`): the same remote, or without one the same
  name, is one entry. The choice decides which server the task goes to, and `NewTask.handTo` moves the draft there
  with its files, which are uploaded again. Other servers that have the repository are choices under Run on.
  Unlike on the iPhone, the same slug on another host is another repository, and a second checkout on one server has
  an entry of its own.
- **Models and efforts** in `RunConfig` mirror the server's lists. `bun run check:model-mirror` compares
  them.
- **In the background** a submission goes on without any extra work: Android froze the app only about 75 seconds
  after it was left (measured on an emulator). The iPhone app asks for its 30 seconds of grace instead.

## Where a task runs, and sharpening it

- **The server decides where a task runs.** `RunOn` asks it for a preview and, if it wants that, has the prompt
  read for what the task needs. Each answer counts only for exactly the input it was asked for. Start waits for
  a repository's first preview and for a reading that matters to the choice. The app shows the choice, its reason and what a machine lacks (`MachineWords`), and never picks one.
- **A failed check is shown**, never read as "no other machines". Only a 404 or 403 means the server offers no
  choice. A capability this app doesn't know makes the reading fail instead of being dropped.
- **Waiting tasks** are in `HerdData.dispatches` and above the sections of the All view. `WaitingTasks` cancels or
  redirects them. `remote:dispatch` names a machine but belongs to the server that sent it.
- **Shaping** changes the prompt only when the brief is accepted. Everything the
  operator wrote before a brief stays in `TaskDraft.versions`, next to the latest brief, and each can be shown again. A change to what the round was about ends it.
- **Ported from Swift**, test cases included: `RunOnModel`, `RemoteDispatches`, the shape rules and `PromptCoach`.

## Questions and terminal prompts

- **Questions** have a form and go to `answer-ask`. `QuestionForm` and `AskAnswerFlow` are ported from
  Swift, test cases included. A plan's question forms use `QuestionForm` too.
- **Menus and yes/no prompts** are answered by prompt id and option index through `answer-prompt`,
  never with keys. The server types only while that prompt is still open.
- **A block without `prompt`** comes from a server that is too old for the route. `PromptCard` then
  shows the text, the browser link and the update hint.
- **The reply field is off** while a question, a menu or an open yes/no prompt waits: a reply ends with
  Enter, which would confirm the selected option.
- **`AnswerOutcome`** keeps "nothing was typed" and "may have arrived" apart. No answer is repeated by
  itself.

## Plans and the build queue

- **`PlanVersion`** is the text on the screen with its hash. For an approved plan that is the plan file
  as it is now (`GET /plan`), not the text the reviewer read.
- **Go is bound to that hash.** The confirmation keeps it and the server compares it with the live plan
  (`planHash`). A plan that changed gives `plan_changed`: nothing starts and the new version is shown.
  A server older than this check ignores the hash, so there only the app's own comparison protects.
- **`Written`** is the result of every write. Each is sent once. `Lost` means it may have been carried
  out, and is never shown as done or as failed.
- **Answers are recorded before they are delivered** (`PlanAnswers`). A recorded answer is never sent
  again, delivered or not. After a lost one the server is asked what it recorded first. When the app was
  closed in between, it knows only that an answer was recorded, and says no more than that.
- **One thing at a time** (`PlanLock`). Plan, answers and steer all end up as a message to the same agent,
  so while one is sent the others wait. A used verdict stays locked until the list shows what came of it.
- **Plan blocks** are an agent's text. Types the app doesn't know are left out, a broken one of a known
  type shows as missing, and HTML and diagrams are never run.
- **Queue changes** apply to the newest queue by step id, and the whole list is saved. The answer to a
  save shows only until the server says anything about that queue (`queueNews`), even if it is the same again.
- **`plan/` is ported from Swift**, test cases included. Change a rule on both sides.

## Permissions, usage and updates

- **Permission requests** stand above the message field (`grants/`). The card names the permission and the
  repository before anything can be granted. The name comes from the server (`Repo.remoteSlug`); without one
  the card shows the checkout's path, never a guess. An answer counts only for the request that was tapped.
  Grants are listed under Info and can be taken back there.
- **Critic holds** show in the same place, with a new review or without one. A stalled plan stays in the Plan tab.
- **Usage** (`usage/`): a window without a value is "unknown" and has no bar. What Claude itself reported counts
  as a whole; its gaps aren't filled with the server's estimates. The list warns above 50 %, and the status line
  has the fullest window, neither with old values.
- **Connection speed** (`latency/`) times only the client for plain reads. Uploads, agent starts and connected
  machines take their own time and don't count.
- **Updates** (`updates/`): the app follows a server update through the restart, also with the sheet closed, and
  gives up after three minutes without an answer. Local changes are only thrown away with the signature that was
  shown. For herdr and Codex the server alone says what can be done. An action whose answer got lost is called
  uncertain, neither done nor failed.
- **Codex speed** (`speed/`): one session's speed in the session, the default of the server in the new task's
  engine choice. A server from before #4843 takes neither from an access token; the app then only shows them.

## New versions of the app

- **`AppUpdate`** asks Google Play whether there is a newer version when the app comes to the foreground, and
  not again within six hours of an answer. It only asks: the button opens the app's page.
- **A failed check says so** in the settings and is never shown as up to date. It is made up for the next time.
- **A build from source never asks**, since Google Play doesn't know it. To see the failure, install it with
  `adb install -i com.android.vending`.
- **Licence:** `com.google.android.play:app-update` isn't open source. It comes under Google's
  [Play Core SDK terms](https://developer.android.com/guide/playcore/license).

## Push notifications

- **Web Push, no Firebase.** The phone's Google services take a server's own Web Push key, so the server
  sends to the phone as it does to a browser. There is no Google account, project or key anywhere, and
  Google only passes on encrypted messages. The libraries are UnifiedPush's `connector` and
  `embedded-fcm-distributor`. A phone without Google services gets no push, and the settings say so.
- **`PushRegistration`** belongs to the server connection. It registers while the app is visible, and
  saves every endpoint before it hands it over, so that removing the server finds all of them. The server keeps
  the categories per endpoint, so a new one gets the choice of the one it replaces.
- **Removing a server** removes the endpoints from the server before the token is revoked, then ends the
  registration at Google. Without an answer from the server, the phone still drops everything later.
- **Notifications** replace each other by the server's `tag`, are grouped by session and go away when
  the session opens, whichever server sent them. The session on the screen makes none.
- **Once per event** (`PushDesk`): each server is told which others send to this phone themselves
  (`coveredInstances`), and leaves those out of what it passes on. Only one that really registered the phone
  counts. Two servers that mirror the same machine both send, so the phone drops the same words from a second
  server within two minutes.
- **A tap** opens the session on the server that sent it, or on the session's own server if that one lists it.
  A disconnected sender is connected again.
- **The permission** is asked for once, after the first connection that works.
- **Force-stopping the app** in Android's settings stops push until it is opened again. That is
  Android's rule for every app.
- **Try it** on an emulator image with Google Play. The server sends nothing while any client is in use,
  so put the app in the background, or use "Send test" in the web settings (Notifications → Devices).
- **Licences:** both libraries are published on Maven Central under Apache-2.0. The distributor's source
  tag 3.1.0 still carries the LGPL-2.1 text; its repository moved to Apache-2.0 afterwards to match. Used
  unmodified, either is fine here. Look again before changing or copying its code.

## Epics

- **`epics/` is ported from Swift** (`ShepherdAppCore/Epics` and the iPhone app), test cases included. Change a
  rule on both sides.
- **`EpicDirectory`** holds the graphs of the epics that the list or an open screen needs. An epic that
  couldn't be read says so and keeps what was known. A new session groups under its epic at once, even before
  the graph is there.
- **A takeover is asked for, never assumed.** Before an epic is set running, `EpicControl` reads the repository's
  queue again. If that read fails, nothing is sent. If another epic leads, the operator chooses what becomes
  of it. The request carries `noSupersede=1`, so the server refuses if a leader appeared in between.
- **One approval, one child.** After an approval that was sent or whose answer got lost, the button stays off
  until the epic was read again. An approval belongs to the repository and not to an epic, so it is offered
  only while that epic leads.
- **Explicit null.** In the run settings `null` means "inherit" and a missing field means "unchanged". The
  generated classes can't tell them apart, so `gen-contract-kotlin.ts` makes that request body free-form.
- **Holds and ways out** (`EpicHold`, `EpicAutoFix`) show what the server reports. A way whose effect the app
  can't name isn't offered.
- **Finished epics** (`CompletedEpics`): landing asks first. What a row shows comes from the server, not from
  the tap.

## Session actions

- **`ActionRules` decides what is offered**, in the detail's menu and in the list. Nothing is while the list
  isn't live. The rules and their test cases are ported from Swift; change them on both sides. Only the
  autopilot and auto-merge switches have no counterpart in the iPhone app.
- **Every command is sent once.** A call has four outcomes (`Written`): done, refused, offline and lost. Lost is
  shown as "may have happened". Which of Shepherd's own 5xx answers are refusals depends on the call
  (`ActionApi`). What the screen shows about the session always comes from the server, never from the tap.
- **One command at a time per session** (`ActionLane`). `SessionActions` belongs to the connection, so a
  result isn't lost when its screen is closed.
- **Ending a session** (`Decommission`) first reads its processes, its worktree and its pull request. Holding
  the button ends it at once only if `EndFacts.nothingAtStake`; an unknown counts as something at stake. After
  a merge or close whose answer got lost, the pull request is read again instead of repeating the step.
- **A swipe only uncovers buttons** (`SwipeRow`). TalkBack doesn't see them, so `SessionCardView` offers the
  same actions as custom actions.

## Dictation

- **Where:** the microphone sits under the chat field, in New task and in the command bar's search field. Hold to talk, slide left to cancel,
  slide up to lock. A tap, or TalkBack's double tap, starts and stops. Dictation never sends anything.
- **One recording, two readers.** The app records 16 kHz mono (`AndroidMicrophone`) in clips of up to 55
  seconds. Android's `SpeechRecognizer` gets it through a pipe for the preview (`AndroidSpeech`), and the
  server's `voice-whisper` plugin gets each clip as WAV after release. The server's text wins; where it
  gives none, the phone's text stays. Without the plugin nothing is uploaded, and neither is a cancelled
  recording.
- **`Route`** decides per recording. The pipe needs Android 13 and a recognizer that reads it. Otherwise the
  server alone gets the recording if it has the plugin, or the recognizer uses the microphone itself.
- **On the device or not.** The recognizer on the device is used if it has the language installed, otherwise
  the phone's speech service, which may use its own servers. The app says which before the first recording,
  and again when that changes. "Only my server" leaves the speech service out while the plugin is there.
- **The text** goes in at the cursor (`WritingField`) and can be undone for five seconds. Hands-free text is
  saved as it settles. Leaving the app or the screen ends the recording and keeps the text.
- **There is one microphone:** the drafts of a server share a lock, and the next recording waits until the
  one before has let go.
- **Try it** on an emulator image with Google Play. German has to be downloaded there first, or goes through
  the speech service. The emulator takes audio from the host's microphone, or through its gRPC `injectAudio`.

## Pull requests

Above the tabs, a card shows where the session's pull request stands, why it can't be merged, and one
thing to do: merge, let the agent fix CI or rebase, or decommission. It hides
while the keyboard is open. Without a pull request, what the session published takes its place.

**Merging follows the web app** (`PrActionRow.svelte`): only the pull request's state decides. Unlike on the
iPhone, the session needn't be marked ready first. That stays in the card's menu, for Shepherd's own merging and
the list's groups.

**The app is the lock for checks.** When a person merges, the server looks at neither CI nor the
critic. For the card and its sheet `MergeRowRules` decides, and a state it doesn't know counts as locked.
A critic that failed on this head locks it too, unless the repository is known to have the critic off. For a
connected machine that is never known.
The merge offered when a session is ended follows `MergeConfirmations` and lets pending checks through.

**What is merged is what was shown.** `PrMerge` takes the pull request as it was when the finger went
down, or as the sheet read it, and reads it once more right before the request. If the revision, the
target or the responsible person differs, it sends nothing and says so. The server and the forge
compare the revision again. Nothing is retried by itself. When something differs or the server wants a takeover
confirmed, the sheet opens with what is true now and asks anew, as long as the operator is still there. Once
confirmed, a merge goes on without the sheet. An unclear answer is settled by reading the
pull request, never by merging again.

**Holding** is timed by `holding` from frame times. Compose animations end at once where the operator
turned animations off, so they must not decide when something irreversible happens. A tap, and TalkBack's
double tap, opens the sheet. Someone else's merge always goes through the sheet. It names the method the server
is set to, but offers no other: for a session the server doesn't say what the repository allows.

Review comments, the sign-off for protected files and manual steps come with the session list. Until they
were read once, the card says that details are missing.

**Who holds up Shepherd's own merge.** When it waits for Claude Code Review or PR Steward, the card says so
(`ClaudeHold`), and the strip above the conversation doesn't repeat it. A tap on the Claude Ship line explains
what Claude does on the pull request (`ClaudeShip`).

**The PR tab** lists every check and does the rest: create, draft or ready, request a review, close.
`PullRequestRules` decides what it offers. A session without a branch has no pull request and isn't asked
about one: the server may answer with somebody else's. `PullRequestPanel` shows the state from the session
list and reads once per visit; a read that failed never counts as "no pull request".

## Next, Done and Owed

`ServerQueues` holds what a server has beside its running sessions. `MergedQueues` puts those of all servers
into one list, and each row keeps its server (`QueueSource`), because two servers may have the same repository
or session. A view reads only while it is on the
screen, and again when the server announces a change (`SessionFeed.news`) or the connection is back. A failed
read keeps what was there and says so.

- **Every view reads the recommendations**, because the button of Next counts the pull requests that can be
  merged. That read is a `peek`. Only opening Next or pulling it down lets the server look for newer ones.

- **"Not worked out yet" isn't "empty".** The server answers `null` while it has no recommendations. Loading,
  waiting, failed and empty are four states (`UpNextRules.phase`).
- **A started issue leaves the list at once**, because the server takes a few seconds to drop it. If it is still
  listed after two minutes, it comes back. Anything but a confirmed start hides nothing.
- **Several issues start with one request per server** (`BatchStart`). Each server says what became of each
  issue. One that isn't started stays selected, and an answer that got lost is never sent again by itself. Only
  CLIs that are ready on every server involved can be picked; a model left alone is the repository's.
- **A pull request is merged from Next only where the server recommends the merge**, as in the web app. Everything
  else is locked and says why, one without a review included. Another merge method is offered only if the repository
  allows one.
- **A pull request is read again** when it opens and right before it is merged (`PrPreview`). If its revision,
  target or recommended action changed, nothing is merged. A server that can't read single ones answers 503;
  then the list's state counts, with its age.
- **Exceptions per repository** belong to the filter (`repoOverrides`), keyed by real path. The server replaces
  them as a whole, so a change sends all of them, also those of repositories the app doesn't list.
- **Held tasks, finished sessions and owed steps are never changed here first:** after each action the list is
  read again. A step ticked here is ticked in the web app too, because both show the server's record.
- **Editing a held task replaces it as a whole** on the server, so the app sends back everything it has,
  also what the sheet doesn't show (`HeldRules.editRequest`).
  Only what was changed in the sheet goes on top of the newest version; if the same thing was changed
  elsewhere too, the app says so before it replaces it.
- **Owed steps reach an agent only with a second tap** and with its autopilot off, because they may change
  production. An archived session is brought back first; if that fails, nothing is sent.

## Repository settings

`ServerRepos` holds what one server's repositories are set to. `RepoSettings` is one checkout, `RepoProject`
one project on all its machines, `RepoRoles` and `RepoSecrets` save on their own. They open from Settings,
the repository filter and a session's long-press menu.

- **A value is what the server last answered**, never what was tapped. Nothing read means no value on the
  screen. A failed second read keeps the values, marks them as out of date and closes them.
- **A save ends in one of four ways** (`RepoSave`): done, refused, offline, unclear. A rule is a commit on the
  default branch or a pull request, and both can exist although the server reported an error. So an unclear
  save is read again and never repeated by itself, and the app doesn't claim that nothing changed.
- **Rules across machines are a draft** until they are confirmed, because each save is a commit. Values of a
  single machine save at once.
- **A secret's value** lives only in the text field. It isn't in the saved state or in a log, and the server
  never returns it.

## The client

`contracts/openapi.kotlin.yaml` is derived from `contracts/openapi.yaml` (`bun run gen:contract-kotlin`)
and OpenAPI Generator turns it into Kotlin during the build. The generated code is not committed.

- **Unknown fields** are ignored. **Unknown enum values** decode to `unknown_default_open_api`, so
  handle that member in every `when` over a server enum.
- **`createSession`** answers two different bodies. Use `createSessionResult`, which tells a created
  session (201) from a held task (200). `createResult` is the same for `written`, with errors left in the response.
- **Values with several shapes** (plan blocks, attention entries, …) arrive as `JsonElement`. Decode
  the generated model you need with `ShepherdJson.decodeFromJsonElement`.
- **Optional request fields left unset are not sent.** The few patch fields where the server takes an
  explicit `null` as "clear this" therefore need a request body of their own.

## Texts

Every key of `ui/messages/en.json` and `de.json` becomes a string resource: `R.string.<key>`.
Placeholders are numbered in the order they appear in the English text: `"{count} of {total}"` is
`stringResource(R.string.key, count, total)`. All of them are `%s`, so pass numbers as text.
Glossary markers become their label. A missing key fails the build.

Changes to `ui/messages` alone don't start the Android workflow. `bun run check:android-strings`
covers them in the main CI.

## Parity with the iPhone app

`bun run check:android-parity` (from the repository root) prints the table. Each entry in
`parity/<area>.json` names a feature, the Swift files that build it and a status:

- `done`: works like on the iPhone.
- `partial`: works in part. `reason` says what is missing.
- `missing`: not built yet.
- `omitted`: deliberately left out. `reason` says why.

The check fails when a Swift file of the iPhone app belongs to no feature, so a new iPhone feature
can't be forgotten here. Features recorded as `missing` don't fail it.

New features of the web app become `Android-Parität: …` issues by themselves, see
[parity issues](../native/docs/ios-parity.md#android).
