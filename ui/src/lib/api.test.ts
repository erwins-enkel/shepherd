import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createSession,
  answerPlanQuestions,
  ApiError,
  resumeSession,
  resumeFailureMessage,
  fetchCodexReleaseNotes,
  getBuildQueues,
  getCommands,
  getSessionPlan,
  releasePlanGate,
  resolvePlanDelivery,
  approveBuildQueue,
  replySession,
  getUpNext,
} from "./api";

vi.mock("#lib/auth.svelte.js", () => ({
  auth: { unauthenticated: false, checked: false },
}));

describe("answerPlanQuestions", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    [{ delivered: false }, false],
    [{ delivered: false, deliveryPending: true }, true],
  ] as const)("reads pending delivery from the server response %j", async (body, pending) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(body)),
    );
    const result = await answerPlanQuestions("s1", [
      { blockId: "pq1-" + "a".repeat(60), questionId: "q", text: "answer" },
    ]);
    expect(result).toEqual({ delivered: false, deliveryPending: pending });
  });

  it.each(["legacy", "pq1-short", "pq1-" + "A".repeat(60), "pq1-" + "a".repeat(60) + "\n"])(
    "does not send an unversioned plan form (%s)",
    async (blockId) => {
      const fetchMock = vi.fn(async () => Response.json({ delivered: true }));
      vi.stubGlobal("fetch", fetchMock);
      await expect(
        answerPlanQuestions("s1", [{ blockId, questionId: "q", text: "answer" }]),
      ).rejects.toThrow();
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );
});

describe("getSessionPlan", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reads the session's live plan with its hash", async () => {
    const plan = { plan: "# Plan\n\nSteps", planHash: "h", revision: null };
    const fetchMock = vi.fn(async () => Response.json(plan));
    vi.stubGlobal("fetch", fetchMock);
    await expect(getSessionPlan("s1")).resolves.toEqual(plan);
    expect(fetchMock).toHaveBeenCalledWith("/api/sessions/s1/plan");
  });

  it("returns null only when no plan is written", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(Response.json({ code: "no_plan" }, { status: 404 }))
        .mockResolvedValueOnce(Response.json({ error: "not found" }, { status: 404 })),
    );
    await expect(getSessionPlan("s1")).resolves.toBeNull();
    await expect(getSessionPlan("s1")).rejects.toThrow("not found");
  });

  it("preserves HTTP errors and network failures", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ error: "denied" }, { status: 403 })),
    );
    await expect(getSessionPlan("s1")).rejects.toThrow("denied");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    await expect(getSessionPlan("s1")).rejects.toThrow("offline");
  });
});

describe("releasePlanGate", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sends the hash of the shown plan and names the refusal", async () => {
    const fetchMock = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(Response.json({ code: "plan_changed" }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ code: "busy" }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ error: "not approved" }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const go = (skipEffortSwitch?: boolean) =>
      releasePlanGate("s1", { planHash: "h", skipEffortSwitch });
    expect(await go()).toEqual({ ok: false, code: "plan_changed" });
    expect(await go()).toEqual({ ok: false, code: "busy" });
    expect(await go()).toEqual({ ok: false, code: null });
    expect(await go(true)).toEqual({ ok: true });
    const bodies = fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body as string));
    expect(bodies[0]).toEqual({ planHash: "h" });
    expect(bodies[3]).toEqual({ planHash: "h", skipEffortSwitch: true });
  });
});

