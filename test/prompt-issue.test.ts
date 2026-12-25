import { expect, test } from "bun:test";
import { workIssueNumbers } from "../src/prompt-issue";
import { fenceUntrusted } from "../src/untrusted";

const SLUG = "acme/app";

test.each<[string, number[]]>([
  ["work issue #12", [12]],
  ["Work on issue #12: Login fails", [12]],
  ["please fix #12", [12]],
  ["Fix the bug #12, see #3 for context", [12]],
  ["implement acme/app#12", [12]],
  ["Implement ACME/App#12", [12]],
  ["take care of the following issue: #12", [12]],
  ["work on https://github.com/acme/app/issues/12", [12]],
  ["https://github.com/acme/app/issues/12#issuecomment-5", [12]],
  ["fix [#12](https://github.com/acme/app/issues/12)", [12]],
  ["Work on https://github.com/acme/app/issues/12. Then update the docs.", [12]],
  [
    "fix https://git.x/sub/acme/app/issues/12?tab=1, https://git.x/sub/acme/app/issues/13",
    [12, 13],
  ],
  ["#12", [12]],
  ["Issue #12.", [12]],
  ["work #12 and #13", [12, 13]],
  ["fix issues #1, #2 and #3", [1, 2, 3]],
  ["fix #12, then resolve #12", [12]],
  ["Bearbeite Issue #12: Login kaputt", [12]],
  ["arbeite an #12", [12]],
  ["übernimm Ticket #12", [12]],
  ["kümmere dich um #12", [12]],
  ["setze #12 um", [12]],
  ["Issue #12 bitte beheben", [12]],
  ["#12 und #13 umsetzen", [12, 13]],
  ["Can you fix #12?", [12]],
  ["I want to work on issue #12", [12]],
  ["Please try to fix #12", [12]],
  ["Read the docs. Then implement #12.", [12]],
  ["We need to fix #12 before the release", [12]],
  ["Work on issue #12\nThe login is broken since 2.0", [12]],
  ["Kannst du bitte Issue #12 beheben?", [12]],
  ["Wir müssen #12 beheben", [12]],
  ["Fix #12 today", [12]],
  ["Work issue #12 end to end", [12]],
  ['Work on issue #12 "Login fails"', [12]],
  ["Fix #12 for users who have no email", [12]],
  ["Fix #12 to make sure login does not crash", [12]],
  ["Fix #12 as it is blocking the release", [12]],
  ["Fix #12 properly this time, the last try was wrong", [12]],
  ["Arbeite am Issue #12", [12]],
  ["Can you now fix #12", [12]],
  ["We need to first fix #12", [12]],
  ["Wir müssen zuerst #12 beheben", [12]],
  ["Kannst du dann #12 beheben", [12]],
  ["Kannst du #12 zuerst beheben", [12]],
  ["Fix #12 this week", [12]],
  ["Fix #12\nSteps to reproduce: open the page", [12]],
  ["Work on issue #12\n\nDetails: see the log", [12]],
  ["Fix #12\nNotes: none", [12]],
  ["Fix #12\nUsers get a blank page", [12]],
  ["Fix #12\nDon't touch the API", [12]],
  ["Fix #12\nStill open is the design", [12]],
  ["Fix #12\nMust not break the API", [12]],
  ["Fix #12\nNeeds a test", [12]],
  ["Fix issue #12 reported by the customer", [12]],
  ["Work on issue #12 assigned to me", [12]],
  ["Fix #12 related to login", [12]],
  ["Fix #12 CSS overflow in the sidebar", [12]],
  ["Work on #12 Settings dialog crash", [12]],
  ["Fix #12 caused by the new parser", [12]],
  ["Fix #12 introduced in 2.0", [12]],
  ["Fix #12 needed for the release", [12]],
  ["Fix #12 as described there", [12]],
  ["Fix #12 across all packages", [12]],
  ["Fix #12 with the updated tests", [12]],
  ["Fix #12 based on the comments", [12]],
  ["Bearbeite #12 heute", [12]],
  ["Bearbeite #12 als nächstes", [12]],
  ["Bearbeite #12 bis Freitag", [12]],
  ["Can you please just fix #12 yourself", [12]],
  ["work issue #12\nthe login is broken since 2.0", [12]],
  ["fix #12\ndo not touch the API", [12]],
  ["Refactor the parser. Fix #12.", [12]],
  ["Do not touch the API. Fix #12.", [12]],
  ["fix #12 but not in the UI", [12]],
  ["Bearbeite #12 und ändere die API nicht", [12]],
  ["Bearbeite Issue #12: Login geht nicht", [12]],
])("work phrase: %s", (prompt, numbers) => {
  expect(workIssueNumbers(prompt, SLUG)).toEqual(numbers);
});

