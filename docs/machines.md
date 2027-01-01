# Run tasks on another machine

Connect another Shepherd to yours as a **machine**, for example the one on your MacBook, and you
can start a task there from your usual Shepherd. The whole session runs on that machine: the
worktree, herdr, the agent, builds and tests. The Shepherd you started it from shows it in its herd
and lets you steer it. Typical setup: a Linux server you work from (the **coordinator**) and a
MacBook with Xcode that takes macOS and iOS tasks.

Shepherd picks the machine for each task by what it needs: a task that needs Xcode goes to the
MacBook, any other to Linux. You can always name the machine yourself. A running session never
moves to another machine by itself; you can move it with **Continue with…**
([Move a session to another machine](#move-a-session-to-another-machine)).

Repository automation rules can be shared through `.shepherd/config.json`, while limits
and sandbox settings stay on each machine. The **Leitrechner** owns new backlog and
all-PR critic jobs; switching it is manual. See [shared repository rules](repo-config.md)
for setup, the three settings layers and the two-machine acceptance checklist.

## How it works

- **A machine is another Shepherd.** You connect it with its address and an access token created
  on it. Each side connects the other on its own; connecting in both directions is fine.
- **Sessions stay where they run.** A machine keeps running its own sessions, including those
  started there directly or by its own automation. Your Shepherd shows them in its herd, among its
  own sessions in the lifecycle group their state belongs to, labelled with the machine they run
  on (`MacBook · TASK-07`), and never treats them as its own: no poller, autopilot, merge train,
  drain or reaper on your side touches them. Your drain only sends work there
  ([Epic children on another machine](#epic-children-on-another-machine)). A session on another machine is never passed on, so
  two machines connected to each other neither loop nor show a session twice. A repo filter in the
  herd also keeps the other machines' sessions of the same repository, matched by its forge host
  and `owner/repo` (the `origin` remote's), because the checkout paths differ between machines. The
  repo chips count them too: one chip per repository shows every session of it, from this machine
  (in any of its checkouts here) and from the others, so a chip stays while only another machine
  still runs it, and a repository checked out only on another machine gets a chip of its own (its
  menu offers only pin and filter, since there is no checkout here). A checkout of it made here
  later, or one in lightweight mode matched by its `origin`, is picked up without a reload: opening
  the chip's menu re-reads this machine's repos, and the chip becomes that checkout's, with its
  full menu. Two different repositories with the same name keep separate chips, labelled
  `owner/repo` — or `host/owner/repo` when even that is shared. A machine on an older release
  reports no host; its sessions join a chip only while just one host is known for their
  `owner/repo`, and the default batch of **Decommission merged sessions** never includes them by
  that guess. The Herd, Busy, Idle and Blocked tallies in the top bar count every machine's
  sessions; the emergency stop still halts only your own.
- **Its epics group their children.** An epic a machine's drain leads shows in your herd as its
  own group, labelled with that machine, with the child sessions running there nested under it —
  also while none runs. The group is view-only: run, pause and land the epic on that machine.
- **Actions go to the machine.** The terminal, the chat (its messages, replies, answers,
  attachments and slash commands), steering, stopping, archiving, the diff, the files, the preview
  and the restart of an overdue CI job are sent to the machine and run there. While the machine can't be reached, nothing is
  sent and nothing runs on your side in its place.
- **A new task is handed over once.** It goes out with a dispatch ID, so sending it again never
  starts it twice there, even after a lost answer or a restart.
- **A task waits for its machine.** If the machine a task is meant for is asleep or out of reach,
  the task waits on your Shepherd and starts there once the machine is back. It never starts on
  another machine by itself ([Waiting tasks](#waiting-tasks)).

## macOS session controls

Use the same compatible Shepherd release on the coordinator and the connected machine. The Mac
app displays the same context menu, action bar and Terminal, Activity, Diff, Files, PR, Plan, Merge
and Prompt tabs for both. Rename, resume, relaunch, variant, replacement, clean terminal, reviews,
queue changes and archive execute on the session's machine. Closing still asks for confirmation
and lets you choose which leftover processes to stop.

Saved steering templates belong to the server selected in the app: when connected to Mo, both
Mo and MacBook sessions use and edit Mo's templates. If Mo uses another machine's steers, the app
gets those ([Use a machine's steers and repo emojis](#use-a-machines-steers-and-repo-emojis)).
Sending a chip or its keyboard shortcut goes to the selected session's machine. Repository scopes
match projects by their forge slug even if the checkout paths differ. Global merge and drain
dashboards remain those of the selected server.

While a machine is disconnected, its tabs and last known data remain visible. Session actions
are disabled, while editing the selected server's steering templates stays available. Reconnection
refreshes snapshots and reattaches the terminal. A failed snapshot read retains the previous data
with a stale-data notice.

To verify with two disposable sessions, select the local session, right-click the machine's card
and rename it. Open all eight tabs, send a template by chip and by ⌘1, then cancel and confirm the
close dialog. Check the machine received the mutations and the coordinator's session is unchanged.
Disconnect and reconnect the machine before closing; the controls should disable and recover
without selecting the session again. The automated fixture is
`test/fixtures/remote-session-parity-ui-server.ts` with
`native/Apps/ShepherdMac/UITests/RemoteSessionParityUITests.swift`.

## Prepare each machine

Each machine needs everything its sessions use, under the user Shepherd runs as:

| Requirement      | What it means                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Same Shepherd    | Both run the same release, so they speak the same machine interface. A mismatch shows as **Incompatible**. To try changes that aren't released yet, run the same branch on both ([below](#test-a-branch-on-two-machines)).                                                                                                                                                                          |
| herdr            | The herdr version Shepherd supports ([install](getting-started.md)). A newer herdr breaks agent spawning on that machine.                                                                                                                                                                                                                                                                           |
| Agent login      | `claude` (and `codex`, if you use it) installed and logged in on that machine. Its sessions use that login and its usage limits: a task over the limits is held there.                                                                                                                                                                                                                              |
| Project checkout | Optional. A checkout with the same forge remote (`owner/repo`) is used when there is one: that slug is how a project is matched, and the path may differ. Without one, Shepherd has the machine clone the project into its own project folder before a task goes there, from the `origin` URL of your checkout (a token in that URL is dropped), so the machine needs git access to the repository. |
| Xcode (Mac)      | Full Xcode (not only the Command Line Tools), its license accepted, and the SDKs and simulators the work needs. Set up the [UI Automation mode](../native/docs/development.md#ui-automation-mode) and [package resolution without Keychain prompts](../native/docs/development.md#package-resolution-without-keychain-prompts) once, so an unattended run never waits on a system dialog.           |

**Settings → Machines** on the coordinator shows each machine's checked **capabilities**: Xcode,
the macOS and iOS SDKs, an iOS simulator, the agent logins and the sandbox profiles. The machine
checks them every five minutes and again when it accepts a task that names
[`requirements`](external-task-api.md).

## Make it reachable in your tailnet

The coordinator's server must reach the machine's server. Shepherd keeps listening on loopback
only; Tailscale serves it over HTTPS at the machine's tailnet name.

- **Linux:** `tailscale serve --bg 7330` serves it at `https://<host>.<tailnet>.ts.net`.
- **Mac app:** turn on **Reachable in your tailnet** in the local server panel. It shows the URL to
  use ([details](../native/docs/getting-started.md#reach-the-local-server-from-your-tailnet)).

Check from the coordinator's host:

```bash
curl -s https://<machine>.<tailnet>.ts.net/api/health                                  # answers
curl -s -o /dev/null -w '%{http_code}\n' https://<machine>.<tailnet>.ts.net/api/sessions  # 401
```

Server-to-server requests send no browser origin, so `SHEPHERD_ALLOWED_HOSTS` needs no entry for
this.

## Create a token on the machine

On the **machine**, open **Settings → Access** and create a token with scope **Full** and access to
**all repositories**. Pick any expiry. The value is shown once. (The `SHEPHERD_TOKEN` environment
variable also works; it is always unrestricted.)

## Connect it

On the **coordinator**, open **Settings → Machines → Connect a machine** and enter the machine's
address (its `https://` URL, without credentials, query or fragment), the token and, optionally, a
name. Only an operator signed in to the coordinator can connect a machine; an access token can't.

Shepherd checks the machine at once and every minute after:

| Status             | Meaning and next step                                                                                                                                                                                                                           |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Connected          | It answers, accepts the token and speaks the same interface. Its version, platform, projects and capabilities are shown.                                                                                                                        |
| Unreachable        | No answer within 5 seconds, no connection, a redirect (enter the final `https://` address) or something that isn't a Shepherd, e.g. a 404 from `tailscale serve` with no mapping (set it up as above). Check the address and that it's running. |
| Battery pause      | A Mac whose app paused its Shepherd on battery said so before it was suspended. Shown with the time it started, it clears on its own once the Mac answers again.                                                                                |
| Not authorized     | The token was rejected (revoked, expired, incomplete), isn't scope Full, or is limited to some repositories. Create a new one, remove the machine and connect it again.                                                                         |
| Incompatible       | That Shepherd is too old or speaks another version of the machine interface. Update both to the same release.                                                                                                                                   |
| Different instance | Another Shepherd now answers at this address. If that's intended, remove the machine and connect it again.                                                                                                                                      |

To work the other way round too, connect the coordinator on the machine with a token from the
coordinator. **Settings → Machines** shows which directions are connected
([below](#see-both-directions)).

## See both directions

Each side connects the other on its own, so connecting only one direction is easy to miss: if
only the MacBook connects the coordinator, the MacBook's herd shows the coordinator's sessions,
but the coordinator shows none of the MacBook's. **Settings → Machines** shows both directions:

- **You see their sessions** lists the machines connected here. Each row says how many of its
  sessions are in your herd, whether it takes tasks (connected, on a released platform), and
  whether it **sees yours too**.
- **They see your sessions** lists the Shepherds that connected this one and are directly
  connected to it right now, each with the access token it uses here and since when. An entry ends
  when its connection does.

| Direction          | Meaning and next step                                                                                                                                                                                                      |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Both directions    | That Shepherd is also connected here, and this Shepherd's own check confirmed it is the same instance.                                                                                                                     |
| One direction only | It sees your sessions, you don't see its sessions. **Connect … here** opens the connect form with its name; add its address and a token from it. If it is connected here but its check fails, its status is named instead. |
| Direction unknown  | It sends no instance ID, so it runs an older release. Update both to the same release.                                                                                                                                     |

A Shepherd that shows your sessions names itself in two headers on its live connection
(`/events?host=local`) and its session request: `X-Shepherd-Instance-Id` and
`X-Shepherd-Instance-Name` (percent-encoded). What it claims there is shown, never trusted: the
name is shortened and cleaned, nothing of it is logged, and **Both directions** rests on this
Shepherd's own check of a machine with that ID. Only an operator signed in here sees the list.

## Start a task on a machine

In **New Task**, **Run on** starts on **Automatic**: Shepherd chooses the machine (see
[Automatic choice](#automatic-choice)) and shows which one before you start, for example
"→ MacBook"; hover it for why ("Needs Xcode"). To choose yourself, open the **▾** at the end of
that route (on a phone: tap the project chip) and pick **This machine** or any
connected machine that runs a platform released for tasks (Linux, macOS). A machine without a
checkout of the project is marked **clones first**. A machine you pick must have what the task
needs, or nothing starts and the dialog says what is missing.

- The machine starts from the base branch **as pushed to origin**. Push first.
- A machine without a checkout clones the project from origin into its own project folder first,
  with its own git credentials, and New Task says so. If the clone fails (no access, a folder of
  that name in the way, a timeout), nothing starts and New Task says why. The next task finds the
  clone and uses it.
- Attachments are uploaded to the machine right before the task is sent. If one can't be sent, the
  task doesn't start.
- A refusal on the machine is shown with its reason. A task the machine holds (its usage limit
  or capacity) shows as **Busy** at the top of the herd until it starts there.
- If no answer comes back, the task shows as **Start status unknown** at the top of the herd. Shepherd asks the machine as soon as it can be reached, also after a restart of your
  Shepherd, and then about once a minute. It then shows the session, or sends the same task again
  if it never arrived. It never starts twice and never goes elsewhere. Until the machine confirms
  it, you can cancel it.

From a script, leave `target` out for the automatic choice, or send `target: { instanceId }` to
name the machine, with the create request and an `Idempotency-Key`
([External Task API](external-task-api.md)).

**In the native apps.** New Task in Shepherd for Mac and on iOS has the same **Run on**,
requirement chips, reason and question, and the server chooses by the same rules: on
**Automatic** the app sends no machine. The Mac herd shows waiting, blocked, busy and
start-unknown tasks in the machine's group, with **Run on …** and **Cancel**. The iOS app with
several servers submits through the one it is on: **Run on** lists that server's machines, and any
other connected server it does not reach as a machine moves the task there.

## Automatic choice

A task names what it needs as **requirements**: the chips under the prompt in New Task, or
`requirements` in the API, from the capabilities each machine verifies (Xcode, the iOS and Android
SDKs, the agent CLIs, the sandbox profiles, the platform). Shepherd then:

1. Considers this Shepherd and every connected machine that runs a released platform and whose
   capability check, not older than 15 minutes, has every requirement.
2. Prefers the machines with the project checked out. Only when none of them fits, offline ones
   included, does it choose among the machines without a checkout; that machine clones the project
   before the task is sent.
3. Prefers Linux over macOS, because Linux has the full sandbox and runs all the time. Among
   machines of the same platform the machine ID decides, so the choice is stable.
4. Starts the task on the first one, right away, without asking.

The reason is shown before you start and on the session afterwards: "Needs macOS and Xcode",
"No special requirements – preferred: Linux", "Chosen manually".

- **Wherever you submit.** Every Shepherd with connected machines chooses by the same rules. A web
  task without requirements submitted on the MacBook runs on Linux; an Xcode task submitted on Linux
  runs on the MacBook. This needs both Shepherds connected to each other and using the same platform
  order (and, under high load, the same fresh load readings). Each Shepherd keeps its own order
  under **Settings → Machines → Automatic choice**, and the setting says so.
- **High load.** When the preferred machine is connected and busy (one-minute load per core at 1.0
  or above, measured in the last 15 seconds), the first fitting connected machine in the same order
  and the same group (with or without a checkout) with load at or below 0.75 takes the task.
  Unknown or stale load never counts as spare, an offline machine keeps its preference, and a
  machine you pick stays binding. See
  [External Task API](external-task-api.md#automatic-choice).
- **Nothing fits.** If no connected machine has a requirement, nothing starts and Shepherd names what
  is missing, for example "No connected machine has Xcode".
- **The right machine is offline.** A machine out of reach is judged on its last capability check,
  so it can still be the one a task is meant for. If so, the task waits for it
  ([Waiting tasks](#waiting-tasks)). New Task says so before you start, for
  example "Waits for MacBook — Needs Xcode", and names the machines that would fit now. It never
  falls back to another machine on its own. Pick one under **Run on** to start it there instead.
- **Read from the task.** Under **Automatic**, New Task reads whether a task needs Xcode, the iOS
  SDK, the iOS simulator or the Android SDK from its prompt, attached issue and attached
  screenshots, a second after you stop typing. The repository is never read, so a `native/` folder
  or a `Package.swift` alone never sends a task to the Mac, and mentioning a Mac in passing doesn't
  either. What it reads shows up as chips you can correct; once you change them they're yours:
  New Task keeps reading as you type, but a different answer only appears as a suggestion with
  **Use this**. While the machines that could take the task differ in those tools, the task waits
  for the answer; if the description is unclear ("the app" in a repo with a website and a native
  app), New Task asks which it is, and the task can't start before you answer — unless the chips
  are already yours. If nothing can be read in time, it says so and adds nothing. A task named for
  a machine is never read. With the decision model (JEV) switched on, a task without screenshots is
  read in one request, in about a second; otherwise, and with screenshots, a helper on the
  autopilot classifier's CLI and model reads it in a few seconds.

## Epic children on another machine

The drain uses the same automatic choice for each epic child and each backlog issue it starts. The
epic still runs on the Shepherd that leads it: its run, forecast and landing stay there. A child
that needs another machine is sent there.

- **Labels say what a child needs.** `requires-macos` means Xcode, `requires-android-sdk` the Android
  SDK. The label counts on the child or on its epic. The child goes to a machine whose capability
  check has what it needs, the Shepherd that leads the epic included. If none has it, the drain holds
  and names what is missing. A child without such a label runs on the Shepherd that leads the epic.
  Nothing is read from the child's text.
- **Without another machine registered,** `requires-android-sdk` is still checked: the child starts
  here only if this machine has the Android SDK, and otherwise waits. `requires-macos` is not checked
  then, and the child starts here.
- **Or name the machine.** The epic's run settings have a **Machine** field while another machine is
  registered: **Automatic** (the labels decide), this machine, or a connected machine. A named
  machine takes every child of the epic, labels or not.
- **The child runs there like a task you sent.** It starts on the epic's base (the integration
  branch, or the default branch for an incremental epic) as a session linked to its issue, and the
  issue is claimed (`shepherd:active`). The epic's CLI, model and effort go along when the epic sets
  them; otherwise the machine uses its own defaults. The agent's own follow-up work (CI fixes,
  rebases, autopilot) follows that machine's settings.
- **The Shepherd that leads the epic merges it.** The machine the child runs on keeps epic children
  off its merge train and does not lead the epic, so it never merges the child's PR. In an
  integration epic your drain merges it into the integration branch with the same checks as a
  child of its own: the PR is open, not a draft and targets the epic branch, CI is green, GitHub can
  merge it, and — with the critic on — your critic has reviewed exactly that head. It reviews the
  PR itself, whether or not the repo reviews every PR. When your critic requests changes, the epic
  holds and names the session there ("macbook · TASK-145"): steer that agent. A child you started on
  the other machine by hand is never merged for you; merge it from its session's merge row.
- **Once merged, it is closed on its machine.** There the child is an ordinary session, which that
  machine's drain never archives on its own. So once your drain has merged it into the integration
  branch, it asks that machine to close the session. The machine checks for itself that the PR is
  merged into an epic branch and that the agent is at rest (not working, not waiting for you, not
  shelved), then archives the session as merged. The issue keeps its claim and stays open until the
  epic lands. Until then the session is listed under **Merged** with a note — "Integrated into epic
  #3016 · closing on macbook: …" — that says what it waits for: the machine is offline, its agent is
  still active, it is shelved there, or its Shepherd is too old to do it (update it, or archive the
  session there by hand). The epic shows the same note on the child, and the herd keeps it after
  the epic is done — on its own row when the other machine's session is not listed here. Your drain
  asks again after a restart and when the machine reconnects; asking about a session already closed
  changes nothing.
- **You see it in the epic.** The child shows the machine's badge, **Open session** opens its
  session there, and the run area lists it under **Now**.
- **It holds a slot until its PR opens.** A child sent to another machine counts against the repo's
  agent slots while its start is unconfirmed or held there, and while it runs there without a PR.
  Once its PR is open, the slot is free again.
- **Done is detected here.** In an incremental epic the child is done when its issue closes. In an
  integration epic the drain checks the issue's merged pull requests on GitHub: one merged into
  the epic's integration branch counts as integrated.
- **No fallback.** When the child's machine is out of reach, has no Xcode or cannot take it, the
  epic holds and says why ("Held: the next child belongs on MacBook, which is out of reach"). Nothing
  starts on the leading Shepherd in its place. A child stacked on its predecessor's branch (stacked
  PRs) is never sent to another machine; the epic holds and names the machine instead.
- **Without other machines nothing changes.** With no machine registered, every child starts on the
  leading Shepherd as before, labels or not.

### Platform order

When several machines fit a task, the order of platforms decides. Set it under **Settings →
Machines → Automatic choice → Preferred platform**: **Linux, then macOS** (the default) or **macOS,
then Linux**.

- **It ranks only machines that fit.** The requirements decide first: a task that needs Xcode goes
  to the Mac whatever the order. Among machines of the same platform the machine ID decides.
- **Each Shepherd keeps its own.** A task lands on the same machine wherever it is submitted only if
  every connected Shepherd uses the same order. Change it on each of them.
- **It applies to new tasks.** A task that is already waiting or running keeps its machine, and a
  retry under the same `Idempotency-Key` goes where the first submission went.

## Waiting tasks

A task that cannot start on its machine right now stays visible at the top of the herd, labelled
with its machine, in one of four states. Hover the state for what it means and what happens next.

| State                    | Meaning                                                                                                          | What happens                                                                                                                                                           |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Waiting**              | The machine is asleep or out of reach. Nothing was sent.                                                         | It starts there by itself once the machine answers again and a fresh check of its capabilities passes. Without a checkout of the project, the machine clones it first. |
| **Blocked**              | The machine is back, but it lacks a requirement (for example Xcode's license is not accepted). Nothing was sent. | It starts by itself once a check passes. Fix it on the machine, or run it elsewhere.                                                                                   |
| **Busy**                 | The machine accepted the task but holds it: it is at its usage limit or at capacity.                             | The machine starts it when it has room. Cancel discards it there.                                                                                                      |
| **Start status unknown** | The task was sent, but no answer came back.                                                                      | Shepherd asks the machine, then shows the session or sends the same task again if it never arrived (see [above](#start-a-task-on-a-machine)).                          |

- **Waiting survives restarts.** The task is stored on your Shepherd. After a restart it is still
  listed and still starts once its machine is back.
- **Attachments travel late.** They are uploaded to the machine only when the task is actually
  sent, and are kept on your Shepherd until then, also beyond the usual 24 hours.
- **Cancel** removes a waiting or blocked task; nothing was ever sent. A busy task is discarded on
  the machine; if it started there in the meantime, it keeps running.
- **Run on another machine.** A waiting or blocked task offers **Run here** or **Run on …** for
  each connected machine that fits it right now, including your Shepherd. It starts there at once.
  A machine that does not fit is refused with the reason, and the task keeps waiting. A busy task
  is not moved: cancel it and start it again.
- **Only preferred is still waited for.** A task without requirements submitted on the MacBook while
  Linux is asleep waits for Linux, because Linux is preferred, and offers the MacBook as
  **Run here**. Nothing falls back by itself.
- **A failed clone ends it.** If the machine has no checkout and cannot clone the project when the
  task is sent, the task does not start and is not tried again; the herd says why.
- **Removing a machine** cancels the tasks waiting for it.
- Only the automatic choice waits. A machine you name under **Run on** or in `target` must be
  reachable, or nothing starts.

From a script, a create that waits answers `200` with `held: true` and `waiting: true`; cancel it
with `DELETE /api/remote-dispatches/{id}` and redirect it with
`POST /api/remote-dispatches/{id}/redirect` ([External Task API](external-task-api.md)).

## When nothing starts

Some tasks are refused before anything is sent: nothing is stored, waited for or started on another
machine. New Task shows the reason as a warning before you start, and again if you start anyway; the
API answers with a code ([External Task API](external-task-api.md)).

| New Task says                                             | Why                                                                                                                                                 | API                                                    |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| "No connected machine has Xcode — nothing will start."    | No connected machine that could run the project, with a checkout or by cloning it, has every requirement.                                           | `422 no_suitable_machine` with `missing`               |
| "MacBook is missing Xcode (license not accepted)."        | The machine picked under **Run on** lacks a requirement. "This machine is missing …" when this Shepherd's own fresh check refuses the task.         | `422 missing_capabilities` with `missing` (and `host`) |
| "MacBook isn't reachable right now."                      | The picked machine dropped off before you started. Only the automatic choice waits for a machine; a machine you pick must be reachable.             | `409 remote_target_unavailable`                        |
| "MacBook has no checkout of this project."                | The picked machine has no checkout, and your checkout has no `origin` to clone it from.                                                             | `422 remote_project_missing`                           |
| "MacBook could not clone the project …"                   | The machine had no checkout and its clone failed: no git access to the repository there, a folder of that name in its project folder, or a timeout. | `502 remote_clone_failed`, the clone's code in `error` |
| "… runs on a platform that isn't released for tasks yet." | A Windows machine named through the API ([Windows](#windows-modeled-not-released)).                                                                 | `422 remote_target_unreleased`                         |

Together with the machine's status (Connected, Unreachable, …) and the four states of a waiting
task, every reason a task does not run is shown as itself: offline, busy, a missing capability, an
unknown start or a refusal. None of them falls back to another machine.

## Work with its sessions

A session on another machine sits in the herd's lifecycle groups among your own, by the PR state
its machine reports: one that waits on you is under **Your turn**, with a label in its machine's
color. The machine bar under the lenses narrows the herd to one machine; it lists every connected
machine with its session count, one with none too, and marks one that can't be reached as
**disconnected**. The jump to the next waiting session includes blocked sessions on connected
machines.

Select a session on another machine in the herd. From the coordinator you can use its terminal, steer, stop
and archive it, read its activity, diff and files, answer its plan, and start or open its preview,
which opens from the machine's own tailnet address. **Continue with…** moves it here or to another
machine ([Move a session to another machine](#move-a-session-to-another-machine)). While the machine
is connected, its open PR has the same merge row as a session here: **Merge** asks the same
confirmation and runs on that machine. Relaunching and the remaining actions are not offered for it
yet: open the Shepherd on that machine for those.

When the machine drops off, for example asleep or offline, its sessions stay in the herd with their
last known state, dimmed and marked **disconnected**. Nothing is sent while it is gone, and the terminal says
so. Once the machine answers again, the same sessions come back live.

A client only needs to connect to the coordinator. If a client connects to several Shepherds, as
the iOS app can, it still shows each session once.

Notifications work the same way. When a session on a connected machine finishes, blocks, gets a
critic review or asks you to log in, the coordinator notifies the devices that are not registered
with that machine themselves. A device registered with both hears it once, from the machine.
Anything that happened while the machine was disconnected is not announced afterwards. Browsers and
iOS apps that predate this only get the coordinator's own notifications.

## Use a machine's steers and repo emojis

A Shepherd you set up recently, say on your MacBook, has none of the steers and repo emojis your
main Shepherd has. Instead of copying them, pick the main Shepherd as this one's **source of steers
and repo emojis**: this Shepherd then uses that machine's steers and emojis live and keeps its own
untouched.

1. Connect the machine ([Connect it](#connect-it)).
2. In **Settings → Machines**, click **Use its steers & emojis** on its row. This only works while
   the machine is connected, and only for the signed-in operator: an access token can't set it. The
   row then shows **Source of steers & emojis**.

One machine at a time: using another one replaces the first. **Stop using its steers & emojis**
returns to this Shepherd's own. While a source is set:

- **Edits save on the source.** **Settings → Steers** and the emoji button in the repo picker read
  and write that machine's steers and emojis. A change made there, or by another Shepherd using it,
  shows up here without a reload.
- **Projects match by forge slug.** A repo-bound steer or an emoji applies to the machine's own
  sessions here, to a checkout here with the same `owner/repo` and to a project chip of that slug,
  even when paths and folder names differ. A folder name alone never matches. An emoji for a
  project the machine has no checkout of can't be saved, and the picker says why.
- **Offline, last known state.** While the machine is out of reach, this Shepherd shows the steers
  and emojis it last got from it, read-only: the steer editor says so and locks its fields, and the
  emoji picker is disabled. Once the machine is connected again, both are current again.
- **Your own come back untouched.** Stopping, or removing the machine, brings back this Shepherd's
  own steers and emojis exactly as they were.
- **The apps follow, with one gap.** The Mac and iOS apps connected to this Shepherd get the
  machine's steers and emojis too. They match repo-bound steers against this Shepherd's repo names,
  though, so such a steer can be missing there for a checkout whose folder name differs from the
  machine's. Steers for all repos and emojis are not affected.

## Move a session to another machine

The iOS and Android apps also offer **Continue with…** with machine choice for sessions owned by the server they are connected to.

**Continue with…** in a session's menu shows a **Machine** field while another machine is connected:
this Shepherd and every connected machine released for tasks. It starts on the machine the session
runs on, and keeping it there continues the session in place, as before. Picking another machine
moves the session with its work:

1. **The session's machine snapshots the work.** It stops the agent, commits whatever the agent left
   uncommitted as one commit `wip(shepherd): hand off to <machine>` (hooks are skipped; `.gitignore`
   and Shepherd's own files stay out), and pushes the work branch with `--force-with-lease`. A branch
   someone else advanced on origin is refused, never overwritten.
2. **The target continues on the same branch.** It starts a new session (its own `TASK-…`) with a
   worktree on that very branch, so an open pull request stays the same. The chosen CLI, model,
   effort and handoff mode apply: **Continue the original task** gives the new agent the task again,
   **Summarize first** has it orient itself and wait. Its prompt names the machine and session the
   work came from. The plan file and the task's attachments travel along (up to 10), and so do the
   task amendments, the plan gate setting (an approved plan is not planned again), Autopilot, the
   task kind and the linked issue.
3. **The original is archived.** Its drain claim stays with the moved session. Its unmerged local
   branch is kept, and nothing on origin is removed.

What can go wrong, and what then:

| Outcome                                  | What happens                                                                                                                                          |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Refused before anything moved            | Same machine, no work branch (a shared checkout), a merge in progress, a landing repair, bootstrap or train session, an unfit machine: nothing stops. |
| Commit or push failed                    | The agent is resumed where it was; the reason is shown.                                                                                               |
| The target refused or failed to start it | The agent of the original is resumed; nothing was archived.                                                                                           |
| The target holds it (usage, capacity)    | The work is pushed and the original archived; the target starts it once it has room.                                                                  |
| The target did not answer                | Nothing is undone: it may have started there, and the dispatch keeps checking. The original stays stopped: archive it once the session appears.       |
| A file did not come along                | The move goes on; the new agent's prompt names the missing file.                                                                                      |

While a move is in flight (at most 10 minutes) no automatic steer or resume brings the original's
agent back. Moving needs both machines on the same release: it raised the federation level to 4.
A move to this Shepherd needs a checkout of the project here; a move to another machine clones it
there first when it has none. From a script: `POST /api/sessions/{id}/move` with
`{ "target": { "instanceId": "…" }, "agentProvider", "model", "effort", "handoffMode" }`.

## Update its Shepherd

When a connected machine's Shepherd is behind its branch, the update badge in the top bar lights up
for it too. With other machines involved the badge counts machines instead of commits; hover it to
see which machine needs how many commits. Its window lists every machine: this one, each machine
that is behind with the commits it would get, and the ones that are up to date or out of reach.

- **One machine:** **Update** in its row. The coordinator follows the machine's deploy until its new
  version is live.
- **All at once:** **Update all** starts every machine that is behind together. This machine goes
  last, because its update restarts Shepherd and reloads the page.
- **Local changes on a machine:** when uncommitted changes in the machine's checkout block the pull,
  its row lists them. Discard them and update, or skip the machine and commit them there yourself.
  This machine waits for that choice.

A machine updates itself the way its own window would, so the same rules apply there. A Shepherd run
by the Mac app updates through the app: its row reports that the update could not start.

## The trust decision

Connecting a machine hands the coordinator a Full token for it. Decide that as you would hand
someone your login.

- **What the token allows:** everything you can do on that machine: start agents, steer sessions
  and their live terminals, and administer it, across every repository. Anyone who can sign in to
  the coordinator gets that reach through it. Only connect Shepherds you control.
- **Where it is kept:** in the coordinator's database, on the server. It is never shown again, sent
  to a browser or app, or written to a log, and only goes to that machine, in the `Authorization`
  header. Redirects are never followed.
- **How to cut it:** revoke the token on the machine under **Settings → Access**; that takes effect
  at once. **Remove** on the coordinator forgets the address and the token there; revoke it on the
  machine as well.
- **Who can reach the address:** the devices your Tailscale access rules let through. Beyond the
  health check they still need the password or a token.
- **No extra rights:** a request through the coordinator is checked against the caller's own scope
  and repositories first, and the machine checks everything again itself.

## Limits

- **No unpushed changes.** The machine works from its own checkout and the base branch as pushed to
  origin. Commits and edits that exist only on the coordinator don't travel.
- **No live migration.** A session stays on the machine it started on until you move it with
  **Continue with…**. A move hands over the pushed branch, not the agent's conversation: the new
  agent starts fresh from the task and the work ([Move a session](#move-a-session-to-another-machine)).
- **No silent fallback.** A task meant for a machine that is out of reach does not start on
  another one by itself: it waits for that machine until you cancel it or run it elsewhere.
- **Follow-up work stays on the machine:** review, pull request and merge are its Shepherd's.
- **No cloning.** A machine works from its own checkout of the project. Shepherd never clones one
  for it.
- **No waking up.** Shepherd doesn't wake a sleeping machine (no Wake-on-LAN). A task waiting for it
  starts once you wake it.
- **One machine per task.** A task for several platforms ("change it on macOS, iOS and Android") is
  not split into one task per platform. Split it yourself.
- **No rule files.** The choice is made per task, from what it needs, never from rules kept in the
  repository or a subproject.
- **Each Shepherd keeps its own.** Drain and epics, merging, settings (the platform order too),
  usage limits and backlogs stay with each Shepherd. Nothing is merged across machines. The one
  exception is opt-in: a Shepherd can use a connected machine's steers and repo emojis instead of
  its own ([Use a machine's steers and repo emojis](#use-a-machines-steers-and-repo-emojis)). A
  drain sends a child that needs another machine there, but its run stays with the Shepherd that
  leads it ([Epic children on another machine](#epic-children-on-another-machine)).
- **Windows** is listed, but not released for tasks ([below](#windows-modeled-not-released)).

## Windows: modeled, not released

Windows is part of the model, but no task runs on it yet: Shepherd itself, its herdr connection, its
paths and worktrees are not proven on Windows. That is separate work.

- A Shepherd on Windows can be connected. **Settings → Machines** lists it with its platform and
  checked capabilities, marked **Not released**.
- The automatic choice never picks it, and **Run on** doesn't offer it. Named through the API it is
  refused with `remote_target_unreleased`, and nothing is sent.
- On its own it doesn't turn the automatic choice on: with only Windows machines connected, New Task
  stays as it is without machines.
- It becomes a machine for tasks only once Shepherd's compatibility with Windows is proven.

## Test a branch on two machines

A released Shepherd doesn't know endpoints still in review, so for those both machines run the
branch. Keep it apart from the Shepherd you use every day: its own port, database, herdr session
and checkouts, so the live instance is never touched or restarted.

**Linux**, next to a live Shepherd on port 7330. Run these from a plain terminal, not from inside
a herdr pane:

```bash
git -C <your shepherd checkout> fetch origin <branch>
git -C <your shepherd checkout> worktree add ~/shepherd-branch FETCH_HEAD
cd ~/shepherd-branch && bun install && (cd ui && bun install && bun run build)

# a separate clone of the project to test with, outside the live instance's checkouts
mkdir -p ~/.shepherd-branch ~/shepherd-acceptance
git clone <project url> ~/shepherd-acceptance/<repo>

# the branch's own herdr session; keep it running in a second terminal
herdr --session branch server

SHEPHERD_PORT=7350 \
SHEPHERD_DB="$HOME/.shepherd-branch/shepherd.db" \
SHEPHERD_REPO_ROOT="$HOME/shepherd-acceptance" \
SHEPHERD_PREVIEW_PORT_BASE=8201 \
HERDR_SESSION=branch \
bun run start
```

- `SHEPHERD_PORT=7350` keeps it off the live port; its agent listener takes the next port, 7351.
- `SHEPHERD_DB` gives it its own password, tokens, machines and sessions. A fresh database prints a
  generated password once; set `SHEPHERD_PASSWORD` to choose one.
- `SHEPHERD_REPO_ROOT` points at the separate clone, so the live instance's checkouts and worktrees
  stay out of it.
- `SHEPHERD_PREVIEW_PORT_BASE=8201` gives its previews their own ports. Required: at startup
  Shepherd clears its whole preview range (8001–8016 by default) from `tailscale serve`, which
  would remove the live instance's preview mappings.
- `HERDR_SESSION=branch` gives its agents their own herdr session, apart from the live herd.

Make it reachable with `tailscale serve --bg --https 7350 http://127.0.0.1:7350`
(`https://<host>.<tailnet>.ts.net:7350`). Afterwards stop it with Ctrl-C, remove the mapping with
`tailscale serve --https=7350 off`, and stop and delete its herdr session with
`herdr --session branch server stop` and `herdr session delete branch`.

**Mac:** follow **Two-machine test from a branch checkout** under
[Reach the local server from your tailnet](../native/docs/getting-started.md#reach-the-local-server-from-your-tailnet)
in the Mac guide: its own worktree, database and herdr session, reachable in the tailnet.

## Check a two-machine setup end to end

Run this after setting up, after an update, and to accept a change to this feature. Linux is the
coordinator, the Mac the machine; the project is checked out on both.

| #   | Step                                                                                                             | Expected                                                                                                                                                                    |
| --- | ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Connect the Mac on Linux, and Linux on the Mac.                                                                  | Both show **Connected**, with version, platform, projects and capabilities (Xcode, SDKs, simulator on the Mac).                                                             |
| 2   | On Linux, start an Xcode task (build and test the app) with **Run on: MacBook**.                                 | It starts on the Mac: worktree, agent and `xcodebuild` run there, with no system dialog waiting. Linux lists it under the MacBook.                                          |
| 3   | Open its terminal on Linux and type.                                                                             | The live terminal of the Mac session; input reaches the agent there.                                                                                                        |
| 4   | Steer it with a reply.                                                                                           | The agent on the Mac receives it.                                                                                                                                           |
| 5   | Stop it.                                                                                                         | The agent on the Mac stops its turn.                                                                                                                                        |
| 6   | Open its diff and files.                                                                                         | The Mac worktree's changes and files.                                                                                                                                       |
| 7   | Start its preview.                                                                                               | It runs on the Mac and opens from the Mac's tailnet address.                                                                                                                |
| 8   | Put the Mac to sleep, then wake it.                                                                              | Linux marks its sessions disconnected with the last known state; after waking, the same sessions come back live.                                                            |
| 9   | Cut the network (Tailscale off on the Mac), try a reply and the terminal, then restore it.                       | Linux says the Mac isn't reachable, sends nothing and runs nothing itself; after restoring, everything works again.                                                         |
| 10  | On the Mac, start a task with **Run on:** the Linux machine.                                                     | It runs on Linux and shows up on the Mac under the Linux machine.                                                                                                           |
| 11  | Connect the iOS app to both Shepherds.                                                                           | Every session appears exactly once.                                                                                                                                         |
| 12  | Archive the task from Linux.                                                                                     | It is archived on the Mac and leaves both herds.                                                                                                                            |
| 13  | When testing a branch: check the live instance.                                                                  | It kept running throughout; its database, herdr session, checkouts and preview mappings were never touched.                                                                 |
| 14  | On Linux and on the Mac, open New Task on **Automatic**, add the **Xcode** requirement.                          | Both show "→ MacBook", hover: "Needs Xcode"; started from either side, it runs on the Mac.                                                                                  |
| 15  | Remove the requirement and start it on each side.                                                                | Both show the Linux machine, hover: "No special requirements – preferred: Linux"; it runs on Linux, and the session shows that reason.                                      |
| 16  | Put the Mac to sleep and start the Xcode task on Linux.                                                          | It waits: Linux shows **Waiting** in the MacBook's group, with "Needs Xcode". Nothing runs on Linux instead.                                                                |
| 17  | Restart the Linux Shepherd, then wake the Mac.                                                                   | The task is still waiting after the restart; once the Mac is back it starts there, once.                                                                                    |
| 18  | Put the Mac to sleep again, start another Xcode task and pick **Run here** on Linux.                             | Not offered: Linux lacks Xcode. Through the API the redirect is refused with `missing_capabilities`; the task keeps waiting.                                                |
| 19  | Cancel that waiting task, then wake the Mac.                                                                     | It never starts anywhere.                                                                                                                                                   |
| 20  | On Linux, type "Erweitere die native macOS-App" in New Task.                                                     | The chip **Xcode** appears, tagged "from task", and it shows "→ MacBook" (hover: "Needs Xcode").                                                                            |
| 21  | Replace the prompt with "Implementiere die Web-Einstellungen".                                                   | No chip, and the Linux machine (hover: "No special requirements – preferred: Linux").                                                                                       |
| 22  | Replace it with "Passe die App an das neue Logo an".                                                             | New Task asks what the task needs; **Start** stays disabled until you pick an answer.                                                                                       |
| 23  | On Linux, add the **Xcode** chip and pick **This machine** under **Run on**.                                     | New Task warns that the Linux machine is missing Xcode; starting it anyway starts nothing.                                                                                  |
| 24  | Make Xcode go missing while a task waits ([below](#xcode-missing-on-purpose)).                                   | **Blocked** in the MacBook's group, naming Xcode: only the Command Line Tools. Nothing starts.                                                                              |
| 25  | Bring Xcode back ([below](#xcode-missing-on-purpose)).                                                           | The task starts on the Mac, once.                                                                                                                                           |
| 26  | Lose an answer on purpose ([below](#lose-an-answer-on-purpose)).                                                 | One session on the Mac; the repeated request answers that same session. Nothing runs twice.                                                                                 |
| 27  | In Shepherd for Mac and on iOS, repeat 14, 15 and 20–22.                                                         | The same reason and question as in the web UI; each task starts on the same machine.                                                                                        |
| 28  | On the Mac, remove the Linux machine, then open Settings → Machines on the Mac.                                  | Linux shows under **They see your sessions** as **One direction only**, with **Connect … here**; reconnected: **Both directions**.                                          |
| 29  | On Linux, start a task for a project checked out only on Linux, with **Run on: MacBook (macOS) · clones first**. | New Task says the MacBook clones it first. The project lands in the Mac's project folder and the task starts there; the next New Task lists the MacBook without the marker. |

### Xcode missing on purpose

Rows 24 and 25 check that a missing Xcode is named and that nothing starts without it.

1. Turn Tailscale off on the Mac and start an Xcode task on Linux: it waits for the MacBook.
2. On the Mac, select the Command Line Tools instead of Xcode, then turn Tailscale on:

   ```bash
   sudo xcode-select -s /Library/Developer/CommandLineTools
   ```

   Before Linux sends the task, it asks the Mac for a fresh check. That check finds only the
   Command Line Tools, so the task is **Blocked**, and Settings → Machines on Linux names it too.

3. Select Xcode again, choose **Check capabilities** in Settings → Machines on the Mac (or wait up
   to five minutes for its own check), then **Check now** for the MacBook on Linux:

   ```bash
   sudo xcode-select -s /Applications/Xcode.app
   ```

### Lose an answer on purpose

Row 26 needs an access token on the Linux branch Shepherd and the absolute path of its checkout of
the project. On the Linux host, send the task and stop the branch Shepherd hard a second later. Stop
it by the process that listens on its loopback port, not by port alone: `tailscale serve` listens on
the same port number.

```bash
pid=$(ss -ltnpH 'src 127.0.0.1:7350' | grep -o 'pid=[0-9]*' | cut -d= -f2)
curl -s -X POST https://<linux>.<tailnet>.ts.net:7350/api/sessions \
  -H 'Authorization: Bearer <token>' -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: acceptance-lost-1' \
  -d '{"repoPath":"<checkout>","baseBranch":"main","prompt":"Build the macOS app and run its tests","requirements":["xcode"]}' &
sleep 1; kill -9 "$pid"
```

Start the branch Shepherd again as before, then send the same `curl` once more. Whether it stopped
before or after the task reached the Mac, the task runs there exactly once.

The automated counterpart, `test/machines-two-instances.test.ts`, runs in `bun run test`: two
Shepherd processes with their own ports and state, a cut network between them and a crash of the
coordinator. It covers manual assignment, the automatic choice from either Shepherd and client, the
question about an unclear task, a lost answer, and a task that waits for an unreachable or
Xcode-less Mac across a crash of the coordinator and starts there once the Mac is back.

## Check slot per machine

Settings → Machines shows each connected machine's heavy-check slot (budget in use, queue length, memory brake, RAM), read from its `GET /api/heavy-slot` on every connection check. The budget is configured on the machine itself. While a machine is unreachable the last known state is shown, marked as such; an older release that has no such route reports nothing. The cards of that machine's sessions show their slot line (holding the slot, or their place in its queue) from the same snapshot, never this Shepherd's own slot; while the machine is unreachable they show none.

The slot popover also lists each session's last check result with the commit it ran on. A result is bound to that commit and to the uncommitted state of the worktree when the check started: once either changes, a pass is shown as stale instead of green, and a failure keeps its red mark with a stale note.
