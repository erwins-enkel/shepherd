# Android: "Needs you" first

Design boards for the Android app's phone layout (412 × 915 dp). They are a reference for how it
should look and behave, not code to port. `canvas.json` has their arrangement.

| Board                            | Shows                                               | Built                       |
| -------------------------------- | --------------------------------------------------- | --------------------------- |
| `NeedsYou`                       | The herd screen: what waits for the operator on top | With these boards           |
| `Menu`, `Repos`                  | The two sheets of the bottom bar                    | With these boards           |
| `Main`                           | The herd with All and Ready as tabs                 | No: `NeedsYou` replaces it  |
| `Next`, `NewTask`                | Up Next and New Task in the same look               | Follow-up                   |
| `Chat`, `PullRequest`            | One session                                         | Follow-up                   |
| `Shade`                          | Answering from the notification                     | Follow-up                   |
| `TodayHerd`, `TodayChat`, `Pwa…` | Frames for screenshots of the state before          | The pictures aren't in here |

The app before and after, with its two sheets: [`built/before-after.png`](built/before-after.png).

Where `Main` and `NeedsYou` differ, `NeedsYou` counts.

## Where the app differs from the boards

- **Merge asks first.** The board merges on the first tap. The app opens its confirmation.
- **"Halt working agents"** in `Menu` is a follow-up.
- **Touch targets** are at least 48 dp; the boards draw some at 44.

The reasoning behind the layout, reading at the top and acting at the bottom, is in
[mobile-herd](../mobile-herd/README.md), under "Variante E". Colours and type come from `DESIGN.md`.
