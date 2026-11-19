import {
  appManifest,
  githubAuthorization,
  githubId,
  githubRepos,
  githubUser,
  GitHubSetupError,
  previewPolicy,
  registerApp,
  type GitHubApp,
  type GitHubConnection,
  type RepositoryPolicy,
} from "./github/app.ts";
import { sameSecret } from "./signatures.ts";
import type { SessionIndex } from "./session-index.ts";

type GitHubStage =
  | { readonly kind: "registering"; readonly organization: string }
  | { readonly kind: "registered"; readonly app: GitHubApp }
  | { readonly kind: "installed"; readonly app: GitHubApp; readonly installation: number }
  | {
      readonly kind: "authorizing";
      readonly app: GitHubApp;
      readonly installation: number;
      readonly repository: number;
      readonly verifier: string;
    }
  | {
      readonly kind: "connected";
      readonly connection: GitHubConnection;
      readonly policy: RepositoryPolicy;
    };

export type GitHubSetup = GitHubStage & { readonly revision: string };
type InstanceStore = DurableObjectStub<SessionIndex>;

export function githubStatus(setup: GitHubSetup | undefined) {
  switch (setup?.kind) {
    case "registered":
      return {
        kind: setup.kind,
        installUrl: `https://github.com/apps/${setup.app.slug}/installations/new`,
      };
    case "installed":
    case "authorizing":
      return { kind: "installed" };
    case "connected":
      return {
        kind: setup.kind,
        repository: setup.connection.repository.name,
        policy: setup.policy,
      };
    default:
      return { kind: "unconnected" };
  }
}

const noStore = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: noStore });

function redirect(location: string): Response {
  return new Response(null, { status: 303, headers: { ...noStore, Location: location } });
}

function member(input: unknown, name: string): unknown {
  return typeof input === "object" && input !== null
    ? Object.entries(input).find(([key]) => key === name)?.[1]
    : undefined;
}

const opaque = (): string =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");

async function replace(
  store: InstanceStore,
  current: GitHubSetup | undefined,
  stage: GitHubStage,
  revision = opaque(),
) {
  const result = { ...stage, revision };
  if (!(await store.updateGitHubSetup(current?.revision, result)))
    throw new GitHubSetupError(409, "Setup changed in another tab. Reload to continue.");
  return result;
}

async function verifyCallback(url: URL, setup: GitHubSetup): Promise<string> {
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  if (
    state === null ||
    code === null ||
    code.length > 512 ||
    !(await sameSecret(state, setup.revision))
  )
    throw new GitHubSetupError(400, "This GitHub sign-in has expired. Start the connection again.");
  return code;
}

export async function configureGitHub(
  request: Request,
  store: InstanceStore,
  id: string,
  operation: string,
  existingRepository: string,
): Promise<Response> {
  const setup = await store.githubSetup();
  const url = new URL(request.url);
  const apiPath = `/api/instances/${id}`;
  const page = `/setup/${id}`;
  const callback = `${url.origin}${apiPath}/github/authorized`;
  let phase = operation;
  const availableRepositories = async (app: GitHubApp, installation: number) =>
    (await githubRepos(app, installation)).filter(
      ({ name }) => name.toLowerCase() !== existingRepository.toLowerCase(),
    );
  try {
    if (operation === "start" && request.method === "POST") {
      if (setup !== undefined && setup.kind !== "registering")
        throw new GitHubSetupError(409, "This instance already has a GitHub App");
      const organization = member(await request.json().catch(() => null), "organization");
      if (typeof organization !== "string")
        throw new GitHubSetupError(400, "Choose personal or organization setup");
      const state = opaque();
      const form = appManifest({ origin: url.origin, apiPath, id, state, organization });
      await replace(store, setup, { kind: "registering", organization }, state);
      return json(form);
    }
    if (operation === "registered" && request.method === "GET") {
      if (setup?.kind !== "registering") return redirect(page);
      phase = "validate registration callback";
      const code = await verifyCallback(url, setup);
      phase = "exchange manifest code";
      const app = await registerApp(code);
      phase = "save registered app";
      await replace(store, setup, { kind: "registered", app });
      return redirect(page);
    }
    if (operation === "installed" && request.method === "GET") {
      // The install callback can only propose an ID. The App checks the installation and the owner
      // later proves GitHub admin access before the repository is bound to the instance.
      if (setup?.kind !== "registered") return redirect(page);
      if (!url.searchParams.has("installation_id")) return redirect(page);
      const installation = githubId(url.searchParams.get("installation_id"));
      await githubRepos(setup.app, installation);
      await replace(store, setup, { kind: "installed", app: setup.app, installation });
      return redirect(page);
    }
    if (operation === "repositories" && request.method === "GET") {
      if (setup?.kind !== "installed" && setup?.kind !== "authorizing")
        throw new GitHubSetupError(409, "Install the GitHub App to list repositories");
      return json({ repositories: await availableRepositories(setup.app, setup.installation) });
    }
    if (operation === "authorize" && request.method === "POST") {
      if (setup?.kind !== "installed" && setup?.kind !== "authorizing")
        throw new GitHubSetupError(409, "Install the GitHub App before choosing a repository");
      const repository = githubId(member(await request.json().catch(() => null), "repository"));
      if (
        !(await availableRepositories(setup.app, setup.installation)).some(
          (repo) => repo.id === repository,
        )
      )
        throw new GitHubSetupError(404, "This repository is not available to your GitHub App");
      const verifier = opaque();
      const challenge = Buffer.from(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
      ).toString("base64url");
      const state = opaque();
      await replace(
        store,
        setup,
        {
          kind: "authorizing",
          app: setup.app,
          installation: setup.installation,
          repository,
          verifier,
        },
        state,
      );
      return json({ url: githubAuthorization(setup.app, callback, state, challenge) });
    }
    if (operation === "authorized" && request.method === "GET") {
      if (setup?.kind !== "authorizing") return redirect(page);
      const code = await verifyCallback(url, setup);
      const user = await githubUser(setup.app, callback, code, setup.verifier);
      const repo = (await availableRepositories(setup.app, setup.installation)).find(
        (repo) => repo.id === setup.repository,
      );
      if (repo === undefined || !(await user.canAdminister(repo)))
        throw new GitHubSetupError(
          403,
          "Sign in to GitHub with an account that can administer this repository",
        );
      const connection = {
        app: setup.app,
        installation: setup.installation,
        repository: repo,
        login: user.login,
      };
      const policy = await previewPolicy(connection);
      await replace(store, setup, { kind: "connected", connection, policy });
      return redirect(page);
    }
    return json({ error: "Not found" }, 404);
  } catch (error) {
    const cause = error instanceof Error ? error.cause : undefined;
    console.error(
      JSON.stringify({
        message: "GitHub setup request failed",
        operation,
        phase,
        instance: id,
        errorType: error instanceof Error ? error.name : "unknown",
        ...(error instanceof GitHubSetupError
          ? { status: error.status, reason: error.message }
          : {}),
        ...(cause instanceof Error ? { causeType: cause.name } : {}),
      }),
    );
    if (request.method === "GET" && ["registered", "installed", "authorized"].includes(operation)) {
      const message =
        error instanceof GitHubSetupError
          ? error.message
          : "GitHub connection didn’t complete. Try again.";
      return redirect(`${page}?githubError=${encodeURIComponent(message)}`);
    }
    if (!(error instanceof GitHubSetupError)) {
      return json({ error: "Couldn't connect to GitHub. Try again." }, 502);
    }
    return json(
      { error: error.message },
      error.status >= 400 && error.status <= 599 ? error.status : 502,
    );
  }
}
