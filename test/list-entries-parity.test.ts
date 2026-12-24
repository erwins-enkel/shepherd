import { expect, test } from "bun:test";
import {
  checkBrowserHost,
  checkEgressHost,
  checkReviewBot,
  checkSharedRepo,
  SHARED_REPOS_MAX,
  PRIORITY_LABEL as UI_PRIORITY_LABEL,
  REVIEW_FEEDBACK_PRESET_BOTS as UI_REVIEW_FEEDBACK_PRESET_BOTS,
} from "../ui/src/lib/list-entries";
import { MAX_SHARED_REPOS } from "../src/shared-repos";
import {
  validateBrowserAllowedHosts,
  validateEgressExtraHosts,
  validateSharedRepos,
} from "../src/validate";
import { PRIORITY_LABEL } from "../src/drain-core";
import { normalizeBotLogin, REVIEW_FEEDBACK_PRESET_BOTS } from "../src/review-feedback-core";

// The repo settings' list fields check each entry client-side before the PUT (#3446). A client
// rule that drifts from the server's either refuses a host the server takes or lets one through
// that the PUT then rejects — so both run over the same inputs here.
const HOSTS = [
  "app.example.com",
  "App.Example.COM",
  "  padded.example.com ",
  "xn--bcher-kva.example",
  "a-b.example.com",
  "1.2.3.4",
  "localhost",
  "https://x.com",
  "x.com:443",
  "x.com:8443",
  "*.x.com:22",
  "x.com:",
  "x.com:0",
  "x.com:0443",
  "x.com:65536",
  "x.com:22:23",
  "x.com/a",
  "*.x.com",
  "*.X.Com",
  "*.com",
  "*x.com",
  "a.*.com",
  "*.*.x.com",
  "*.1.2.3.4",
  "1.2.3.4:22",
  "-x.com",
  "x-.com",
  "x..com",
  ".x.com",
  "a_b.com",
  "a b.com",
  "",
  "   ",
];

test.each(HOSTS)("egress host %j: client and server agree", (raw) => {
  const client = checkEgressHost(raw, []);
  const server = validateEgressExtraHosts([raw]);
  expect(client.ok).toBe(server.ok);
  if (client.ok && server.ok) expect([client.value]).toEqual(server.value);
});

test.each(HOSTS)("browser host %j: client and server agree", (raw) => {
  const client = checkBrowserHost(raw, []);
  const server = validateBrowserAllowedHosts([raw]);
  expect(client.ok).toBe(server.ok);
  if (client.ok && server.ok) expect([client.value]).toEqual(server.value);
});

test("the built-in priority label matches the drain's", () => {
  expect(UI_PRIORITY_LABEL).toBe(PRIORITY_LABEL);
});

test("the review-bot preset matches the server's (#4126)", () => {
  expect(UI_REVIEW_FEEDBACK_PRESET_BOTS).toEqual([...REVIEW_FEEDBACK_PRESET_BOTS]);
});

test.each(["Claude", "  CodeRabbitAI[bot] ", "copilot-pull-request-reviewer"])(
  "review bot %j: the client normalizes like the server",
  (raw) => {
    const client = checkReviewBot(raw, []);
    expect(client).toEqual({ ok: true, value: normalizeBotLogin(raw) });
  },
);

test.each([
  "owner/name",
  " Owner/Name.js ",
  "https://github.com/o/r",
  "https://github.com/o/r.git",
  "https://github.com/o/r/",
  "https://GitHub.com/o/r.git/",
  "https://user@github.com/o/r",
  "git@github.com:o/r.git",
  "ssh://git@github.com/o/r",
  "https://github.com/o/r/tree/main",
  "https://gitlab.com/o/r",
  "git@gitlab.com:o/r",
  "github.com/o/r",
  "o",
  "o/",
  "/r",
  "o/r/x",
  "o/..",
  "o/.git",
  "o_x/r",
  "o/r x",
  "",
])("shared repo %j: client and server agree", (raw) => {
  const client = checkSharedRepo(raw, []);
  const server = validateSharedRepos([raw]);
  expect(client.ok).toBe(server.ok);
  if (client.ok && server.ok) expect([client.value]).toEqual(server.value);
});

test("shared repos: same cap, and duplicates ignore case", () => {
  expect(SHARED_REPOS_MAX).toBe(MAX_SHARED_REPOS);
  expect(checkSharedRepo("O/R", ["o/r"])).toEqual({ ok: false, reason: "duplicate" });
});
