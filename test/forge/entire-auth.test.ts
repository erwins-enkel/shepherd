import { expect, test } from "bun:test";
import {
  EntireLoginError,
  EntireTokenSource,
  entireSecretChecksum,
  parseEntireSecret,
} from "../../src/forge/entire-auth";
import {
  FAKE_ACCOUNT,
  FAKE_SECRET,
  FAKE_SECRET_CREATED_AT,
  FakeEntire,
  LOGIN,
  REGION,
  REPO_ID,
} from "./fake-entire";

test("a secret names its login host and account; a damaged one is refused", () => {
  expect(parseEntireSecret(FAKE_SECRET)).toEqual({
    loginUrl: LOGIN,
    accountId: FAKE_ACCOUNT,
    secretCreatedAt: FAKE_SECRET_CREATED_AT,
  });
  const flipped = FAKE_SECRET.replace("_us_", "_eu_");
  for (const bad of [undefined, "", "ghp_x", FAKE_SECRET.slice(0, -1), flipped, `${FAKE_SECRET}\n`])
    expect(parseEntireSecret(bad)).toBeNull();
});

test("a secret tells when it was created", () => {
  // Entire listed `sas_01MB46TW411H7SGD9RQN81PPRW` with created_at 2026-12-30T19:29:05Z.
  const body = `ent_svc_eu_${FAKE_ACCOUNT}_01MB46TW411H7SGD9RQN81PPRW_${"a".repeat(52)}`;
  const at = parseEntireSecret(body + entireSecretChecksum(body))!.secretCreatedAt;
  expect(new Date(at).toISOString()).toStartWith("2026-12-30T19:29:05");
});

test("an invalid secret is never sent, and never echoed", async () => {
  const fake = new FakeEntire();
  const source = new EntireTokenSource("ent_svc_us_oops", fake.fetch);
  const err = await source.token().catch((e: Error) => e);
  expect(String(err)).toContain("no valid service account secret");
  expect(String(err)).not.toContain("oops");
  expect(fake.calls).toEqual([]);
});

test("the secret goes only into the exchange form; everything else carries the token", async () => {
  const fake = new FakeEntire();
  await fake.forge().listBacklogCounts();
  const [exchange, ...rest] = fake.calls;
  expect(exchange!.url.href).toBe(`${LOGIN}/oauth/token`);
  expect(exchange!.body).toMatchObject({
    subject_token: FAKE_SECRET,
    audience: LOGIN,
    resource: `svc_${FAKE_ACCOUNT}`,
  });
  expect(rest.length).toBeGreaterThan(0);
  for (const c of rest) {
    expect(c.headers.get("authorization")).toBe("Bearer token-1");
    expect(c.url.href + JSON.stringify(c.body)).not.toContain(FAKE_SECRET);
  }
});

test("a token is reused, shared between concurrent callers, and renewed before it expires", async () => {
  const fake = new FakeEntire();
  const source = fake.tokens();
  await Promise.all([source.token(), source.token()]);
  expect(fake.exchanges).toBe(1);
  fake.now += 7 * 60_000;
  expect((await source.token()).token).toBe("token-1");
  fake.now += 90_000; // 1:30 left, inside the margin
  expect((await source.token()).token).toBe("token-2");
});

test("a 401 renews the token once; a second 401 is reported", async () => {
  const fake = new FakeEntire();
  const forge = fake.forge();
  fake.override("GET", `/repos/${REPO_ID}`, { status: 401 });
  expect((await forge.listBacklogCounts()).openPRs).toBe(3);
  expect(fake.exchanges).toBe(2);
  fake.override("GET", `/repos/${REPO_ID}`, { status: 401 }, true);
  await expect(forge.listBacklogCounts()).rejects.toThrow("401");
  expect(fake.exchanges).toBe(3);
});

