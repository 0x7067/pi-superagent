import { lazy, type SubmitEvent, Suspense, useEffect, useState } from "react";
import { ChatSession } from "./ChatSession.tsx";
import { fetchIdentity, loadUsername, MAX_USERNAME_CHARACTERS, saveUsername } from "./identity.ts";

const sessionRoute = /^\/sessions\/([^/]+)\/?$/;

// The session workspace over fixed data, in development only: the production build leaves it out.
const FixtureSession = import.meta.env.DEV
  ? lazy(async () => {
      const { useFixtureSession } = await import("./fixture.ts");
      return {
        default: () => (
          <ChatSession sessionId="fixture" username="kim" useSession={useFixtureSession} />
        ),
      };
    })
  : undefined;

export function App() {
  const pathname = window.location.pathname;
  if (pathname === "/") return <LandingPage />;
  if (FixtureSession !== undefined && pathname === "/fixture") {
    return (
      <Suspense>
        <FixtureSession />
      </Suspense>
    );
  }

  const match = sessionRoute.exec(pathname);
  if (match !== null && match[1].length > 0) {
    // Keep the session ID as the opaque encoded path segment PartySocket will reuse.
    return <ExistingSession sessionId={match[1]} />;
  }

  return (
    <main className="page">
      <div className="page-body">
        <header className="page-title">
          <h1>Page not found</h1>
        </header>
        <p className="page-note">
          <a href="/">Return to the landing page</a>
        </p>
      </div>
    </main>
  );
}

interface ListedSession {
  readonly id: string;
  readonly url: string;
  readonly title?: string;
  readonly activeAt: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const parseSessions = (value: unknown): ListedSession[] => {
  if (!isRecord(value) || !Array.isArray(value.sessions)) return [];
  return value.sessions.flatMap((session: unknown): ListedSession[] => {
    if (
      !isRecord(session) ||
      typeof session.id !== "string" ||
      typeof session.url !== "string" ||
      typeof session.activeAt !== "number"
    ) {
      return [];
    }
    return [
      {
        id: session.id,
        url: session.url,
        activeAt: session.activeAt,
        ...(typeof session.title === "string" ? { title: session.title } : {}),
      },
    ];
  });
};

function LandingPage() {
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string>();
  const [username, setUsername] = useState(() => loadUsername() ?? "");
  const [sessions, setSessions] = useState<readonly ListedSession[]>();

  useEffect(() => {
    let disposed = false;
    const load = async (): Promise<void> => {
      const response = await fetch("/api/sessions");
      if (!response.ok) throw new Error(`Session list failed (${response.status})`);
      const listed = parseSessions(await response.json());
      if (!disposed) setSessions(listed);
    };
    load().catch(() => {
      if (!disposed) setSessions([]);
    });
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
    <main className="page">
      <header className="page-band">
        <a className="product-link" href="/">
          <span className="product-tile" aria-hidden="true" />
          pi-superagent
        </a>
      </header>
      <div className="page-body">
        <header className="page-title">
          <h1>
            {sessions === undefined || sessions.length === 0
              ? "No session is open. Start one to begin."
              : "Pick up a session, or start a new one."}
          </h1>
          <p className="page-note">
            Chat with the agent, and watch the work it does on your repository.
          </p>
        </header>
        <section className="page-section" aria-labelledby="sessions-heading">
          <h2 id="sessions-heading">Sessions</h2>
          {sessions === undefined ? (
            <p className="page-note">Loading sessions…</p>
          ) : sessions.length === 0 ? (
            <p className="page-note">No sessions yet. Start the first one.</p>
          ) : (
            <ul className="session-list">
              {sessions.map((session) => (
                <li key={session.id}>
                  <a href={session.url}>{session.title ?? "Untitled session"}</a>
                  <small>Last used {new Date(session.activeAt).toLocaleString()}</small>
                </li>
              ))}
            </ul>
          )}
        </section>
        <section className="page-section" aria-labelledby="create-session-heading">
          <h2 id="create-session-heading">Start a session</h2>
          <p className="page-note">
            Create an isolated durable session, send messages, and fork its transcript.
          </p>
          <form className="name-form" onSubmit={createSession}>
            <div className="field">
              <label htmlFor="username">Display name</label>
              <input
                id="username"
                name="username"
                value={username}
                maxLength={MAX_USERNAME_CHARACTERS}
                autoComplete="nickname"
                required
                onChange={(event) => setUsername(event.currentTarget.value)}
              />
            </div>
            <button type="submit" className="primary-button" disabled={creating}>
              {creating ? "Creating session…" : "Create session"}
            </button>
          </form>
          {error === undefined ? null : (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
        </section>
      </div>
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
      <main className="page">
        <p className="page-note" role="status">
          Opening session…
        </p>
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
    <main className="page">
      <header className="page-band">
        <a className="product-link" href="/">
          <span className="product-tile" aria-hidden="true" />
          pi-superagent
        </a>
      </header>
      <div className="page-body">
        <header className="page-title">
          <h1>Choose the name others in this session see you as.</h1>
        </header>
        <section className="page-section" aria-labelledby="join-session-heading">
          <h2 id="join-session-heading">Join session</h2>
          <form className="name-form" onSubmit={join}>
            <div className="field">
              <label htmlFor="join-username">Display name</label>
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
            </div>
            <button type="submit" className="primary-button">
              Join
            </button>
          </form>
          {error === undefined ? null : (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
        </section>
      </div>
    </main>
  );
}
