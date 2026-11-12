import { type SubmitEvent, useEffect, useState } from "react";
import { ChatSession } from "./ChatSession.tsx";
import { fetchIdentity, loadUsername, MAX_USERNAME_CHARACTERS, saveUsername } from "./identity.ts";

const sessionRoute = /^\/sessions\/([^/]+)\/?$/;

export function App() {
  const pathname = window.location.pathname;
  if (pathname === "/") return <LandingPage />;

  const match = sessionRoute.exec(pathname);
  if (match !== null && match[1].length > 0) {
    // Keep the session ID as the opaque encoded path segment PartySocket will reuse.
    return <ExistingSession sessionId={match[1]} />;
  }

  return (
    <main>
      <h1>Page not found</h1>
      <p>
        <a href="/">Return to the landing page</a>
      </p>
    </main>
  );
}

function LandingPage() {
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string>();
  const [username, setUsername] = useState(() => loadUsername() ?? "");
  const [repository, setRepository] = useState<{ readonly repo: string; readonly url: string }>();

  useEffect(() => {
    let disposed = false;
    const load = async (): Promise<void> => {
      const response = await fetch("/api/repository");
      if (!response.ok) return;
      const result = (await response.json()) as { readonly repo?: unknown; readonly url?: unknown };
      if (disposed || typeof result.repo !== "string" || typeof result.url !== "string") return;
      setRepository({ repo: result.repo, url: result.url });
    };
    // The link is an extra: the page works without it.
    load().catch(() => undefined);
    // Suggest the signed-in name; what the person typed meanwhile stays.
    void fetchIdentity().then((identity) => {
      if (!disposed && identity !== undefined) setUsername((current) => current || identity);
    });
    return () => {
      disposed = true;
    };
  }, []);

  const createSession = async (event: SubmitEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    setCreating(true);
    setError(undefined);
    try {
      saveUsername(username);
      const response = await fetch("/api/sessions", { method: "POST" });
      if (!response.ok) throw new Error(`Session creation failed (${response.status})`);
      const result = (await response.json()) as { readonly url?: unknown };
      if (typeof result.url !== "string")
        throw new Error("The server returned an invalid session URL");
      window.location.assign(result.url);
    } catch (error) {
      setCreating(false);
      setError(error instanceof Error ? error.message : "Session creation failed");
    }
  };

  return (
    <main>
      <header>
        <h1>pi-superagent</h1>
        <p>Chat with the agent, and watch the work it does on your repository.</p>
      </header>
      <section aria-labelledby="create-session-heading">
        <h2 id="create-session-heading">Start a session</h2>
        <p>Create an isolated durable session, send messages, and fork its transcript.</p>
        <form onSubmit={createSession}>
          <p>
            <label htmlFor="username">Display name</label>{" "}
            <input
              id="username"
              name="username"
              value={username}
              maxLength={MAX_USERNAME_CHARACTERS}
              autoComplete="nickname"
              required
              onChange={(event) => setUsername(event.currentTarget.value)}
            />
          </p>
          <button type="submit" disabled={creating}>
            {creating ? "Creating session…" : "Create session"}
          </button>
        </form>
        {error === undefined ? null : <p role="alert">{error}</p>}
      </section>
      {repository === undefined ? null : (
        <section aria-labelledby="repository-session-heading">
          <h2 id="repository-session-heading">Repository work</h2>
          <p>
            The session where the agent works on issues of <strong>{repository.repo}</strong>: one
            conversation per work item.
          </p>
          <p>
            <a href={repository.url}>Open the repository session</a>
          </p>
        </section>
      )}
    </main>
  );
}

function ExistingSession({ sessionId }: { readonly sessionId: string }) {
  const [username, setUsername] = useState(loadUsername);
  // A signed-in person joins under their own name; the form is for everyone else.
  const [identifying, setIdentifying] = useState(username === undefined);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (!identifying) return;
    let disposed = false;
    void fetchIdentity().then((identity) => {
      if (disposed) return;
      if (identity !== undefined) setUsername(saveUsername(identity));
      setIdentifying(false);
    });
    return () => {
      disposed = true;
    };
  }, [identifying]);

  if (username !== undefined) return <ChatSession sessionId={sessionId} username={username} />;
  if (identifying) {
    return (
      <main>
        <p role="status">Opening session…</p>
      </main>
    );
  }

  const join = (event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault();
    setError(undefined);
    try {
      setUsername(saveUsername(draft));
    } catch (error) {
      setError(error instanceof Error ? error.message : "Unable to join session");
    }
  };

  return (
    <main>
      <header>
        <h1>pi-superagent</h1>
        <p>Choose the name others in this session see you as.</p>
      </header>
      <section aria-labelledby="join-session-heading">
        <h2 id="join-session-heading">Join session</h2>
        <form onSubmit={join}>
          <p>
            <label htmlFor="join-username">Display name</label>{" "}
            <input
              id="join-username"
              name="username"
              value={draft}
              maxLength={MAX_USERNAME_CHARACTERS}
              autoComplete="nickname"
              autoFocus
              required
              onChange={(event) => setDraft(event.currentTarget.value)}
            />
          </p>
          <button type="submit">Join</button>
        </form>
        {error === undefined ? null : <p role="alert">{error}</p>}
      </section>
    </main>
  );
}
