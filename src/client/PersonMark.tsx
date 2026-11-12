/** The number of tinctures a person's mark can take; each is a `--tincture-N` token pair. */
export const TINCTURE_COUNT = 6;

/** A stable tincture for a username, so a person keeps one color on every screen. */
export function tinctureFor(username: string): number {
  let hash = 0;
  for (let index = 0; index < username.length; index++) {
    hash = (Math.imul(hash, 31) + username.charCodeAt(index)) >>> 0;
  }
  return hash % TINCTURE_COUNT;
}

/** A small shield with the person's first letter. */
export function PersonMark({
  username,
  self = false,
}: {
  readonly username: string;
  readonly self?: boolean;
}) {
  const initial = [...username][0]?.toUpperCase() ?? "?";
  return (
    <span
      className={`person-mark person-mark--${tinctureFor(username)}${self ? " person-mark--self" : ""}`}
      role="img"
      aria-label={username}
      title={username}
    >
      <span aria-hidden="true">{initial}</span>
    </span>
  );
}