test("a refused secret backs off; a server error is retried at once", async () => {
  const fake = new FakeEntire();
  const source = fake.tokens();
  fake.override("POST", "/oauth/token", { status: 503 });
  await expect(source.token()).rejects.toThrow("HTTP 503");
  fake.override("POST", "/oauth/token", { status: 400 });
  await expect(source.token()).rejects.toThrow("HTTP 400");
  const sent = fake.calls.length;
  await expect(source.token()).rejects.toThrow("HTTP 400");
  expect(fake.calls.length).toBe(sent);
  fake.now += 61_000;
  expect((await source.token()).token).toBe("token-1");
});

test("a redirect is an error, never followed with the credential", async () => {
  const fake = new FakeEntire();
  fake.override("POST", "/oauth/token", {
    status: 307,
    headers: { location: "https://evil.test" },
  });
  await expect(fake.tokens().token()).rejects.toThrow("HTTP 307");
});

test("the region comes from the processing primary, on Entire's API domain only", async () => {
  const fake = new FakeEntire();
  const source = fake.tokens();
  const good = { id: REPO_ID, apiBaseUrl: `${REGION}/api/v1` };
  expect(await source.placement("et/acme/web")).toEqual(good);
  await source.placement("et/ACME/web");
  expect(fake.calls.filter((c) => c.url.pathname === "/api/v1/repos")).toHaveLength(1);

  for (const apiBaseUrl of [
    undefined,
    "http://x.api.entire.io",
    "https://api.entire.io.evil.test",
    "https://x.api.entire.io:8443",
  ]) {
    source.dropPlacement("et/acme/web");
    fake.override("GET", "/api/v1/repos", {
      body: {
        repos: [
          {
            full_name: "acme/web",
            placements: [{ id: REPO_ID, apiBaseUrl }],
            primaries: { processing: REPO_ID },
          },
        ],
      },
    });
    await expect(source.placement("et/acme/web")).rejects.toThrow("no usable primary region");
  }
});

test("a mirror or another repo in the lookup never stands in for the native one", async () => {
  const fake = new FakeEntire();
  for (const full_name of ["gh/acme/web", "acme/website"]) {
    fake.override("GET", "/api/v1/repos", { body: { repos: [{ full_name }] } });
    await expect(fake.tokens().placement("et/acme/web")).rejects.toThrow("not found");
  }
});

test("a refused login carries Entire's reason, with any secret in it blanked", async () => {
  const fake = new FakeEntire();
  const refuse = async (body: unknown) => {
    fake.override("POST", "/oauth/token", { status: 400, body });
    return fake
      .tokens()
      .token()
      .then(() => null)
      .catch((e: unknown) => e as EntireLoginError);
  };
  const told = await refuse({ error_description: `the secret ${FAKE_SECRET} is about to expire` });
  expect(told).toBeInstanceOf(EntireLoginError);
  expect(told!.reason).toBe("the secret ent_svc_… is about to expire");
  expect(told!.message).toBe("entire: service account login failed with HTTP 400");
  expect((await refuse(undefined))!.reason).toBeNull();
  expect((await refuse({ error_description: 7 }))!.reason).toBeNull();
});

test("the repo list names each native repo's host and access, and leaves mirrors out", async () => {
  const fake = new FakeEntire();
  expect(await fake.tokens().repos()).toEqual({
    repos: [{ slug: "et/acme/web", host: "test-region.entire.io", permission: "write" }],
    truncated: false,
  });
  fake.override("GET", "/api/v1/repos", {
    body: {
      repos: [
        { full_name: "acme/mirror", provider: "github", permission: "admin" },
        { full_name: "acme/new", provider: "entire", permission: "owner" },
      ],
      nextPageToken: "more",
    },
  });
  expect(await fake.tokens().repos()).toEqual({
    repos: [{ slug: "et/acme/new", host: null, permission: null }],
    truncated: true,
  });
});

test("an unexpected repo list is an error, never an empty list", async () => {
  const fake = new FakeEntire();
  fake.override("GET", "/api/v1/repos", { status: 503 });
  await expect(fake.tokens().repos()).rejects.toThrow("HTTP 503");
  fake.override("GET", "/api/v1/repos", { body: {} });
  await expect(fake.tokens().repos()).rejects.toThrow("without repos");
});
