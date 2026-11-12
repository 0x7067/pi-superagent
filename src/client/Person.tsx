import { useEffect, useRef, useState, type CSSProperties } from "react";
import type { WorkStatus } from "../protocol.ts";
import { personIdentity } from "./people.ts";

/** A person drawn as a small mosaic of their own hue, always beside their name. */
export function PersonMark({ name }: { readonly name: string }) {
  const { hue, cells } = personIdentity(name);
  return (
    <svg
      className="person-mark"
      viewBox="0 0 3 3"
      aria-hidden="true"
      focusable="false"
      style={{ "--person-hue": hue } as CSSProperties}
    >
      {cells.map((set, index) =>
        set ? (
          <rect
            key={index}
            x={(index % 3) + 0.07}
            y={Math.floor(index / 3) + 0.07}
            width="0.86"
            height="0.86"
          />
        ) : null,
      )}
    </svg>
  );
}

export function Person({ name, you = false }: { readonly name: string; readonly you?: boolean }) {
  return (
    <span className="person">
      <PersonMark name={name} />
      <span className="person-name">{name}</span>
      {you ? <span className="person-you">you</span> : null}
    </span>
  );
}

export const waitsForPerson = (status: WorkStatus): boolean =>
  status === "needs-human" || status === "failed" || status === "proposed" || status === "done";

const statusWords: Record<WorkStatus, string> = {
  queued: "Queued",
  running: "Running",
  done: "Done",
  "needs-human": "Needs you",
  failed: "Failed",
  closed: "Closed",
  proposed: "Proposed",
};

// Each status has its own shape inside its tile, so no status relies on colour.
const glyphs: Record<WorkStatus, string> = {
  "needs-human": "M3 2.5h6v4.2H6.6L4.8 9v-2.3H3z",
  failed: "M3.2 3.2l5.6 5.6M8.8 3.2L3.2 8.8",
  done: "M3 6.4l2.1 2.1L9 3.8",
  proposed: "M6 2.6l3.4 3.4L6 9.4 2.6 6z",
  running: "M3.2 8.6V6M6 8.6V3.4M8.8 8.6V5",
  queued: "M6 3.4a2.6 2.6 0 1 0 0 5.2a2.6 2.6 0 1 0 0-5.2",
  closed: "M3.4 6h5.2",
};

/** The tessera of a work item: a square tile (gold when it waits for a person) and its word. */
export function StatusTile({
  status,
  wordless = false,
}: {
  readonly status: WorkStatus;
  readonly wordless?: boolean;
}) {
  return (
    <span className={`status status--${status}${waitsForPerson(status) ? " status--waits" : ""}`}>
      <svg className="status-tile" viewBox="0 0 12 12" aria-hidden="true" focusable="false">
        <rect width="12" height="12" rx="1.5" />
        <path d={glyphs[status]} fill={status === "needs-human" ? "currentColor" : "none"} />
      </svg>
      <span className={wordless ? "visually-hidden" : "status-word"}>{statusWords[status]}</span>
    </span>
  );
}

const FEEDBACK_MS = 2_400;

type CopyState = "idle" | "copied" | "failed";

/** Copies this page's address, which opens the same conversation. Feedback is visible, and nothing outlives the page. */
export function CopyLink() {
  const [state, setState] = useState<CopyState>("idle");
  const mounted = useRef(true);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (timer.current !== undefined) clearTimeout(timer.current);
    };
  }, []);

  const show = (next: CopyState): void => {
    if (!mounted.current) return;
    setState(next);
    if (timer.current !== undefined) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = undefined;
      if (mounted.current) setState("idle");
    }, FEEDBACK_MS);
  };

  const copy = async (): Promise<void> => {
    const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard;
    if (clipboard === undefined || typeof clipboard.writeText !== "function") {
      show("failed");
      return;
    }
    try {
      await clipboard.writeText(window.location.href);
      show("copied");
    } catch {
      show("failed");
    }
  };

  return (
    <span className="copy-link">
      <button type="button" className="quiet-button" onClick={() => void copy()}>
        <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false" className="icon">
          <path d="M6.5 9.5l3-3M7 4.5l1-1a2.8 2.8 0 0 1 4 4l-1 1M9 11.5l-1 1a2.8 2.8 0 0 1-4-4l1-1" />
        </svg>
        Copy link
      </button>
      <span className={`copy-feedback copy-feedback--${state}`} role="status">
        {state === "copied"
          ? "Link copied"
          : state === "failed"
            ? "Could not copy. Copy the address from the address bar."
            : ""}
      </span>
    </span>
  );
}
