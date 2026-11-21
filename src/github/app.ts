import { createPrivateKey, createSign } from "node:crypto";

export type GitHubApp = {
  readonly id: number;
  readonly slug: string;
  readonly pem: string;
  readonly webhookSecret: string;
  readonly clientId: string;
  readonly clientSecret: string;
};

export type InstalledRepository = {
  readonly id: number;
  readonly name: string;
  readonly branch: string;
};

export type GitHubConnection = {
  readonly app: GitHubApp;
  readonly installation: number;
  readonly repository: InstalledRepository;
  readonly login: string;
};

export class GitHubSetupError extends Error {
  readonly status: number;

  constructor(status: number, message: string, options?: ErrorOptions) {
    super(message, options);
    this.status = status;
  }
}

const obj = (value: unknown): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new GitHubSetupError(502, "GitHub returned an unexpected response");
  return Object.fromEntries(Object.entries(value));
};

const field = (value: unknown): string => {
  if (typeof value !== "string" || value === "")
    throw new GitHubSetupError(502, "GitHub returned an incomplete response");
  return value;
};

export function githubId(value: unknown): number {
  const n = typeof value === "string" && /^\d+$/u.test(value) ? Number(value) : value;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1)
    throw new GitHubSetupError(400, "GitHub ID is missing or invalid");
  return n;
}

function githubLogin(value: unknown): string {
  if (typeof value !== "string" || !/^[a-z0-9][a-z0-9-]{0,99}$/iu.test(value))
    throw new GitHubSetupError(400, "Enter a valid GitHub account name");
  return value;
}

const api = async (
  path: string,
  input: {
    readonly token?: string;
    readonly method?: string;
    readonly body?: object;
    readonly allowed?: readonly number[];
  } = {},
) => {
  const response = await fetch(`https://api.github.com${path}`, {
    method: input.method ?? "GET",
    redirect: "manual",
    headers: {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "pi-superagent",
      ...(input.token === undefined ? {} : { Authorization: `Bearer ${input.token}` }),
      ...(input.body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
  });
  if (!response.ok && !input.allowed?.includes(response.status)) {
    await response.body?.cancel();
    throw new GitHubSetupError(
      response.status,
      `GitHub returned HTTP ${response.status}. Check your App permissions and try again.`,
    );
  }
  return response;
};

export function appManifest({
  origin,
  apiPath,
  id,
  state,
  organization,
}: {
  origin: string;
  apiPath: string;
  id: string;
  state: string;
  organization: string;
}) {
  const app = organization === "" ? "" : `/organizations/${githubLogin(organization)}`;
  const target = new URL(`https://github.com${app}/settings/apps/new`);
  target.searchParams.set("state", state);
  return {
    action: target.href,
    manifest: JSON.stringify({
      name: `pi-superagent-${id.slice(0, 8)}`,
      url: origin,
      // No webhook: the App's events started work items, which left the core with the coding agent (ADR 0001).
      hook_attributes: { url: origin, active: false },
      redirect_url: `${origin}${apiPath}/github/registered`,
      setup_url: `${origin}${apiPath}/github/installed`,
      callback_urls: [`${origin}${apiPath}/github/authorized`],
      public: false,
      default_permissions: {
        contents: "write",
        issues: "write",
        pull_requests: "write",
        checks: "read",
        statuses: "read",
        actions: "read",
        workflows: "write",
      },
    }),
  };
}

export async function registerApp(code: string): Promise<GitHubApp> {
  let response: Response;
  try {
    response = await api(`/app-manifests/${encodeURIComponent(code)}/conversions`, {
      method: "POST",
    });
  } catch (error) {
    if (error instanceof GitHubSetupError) throw error;
    throw new GitHubSetupError(502, "Could not exchange the registration code with GitHub.", {
      cause: error,
    });
  }
  const result = obj(
    await response.json().catch((error: unknown) => {
      throw new GitHubSetupError(502, "GitHub did not return readable App credentials.", {
        cause: error,
      });
    }),
  );
  const app = {
    id: githubId(result.id),
    slug: githubLogin(result.slug),
    pem: field(result.pem),
    webhookSecret: field(result.webhook_secret),
    clientId: field(result.client_id),
    clientSecret: field(result.client_secret),
  };
  try {
    createPrivateKey(app.pem);
  } catch (error) {
    throw new GitHubSetupError(
      502,
      "The GitHub App returned a private key the Worker could not read.",
      { cause: error },
    );
  }
  return app;
}

function appJwt(app: GitHubApp): string {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const claims = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iss: app.clientId, iat: now - 60, exp: now + 480 })}`;
  const signature = createSign("RSA-SHA256").update(claims).sign(app.pem, "base64url");
  return `${claims}.${signature}`;
}

export async function installationToken(
  app: GitHubApp,
  installation: number,
  repo?: InstalledRepository,
): Promise<{ token: string; expiresAt: number }> {
  const body = obj(
    await (
      await api(`/app/installations/${installation}/access_tokens`, {
        token: appJwt(app),
        method: "POST",
        ...(repo === undefined ? {} : { body: { repository_ids: [repo.id] } }),
      })
    ).json(),
  );
  const expiresAt = Date.parse(field(body.expires_at));
  if (!Number.isFinite(expiresAt))
    throw new GitHubSetupError(502, "GitHub returned an invalid token expiry");
  return { token: field(body.token), expiresAt };
}

export async function githubRepos(
  app: GitHubApp,
  installation: number,
): Promise<InstalledRepository[]> {
  const { token } = await installationToken(app, installation);
  const repositories: InstalledRepository[] = [];
  for (let page = 1; ; page++) {
    const result = obj(
      await (await api(`/installation/repositories?per_page=100&page=${page}`, { token })).json(),
    );
    if (!Array.isArray(result.repositories))
      throw new GitHubSetupError(502, "GitHub returned an unexpected repository list");
    for (const value of result.repositories) {
      const repo = obj(value);
      const name = field(repo.full_name);
      if (!repo.archived && !repo.disabled && /^[\w.-]+\/[\w.-]+$/u.test(name))
        repositories.push({ id: githubId(repo.id), name, branch: field(repo.default_branch) });
    }
    if (result.repositories.length < 100) return repositories;
  }
}

export function githubAuthorization(
  app: GitHubApp,
  callback: string,
  state: string,
  challenge: string,
): string {
  const url = new URL("https://github.com/login/oauth/authorize");
  url.search = new URLSearchParams({
    client_id: app.clientId,
    redirect_uri: callback,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  }).toString();
  return url.href;
}

export async function githubUser(
  app: GitHubApp,
  callback: string,
  code: string,
  verifier: string,
): Promise<{
  login: string;
  canAdminister: (repository: InstalledRepository) => Promise<boolean>;
}> {
  const response = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    redirect: "manual",
    headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: app.clientId,
      client_secret: app.clientSecret,
      code,
      redirect_uri: callback,
      code_verifier: verifier,
    }),
  });
  if (!response.ok)
    throw new GitHubSetupError(response.status, "GitHub sign-in failed. Try connecting again.");
  const token = field(obj(await response.json()).access_token);
  const login = githubLogin(obj(await (await api("/user", { token })).json()).login);
  return {
    login,
    canAdminister: async (repository) => {
      const response = await api(`/repos/${repository.name}`, { token, allowed: [403, 404] });
      if (!response.ok) {
        await response.body?.cancel();
        return false;
      }
      const repo = obj(await response.json());
      return (
        repo.id === repository.id &&
        repo.permissions !== undefined &&
        obj(repo.permissions).admin === true
      );
    },
  };
}
