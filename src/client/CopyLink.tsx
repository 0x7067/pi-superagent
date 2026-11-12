import { useEffect, useRef, useState } from "react";

const FEEDBACK_MS = 2_500;

type Outcome = "idle" | "copied" | "failed";

/** The address of one conversation in this session. */
export const conversationUrl = (href: string, conversationId: number): string => {
  const url = new URL(href);
  url.search = `?conversation=${conversationId}`;
  url.hash = "";
  return url.href;
};

/** Copies a link to the open conversation and says, in words, whether it worked. */
export function CopyLink({ conversationId }: { readonly conversationId: number | undefined }) {
  const [outcome, setOutcome] = useState<Outcome>("idle");
  const mounted = useRef(true);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (timer.current !== undefined) clearTimeout(timer.current);
    };
  }, []);

  const settle = (next: Outcome): void => {
    if (!mounted.current) return;
    setOutcome(next);
    if (timer.current !== undefined) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      if (mounted.current) setOutcome("idle");
    }, FEEDBACK_MS);
  };

  const copy = async (): Promise<void> => {
    if (conversationId === undefined) return;
    const clipboard: Clipboard | undefined = navigator.clipboard;
    if (clipboard === undefined) return settle("failed");
    try {
      await clipboard.writeText(conversationUrl(window.location.href, conversationId));
      settle("copied");
    } catch {
      settle("failed");
    }
  };

  return (
    <span className="copy-link">
      <button
        type="button"
        className="button button--quiet"
        disabled={conversationId === undefined}
        onClick={() => void copy()}
      >
        Copy link
      </button>
      <span className={`copy-link-note copy-link-note--${outcome}`} role="status">
        {outcome === "copied"
          ? "Link copied."
          : outcome === "failed"
            ? "Could not copy. Copy the address bar instead."
            : ""}
      </span>
    </span>
  );
}
