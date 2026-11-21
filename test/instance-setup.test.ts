import { env } from "cloudflare:test";
import { generateKeyPairSync } from "node:crypto";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { appManifest, githubUser, previewPolicy, registerApp } from "../src/github/app.ts";
import { configureGitHub } from "../src/instance-github.ts";
import { parseConfig } from "../src/github/config.ts";
import { instanceModels, ProviderSetup, providerChoices } from "../src/instance-inference.ts";

it("registers the private GitHub App under the repository owner with instance-specific endpoints", () => {
  const origin = "https://agent.example";
  const apiPath = "/api/instances/be444783-f552-428f-a88c-22775bb4bda1";
  const form = appManifest({
    origin,
    apiPath,
    id: "be444783-f552-428f-a88c-22775bb4bda1",
    state: "state-returned-by-github",
    organization: "ravn",
  });
  const action = new URL(form.action);
  expect(action.origin + action.pathname).toBe(
    "https://github.com/organizations/ravn/settings/apps/new",
  );
  expect(action.searchParams.get("state")).toBe("state-returned-by-github");
  expect(JSON.parse(form.manifest)).toMatchObject({
    public: false,
    // The App subscribes to no events: they started work items, which left the core with the coding agent.
    hook_attributes: { active: false },
    redirect_url: `${origin}${apiPath}/github/registered`,
    setup_url: `${origin}${apiPath}/github/installed`,
    callback_urls: [`${origin}${apiPath}/github/authorized`],
    default_permissions: { contents: "write", issues: "write", pull_requests: "write" },
  });
  expect(JSON.parse(form.manifest)).not.toHaveProperty("default_events");
});

it("lets the browser drive Pi's built-in key sign-in and never echoes the secret back", async () => {
  const credentials = new InMemoryCredentialStore();
  const models = instanceModels(credentials);
  const setup = new ProviderSetup(models);
  const choice = providerChoices(models);
  expect(choice.find(({ id }) => id === "opencode-go")?.methods.map(({ id }) => id)).toEqual([
    "api_key",
  ]);
  expect(
    choice.find(({ id }) => id === "github-copilot")?.methods.some(({ id }) => id === "oauth"),
  ).toBe(true);
  const response = setup.start("opencode-go", "api_key", "test-device");
  const reader = response.body?.getReader();
  if (reader === undefined) throw new Error("Expected an interactive response");
  const decoder = new TextDecoder();
  const first = await reader.read();
  const next = await reader.read();
  const ready: { flowId: string } = JSON.parse(decoder.decode(first.value));
  const prompt: { promptId: string; details: { type: string } } = JSON.parse(
    decoder.decode(next.value),
  );
  expect(prompt.details.type).toBe("secret");
  expect(setup.answer(ready.flowId, "stale-prompt", "wrong")).toBe(false);
  expect(setup.answer(ready.flowId, prompt.promptId, "test-key-secret")).toBe(true);
  expect(setup.answer(ready.flowId, prompt.promptId, "late")).toBe(false);
  let rest = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    rest += decoder.decode(value, { stream: true });
  }
  expect(rest).not.toContain("test-key-secret");
  expect(rest).toContain('"event":"complete"');
  expect(rest).toContain("deepseek-v4.1-flash");
  expect(await credentials.read("opencode-go")).toMatchObject({ type: "api_key" });
});

it("exposes Pi's browser authorization and manual return prompt under Workerd", async () => {
  const setup = new ProviderSetup(instanceModels(new InMemoryCredentialStore()));
  const reader = setup
    .start("openai", "oauth", "9b888b21-2374-4239-9039-84ac6ef3a336")
    .body?.getReader();
  if (reader === undefined) throw new Error("Expected an interactive response");
  const decoder = new TextDecoder();
  try {
    await reader.read();
    const notice: unknown = JSON.parse(decoder.decode((await reader.read()).value));
    expect(notice).toMatchObject({
      event: "notice",
      details: { type: "auth_url", url: expect.stringContaining("auth.openai.com") },
    });
    expect(JSON.parse(decoder.decode((await reader.read()).value))).toMatchObject({
      event: "prompt",
      details: { type: "manual_code" },
    });
  } finally {
    await reader.cancel();
  }
});

it("reports an unreadable GitHub registration response as a registration error", async () => {
  vi.stubGlobal("fetch", async () => new Response("", { status: 201 }));
  try {
    await expect(registerApp("example-registration-code")).rejects.toMatchObject({
      status: 502,
      message: "GitHub did not return readable App credentials.",
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

it("rejects redirects during both GitHub credential exchanges in Workerd", async () => {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    expect(request.redirect).toBe("manual");
    return new Response(null, {
      status: 307,
      headers: { Location: "https://example.invalid/unexpected-redirect" },
    });
  });
  try {
    await expect(registerApp("example-registration-code")).rejects.toMatchObject({ status: 307 });
    await expect(
      githubUser(
        {
          id: 1,
          slug: "app",
          pem: "fixture",
          webhookSecret: "fixture",
          clientId: "id",
          clientSecret: "secret",
        },
        "https://agent.example/callback",
        "example-sign-in-code",
        "example-verifier",
      ),
    ).rejects.toMatchObject({ status: 307 });
  } finally {
    vi.unstubAllGlobals();
  }
});

it("previews a starter repository policy accepted by the runtime", async () => {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
  });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.method === "POST")
      return Response.json(
        {
          token: "fixture-installation-token",
          expires_at: "2026-11-20T00:00:00Z",
        },
        { status: 201 },
      );
    return new Response(null, { status: 404 });
  });
  try {
    const preview = await previewPolicy({
      app: {
        id: 21,
        slug: "staging-app",
        pem: privateKey,
        webhookSecret: "test",
        clientId: "id",
        clientSecret: "secret",
      },
      installation: 19,
      repository: { id: 17, name: "ravn/demo", branch: "main" },
      login: "alice",
    });
    expect(preview.kind).toBe("create");
    if (preview.kind !== "create") throw new Error("Expected a policy draft");
    expect(parseConfig(preview.text)).toMatchObject({
      repo: "ravn/demo",
      mention: "@staging-app",
      allow: ["alice"],
      triage: "off",
      merge: "person",
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

it("keeps the existing repository out of personal instance selection", async () => {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
  });
  const id = "dedicated-repository-fixture";
  const store = env.SESSION_INDEX.getByName(id);
  await store.updateGitHubSetup(undefined, {
    kind: "installed",
    revision: "test-installed",
    installation: 5,
    app: {
      id: 1,
      slug: "app",
      pem: privateKey,
      webhookSecret: "test",
      clientId: "id",
      clientSecret: "secret",
    },
  });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const r = new Request(input, init);
    if (r.method === "POST")
      return Response.json(
        { token: "fixture", expires_at: "2026-11-20T00:00:00Z" },
        { status: 201 },
      );
    return Response.json({
      repositories: [
        { id: 3, full_name: "Ravn/Live", default_branch: "main" },
        { id: 4, full_name: "ravn/another", default_branch: "main" },
      ],
    });
  });
  try {
    const call = (op: string, init?: RequestInit) =>
      configureGitHub(
        new Request(`https://agent.example/github/${op}`, init),
        store,
        id,
        op,
        "ravn/live",
      );
    expect(await (await call("repositories")).json()).toEqual({
      repositories: [{ id: 4, name: "ravn/another", branch: "main" }],
    });
    expect(
      (await call("authorize", { method: "POST", body: JSON.stringify({ repository: 3 }) })).status,
    ).toBe(404);
    expect((await store.githubSetup())?.kind).toBe("installed");
  } finally {
    vi.unstubAllGlobals();
  }
});
