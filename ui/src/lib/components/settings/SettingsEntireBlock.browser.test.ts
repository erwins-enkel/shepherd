import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-svelte";
import { page, userEvent } from "vitest/browser";
import "../../../app.css";
import { m } from "#lib/paraglide/messages.js";
import type { EntireHost, EntireStatus, EntireTestResult } from "#lib/types.js";
import {
  addEntireGitInclude,
  deleteEntireConnection,
  getEntireStatus,
  putEntireConnection,
  testEntireConnection,
} from "#lib/api.js";

vi.mock("#lib/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#lib/api.js")>()),
  getEntireStatus: vi.fn(),
  testEntireConnection: vi.fn(),
  putEntireConnection: vi.fn(),
  deleteEntireConnection: vi.fn(),
  addEntireGitInclude: vi.fn(),
}));

const { default: Block } = await import("./SettingsEntireBlock.svelte");

const HOST = "aws-eu-central-1.entire.io";
const SECRET = "ent_svc_test-only";
const DAY = 86_400_000;

const status = (over: Partial<EntireStatus> = {}): EntireStatus => ({
  hosts: [],
  restartRequired: false,
  gitInclude: { path: "/s/entire-git/gitconfig", present: true },
  forgesPath: "/s/forges.json",
  ...over,
});
const connected = (over: Partial<EntireHost> = {}): EntireHost => ({
  host: HOST,
  secretValid: true,
  accountId: "01ABC",
  secretCreatedAt: Date.now(),
  expiresAt: Date.now() + 80 * DAY,
  expiry: "ok",
  daysLeft: 80,
  ...over,
});
const tested = (over: Partial<EntireTestResult> = {}): EntireTestResult => ({
  accountId: "01ABC",
  secretCreatedAt: Date.now(),
  repos: [{ slug: "et/acme/web", host: HOST, permission: "write" }],
  truncated: false,
  ...over,
});

const button = (name: string) => page.getByRole("button", { name, exact: true });
const group = () => button(m.settings_entire_title());
const field = (label: string) => page.getByLabelText(label, { exact: true });
const text = (t: string) => page.getByText(t, { exact: true });

async function openWith(s: EntireStatus) {
  vi.mocked(getEntireStatus).mockResolvedValue(s);
  const view = render(Block, {});
  await expect.element(group()).toBeInTheDocument();
  await userEvent.click(group());
  return view;
}
async function fillIn() {
  await userEvent.fill(field(m.settings_entire_host_label()), HOST);
  await userEvent.fill(field(m.settings_entire_secret_label()), SECRET);
}

beforeEach(() => void vi.mocked(getEntireStatus).mockResolvedValue(status()));
afterEach(() => {
  vi.resetAllMocks();
  document.body.innerHTML = "";
});