it("preserves the herdr recovery code from a failed task creation", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = vi.fn(async () =>
    Response.json(
      { error: "herdr_restart_required", code: "herdr_restart_required" },
      { status: 409 },
    ),
  );
  try {
    await expect(
      createSession({
        repoPath: "/repo",
        baseBranch: "main",
        model: null,
        prompt: "keep my draft",
      }),
    ).rejects.toMatchObject({ code: "herdr_restart_required", status: 409 });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

it("names a send to another machine with its Idempotency-Key and sends no spawn id (#2763)", async () => {
  const originalFetch = globalThis.fetch;
  const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () =>
    Response.json({ id: "s1" }, { status: 201 }),
  );
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  try {
    await createSession(
      {
        repoPath: "/repo",
        baseBranch: "main",
        model: null,
        prompt: "p",
        target: { instanceId: "m1" },
      },
      undefined,
      "key-1",
    );
    const init = fetchMock.mock.calls[0]![1];
    expect(init.headers).toEqual({
      "content-type": "application/json",
      "Idempotency-Key": "key-1",
    });
    expect(JSON.parse(init.body as string).target).toEqual({ instanceId: "m1" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

describe("getBuildQueues", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("requests the bulk queue snapshot", async () => {
    const queues = { s1: { sessionId: "s1", approved: true, steps: [] } };
    const fetchMock = vi.fn(async () => Response.json(queues));
    globalThis.fetch = fetchMock as typeof fetch;

    await expect(getBuildQueues()).resolves.toEqual(queues);
    expect(fetchMock).toHaveBeenCalledWith("/api/queues");
  });
});

describe("getCommands", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("serializes repo and optional provider", async () => {
    const fetchMock = vi.fn(async () => Response.json({ commands: [] }));
    globalThis.fetch = fetchMock as typeof fetch;

    await getCommands("/repo path", { provider: "codex" });

    expect(fetchMock).toHaveBeenCalledWith("/api/commands?repo=%2Frepo+path&provider=codex");
  });

  it("adds the machine to read a mirrored session's commands from", async () => {
    const fetchMock = vi.fn(async () => Response.json({ commands: [] }));
    globalThis.fetch = fetchMock as typeof fetch;

    await getCommands("/repo", { host: "m 1" });

    expect(fetchMock).toHaveBeenCalledWith("/api/commands?repo=%2Frepo&host=m+1");
  });

  it("preserves the legacy no-provider command URL", async () => {
    const fetchMock = vi.fn(async () => Response.json({ commands: [] }));
    globalThis.fetch = fetchMock as typeof fetch;

    await getCommands("/repo path");

    expect(fetchMock).toHaveBeenCalledWith("/api/commands?repo=%2Frepo+path");
  });
});

describe("fetchCodexReleaseNotes", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("uses the notes endpoint and forwards the exact AbortSignal", async () => {
    const result = {
      current: "0.144.0",
      latest: "0.145.0",
      notes: [{ version: "0.145.0", body: "notes" }],
      complete: true,
    };
    const fetchMock = vi.fn(async () => Response.json(result));
    globalThis.fetch = fetchMock as typeof fetch;
    const controller = new AbortController();

    await expect(fetchCodexReleaseNotes(controller.signal)).resolves.toEqual(result);
    expect(fetchMock).toHaveBeenCalledWith("/api/codex-update/notes", {
      signal: controller.signal,
    });
  });

  it("rejects non-OK responses", async () => {
    globalThis.fetch = vi.fn(async () => Response.json({ error: "nope" }, { status: 503 }));

    await expect(fetchCodexReleaseNotes(new AbortController().signal)).rejects.toThrow();
  });
});

describe("resume transcript refusal", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("preserves the typed server code and maps it to localized copy", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              error: "transcript-missing",
              code: "transcript-missing",
            }),
            { status: 409 },
          ),
      ),
    );
    let error: unknown;
    try {
      await resumeSession("s1", true);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe("transcript-missing");
    const copy = resumeFailureMessage(error, "fallback");
    expect(copy).not.toBe("fallback");
    expect(copy).not.toContain("transcript-missing");
    expect(copy).toContain("Continue with");
  });

  it("keeps each caller's fallback for other failures", () => {
    expect(resumeFailureMessage(new ApiError(409, "cannot resume"), "fallback")).toBe("fallback");
  });
});

describe("getUpNext conditional read", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("sends the validator and handles bodyless 304 before JSON parsing", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 304 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(getUpNext({ peek: true, etag: '"cached"' })).resolves.toEqual({ modified: false });
    expect(fetchMock).toHaveBeenCalledWith("/api/up-next?peek=1", {
      headers: { "If-None-Match": '"cached"' },
      cache: "no-cache",
    });
  });
  it("retains a null representation and an ETag, and accepts an older server without ETag", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { headers: { etag: '"null"' } })),
    );
    await expect(getUpNext()).resolves.toEqual({ modified: true, snapshot: null, etag: '"null"' });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null")),
    );
    await expect(getUpNext()).resolves.toEqual({ modified: true, snapshot: null, etag: null });
  });
  it("preserves HTTP failure handling", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 401 })),
    );
    await expect(getUpNext()).rejects.toThrow("401");
  });
});

describe("mirrored plan requests", () => {
  afterEach(() => vi.unstubAllGlobals());
  const owner = { host: "mac", invalidate: vi.fn() };
  it("binds Go, approval and the phase-specific steer to the original owner", async () => {
    const calls = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () =>
      Response.json({ ok: true }),
    );
    vi.stubGlobal("fetch", calls);
    await releasePlanGate("id", { planHash: "h", owner });
    await approveBuildQueue("id", owner);
    await replySession("id", "plan only", { owner });
    await answerPlanQuestions(
      "id",
      [{ blockId: "pq1-" + "a".repeat(60), questionId: "q", text: "yes" }],
      owner,
    );
    await resolvePlanDelivery("id", "delivery", "confirm", owner);
    for (const [, init] of calls.mock.calls) {
      expect(new Headers(init.headers).get("x-shepherd-expected-host")).toBe("mac");
      expect(new Headers(init.headers).get("content-type")).toContain("application/json");
    }
  });
  it("only treats no_plan as absent and invalidates on an owner conflict", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(Response.json({ code: "no_plan" }, { status: 404 }))
        .mockResolvedValueOnce(Response.json({ error: "unknown" }, { status: 404 }))
        .mockResolvedValueOnce(Response.json({ code: "remote_owner_changed" }, { status: 409 })),
    );
    expect(await getSessionPlan("id", owner)).toBeNull();
    await expect(getSessionPlan("id", owner)).rejects.toThrow();
    expect((await releasePlanGate("id", { planHash: "h", owner })).ok).toBe(false);
    expect(owner.invalidate).toHaveBeenCalledOnce();
    expect(owner.invalidate).toHaveBeenCalledWith("owner");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({}, { status: 502 })));
    expect((await releasePlanGate("id", { planHash: "h", owner })).ok).toBe(false);
    expect(owner.invalidate).toHaveBeenLastCalledWith("unavailable");
  });
});