test.each([
  "Refactor the login form",
  "see #12 for context",
  "fix [the login](https://github.com/acme/app/issues/12)",
  "do it like #12",
  "Fix the regression from #12",
  "this was fixed in #12",
  "Add a changelog line: Fixes #12",
  "include `Closes #12` in the body",
  "don't work on issue #12",
  "do not fix #12",
  "bearbeite #12 nicht",
  "nicht #12 bearbeiten",
  "PR #12 fixen",
  "work on #12-foo",
  "fix page.html#12",
  "work on other/repo#12",
  "work on https://github.com/other/repo/issues/12",
  "fix https://github.com/acme/app/pull/12",
  // The word is a noun, or the sentence describes work.
  "Find out why CI build #512 failed",
  "Build #512 failed, look at the log",
  "Revert the fix #12, it broke login",
  "Revert the\nfix #12",
  "Fix #12 broke login",
  "Fix #12's typo in the docs",
  "Review the work #12 did",
  "How did we fix #12?",
  "TASK-5 will fix #12",
  "the PR that tries to fix #12",
  "Commit message: fix #12",
  "Fix #12 needs to be reverted",
  "Fix #12 in 2.0 broke login",
  "Fix #12\nbroke login",
  "What do we need to fix #12?",
  "Which PR was meant to fix #12?",
  "Should we fix #12?",
  "Review the PR that is going to fix #12",
  "The PR should rebase and fix #12",
  "Agents read the docs, then implement #12",
  "I will fix #12, you review the rest",
  "Changes in this PR:\n- fix #12",
  "The reviewer wrote:\n> Looks bad. Fix #12.",
  'The title is "Nope. Fix #12."',
  "Review den PR, der #12 beheben soll",
  "Review die PRs, die #12 beheben",
  "TASK-5 soll #12 bearbeiten",
  "TASK-5 soll testen und #12 bearbeiten",
  "Welcher PR soll #12 beheben?",
  "Welche Session wird Issue #12 umsetzen?",
  "#12 beheben ist nicht nötig",
  "#12 beheben wir morgen",
  "Fix #12 looks wrong",
  "Work on #12 isn't done yet, so mock the endpoint",
  "Work on #12 isn’t done yet",
  "Work on #12\nisn't done yet",
  "Work on #12 hasn't started, use a stub",
  "Work on #12 won't finish today",
  "Work on #12 continues in another branch",
  "Work on #12 in the other branch went well",
  "Work on #12 blocks the release",
  "Work on #12 stopped last week",
  "Work on #12 already in progress",
  "Fix #12 added a cache",
  "Fix #12 introduced a regression",
  "Fix #12 caused the outage",
  "Fix #12 made login slow",
  "Fix #12 never landed",
  "Work on #12 not now",
  "Bearbeite #12 in der API nicht",
  "I want to fix #12 myself",
  'Fix #12 "Login fails" broke CI',
  // Negated anywhere in the sentence, or after the whole list.
  "Do not try to fix #12 here",
  "Don't refactor or fix #12",
  "Never start work on #12",
  "Do not do any of these:\n- fix #12",
  "Do not do any of these:\n1. fix #12",
  "Do not do any of these:\n- a rewrite.\n- fix #12",
  "Do not try to\nfix #12",
  "bearbeite #12 und #13 nicht",
  "bearbeite #12 und #13 heute noch nicht",
  "nicht #12 und #13 bearbeiten",
  "bitte nicht versuchen, #12 zu lösen oder #13 bearbeiten",
  "PR #12 und #13 fixen",
  // Prompts of real unlinked sessions.
  'Fix pull request #217 ("chore(deps): bump the group")',
  "Review PR #1462 as described. Also fix anything you find",
  'Bring the integration branch of epic #107 ("M3") up to date',
  "Fix the alerts in `bun.lock` (GitHub code scanning, default branch): #179 #223 #232.",
  "do the post steps for msp-mcp\nTASK-7895\n#510\nwith me",
  "Selected PRs:\n- #402 chore(deps-dev): bump",
])("no work phrase: %s", (prompt) => {
  expect(workIssueNumbers(prompt, SLUG)).toEqual([]);
});