describe("SettingsEntireBlock", () => {
  it("tests first, then saves, and offers the restart; the secret is gone from the page", async () => {
    vi.mocked(testEntireConnection).mockResolvedValue(tested());
    vi.mocked(putEntireConnection).mockResolvedValue(
      status({ hosts: [connected()], restartRequired: true }),
    );
    await openWith(status());
    expect(button(m.common_save()).query()).toBeNull();
    await fillIn();
    await userEvent.click(button(m.settings_entire_test()));
    await expect.element(text("et/acme/web")).toBeVisible();

    await userEvent.click(button(m.common_save()));
    expect(putEntireConnection).toHaveBeenCalledWith({
      host: HOST,
      secret: SECRET,
      validDays: 90,
    });
    await expect.element(button(m.settings_entire_restart())).toBeVisible();
    expect(field(m.settings_entire_secret_label()).query()).toBeNull();
  });

  it("shows why Entire refused the login and offers no Save", async () => {
    vi.mocked(testEntireConnection).mockResolvedValue({
      error: "login_refused",
      reason: "subject_token is invalid",
    });
    await openWith(status());
    await fillIn();
    await userEvent.click(button(m.settings_entire_test()));
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent(m.settings_entire_err_refused({ reason: "subject_token is invalid" }));
    expect(button(m.common_save()).query()).toBeNull();
  });

  it("asks for a new test once the secret changes", async () => {
    vi.mocked(testEntireConnection).mockResolvedValue(tested());
    await openWith(status());
    await fillIn();
    await userEvent.click(button(m.settings_entire_test()));
    await expect.element(button(m.common_save())).toBeVisible();
    await userEvent.fill(field(m.settings_entire_secret_label()), `${SECRET}x`);
    expect(button(m.common_save()).query()).toBeNull();
  });

  it("says when the account reaches no repo or only repos on another host", async () => {
    const other = "aws-us-east-1.entire.io";
    vi.mocked(testEntireConnection)
      .mockResolvedValueOnce(tested({ repos: [] }))
      .mockResolvedValueOnce(
        tested({ repos: [{ slug: "et/acme/web", host: other, permission: "write" }] }),
      );
    await openWith(status());
    await fillIn();
    await userEvent.click(button(m.settings_entire_test()));
    await expect.element(text(m.settings_entire_repos_none())).toBeVisible();
    await userEvent.click(button(m.settings_entire_test()));
    await userEvent.click(button(m.settings_entire_use_host({ host: other })));
    await expect.element(field(m.settings_entire_host_label())).toHaveValue(other);
  });

  it("opens itself for an expiring secret and replaces it with the host fixed", async () => {
    vi.mocked(getEntireStatus).mockResolvedValue(
      status({ hosts: [connected({ expiry: "soon", daysLeft: 9 })] }),
    );
    render(Block, {});
    await expect.element(group()).toHaveAttribute("aria-expanded", "true");
    await userEvent.click(button(m.settings_entire_replace()));
    await expect.element(field(m.settings_entire_host_label())).toBeDisabled();
    await expect.element(field(m.settings_entire_host_label())).toHaveValue(HOST);
  });

  it("disconnects only after a confirmation and names what is left behind", async () => {
    vi.mocked(deleteEntireConnection).mockResolvedValue({
      ...status(),
      cleanup: { token: "done", gitInclude: "failed" },
    });
    await openWith(status({ hosts: [connected()] }));
    await userEvent.click(button(m.settings_entire_disconnect()));
    expect(deleteEntireConnection).not.toHaveBeenCalled();
    await userEvent.click(button(m.settings_entire_disconnect_yes()));
    expect(deleteEntireConnection).toHaveBeenCalledWith(HOST);
    await expect.element(text(m.settings_entire_left_include())).toBeVisible();
  });

  it("changes the global git config only after a confirmation", async () => {
    const missing = { path: "/s/entire-git/gitconfig", present: false };
    vi.mocked(addEntireGitInclude).mockResolvedValue(status({ hosts: [connected()] }));
    await openWith(status({ hosts: [connected()], gitInclude: missing }));
    await userEvent.click(button(m.settings_entire_git_add()));
    expect(addEntireGitInclude).not.toHaveBeenCalled();
    await userEvent.click(button(m.settings_entire_git_add_yes()));
    await expect.element(text(m.settings_entire_git_present())).toBeVisible();
  });

  it("keeps an open form and its secret when the git line is added", async () => {
    const missing = { path: "/s/entire-git/gitconfig", present: false };
    vi.mocked(addEntireGitInclude).mockResolvedValue(status({ hosts: [connected()] }));
    await openWith(status({ hosts: [connected()], gitInclude: missing }));
    await userEvent.click(button(m.settings_entire_replace()));
    await userEvent.fill(field(m.settings_entire_secret_label()), SECRET);
    await userEvent.click(button(m.settings_entire_git_add()));
    await userEvent.click(button(m.settings_entire_git_add_yes()));
    await expect.element(text(m.settings_entire_git_present())).toBeVisible();
    await expect.element(field(m.settings_entire_secret_label())).toHaveValue(SECRET);
  });

  it("drops a typed secret when the section is left", async () => {
    const view = await openWith(status());
    await fillIn();
    await view.rerender({ active: false });
    await view.rerender({ active: true });
    await expect.element(field(m.settings_entire_secret_label())).toHaveValue("");
  });

  it("shows a failed load as a failure, not as nothing connected", async () => {
    vi.mocked(getEntireStatus).mockResolvedValue({ error: "forges_unreadable" });
    render(Block, {});
    await userEvent.click(group());
    await expect.element(page.getByRole("alert")).toHaveTextContent(m.settings_entire_err_forges());
    expect(field(m.settings_entire_secret_label()).query()).toBeNull();
  });
});