test("a phrase inside untrusted or code fences is data, not a request", () => {
  expect(workIssueNumbers(`Triage:\n${fenceUntrusted("log", "fix #12")}`, SLUG)).toEqual([]);
  expect(workIssueNumbers("Explain:\n```\nfix #12\n```", SLUG)).toEqual([]);
});

test("without a repo slug only bare references count", () => {
  expect(workIssueNumbers("fix #12", null)).toEqual([12]);
  expect(workIssueNumbers("fix acme/app#12", null)).toEqual([]);
});

test("whitespace between the words does not matter", () => {
  expect(workIssueNumbers("fix   the\n\n issue :\n #12", SLUG)).toEqual([12]);
});

// Each was, or could become, quadratic: the scan runs on the server's one event loop.
test.each<[string, string]>([
  ["whitespace after a verb", `#1 fix${" ".repeat(200_000)}x`],
  ["line breaks after a filler", `#1 fix the${"\n".repeat(200_000)}x`],
  ["whitespace after a negation", `#1 not${" ".repeat(200_000)}fix x`],
  ["a reference list", `fix ${"#1, ".repeat(50_000)}nicht`],
  ["a reference list without a verb", `${"#1 und ".repeat(30_000)}x`],
  ["fillers", `#1 fix${" the".repeat(50_000)} x`],
  ["URLs", `#1 ${"https://x/a/b/issues/1/".repeat(10_000)}`],
  ["orders", "#1 and fix #1".repeat(15_000)],
  ["refused orders", `not ${"and fix #1 ".repeat(18_000)}`],
  ["sentences", "Fix #1. ".repeat(25_000)],
  ["bullets", "\n- fix #1".repeat(20_000)],
  ["joined URLs", "https://x/a/b/issues/1?,".repeat(40) + " x y"],
  ["joined URLs after a verb", "fix " + "https://x/a/b/issues/1?,".repeat(40) + " x y"],
  ["URLs in URLs", "setze " + "https://x/a/b/issues/1/a/b/issues/2,".repeat(40) + " x y"],
  ["glued URLs", "fix " + "https://x/a/b/issues/1/".repeat(40) + " x y"],
  ["joined references", "fix " + "a/b#1,".repeat(3_000) + " x y"],
  ["low quotes", `#1 ${"„".repeat(200_000)}`],
  ["low quotes, short", `#1 ${"„ ".repeat(9_000)}`],
  ["statement text", `fix #1 ${"the login ".repeat(20_000)}is`],
  ["quotes", `#1 ${'"'.repeat(200_000)}`],
  ["open URLs after verbs", `#1 ${"fix https://x/".repeat(15_000)}`],
])("a huge prompt of %s parses quickly", (_, prompt) => {
  const started = performance.now();
  workIssueNumbers(prompt, SLUG);
  expect(performance.now() - started).toBeLessThan(250);
});

test("the scan limit never cuts a reference in half", () => {
  for (let pad = 19_985; pad <= 20_000; pad++) {
    const found = workIssueNumbers(`${"a".repeat(pad)} fix #1234`, SLUG);
    expect([[], [1234]]).toContainEqual(found);
  }
});

// A word the grammar matches in two ways inside a repeated group backtracks exponentially.
test("no repeated request word makes the parser hang", () => {
  const vocabulary =
    "also|also,|please|ok|okay|now|then|first|next|just|bitte|jetzt|dann|danach|can you|could you|i want to|we need to|" +
    "let's|help me|go ahead and|try to|kannst du|ich will|wir müssen|start work on|continue|fix|work on|" +
    "work|do|take on|arbeite an|kümmere dich um|setze|the|das|open|github|issue|issue:|feature request|" +
    '#1|#1,|#1 and|#1 und|and|und|fix #1|#1 bitte|#1 beheben|is|not|nicht|„|“|"|`|>|(|[';
  const started = performance.now();
  for (const word of vocabulary.split("|")) {
    for (const count of [40, 4_000]) {
      for (const tail of ["", "#1", "fix #1", "x"])
        workIssueNumbers(`${`${word} `.repeat(count)}${tail} #1 y`, SLUG);
    }
  }
  expect(performance.now() - started).toBeLessThan(5_000);
}, 10_000);
