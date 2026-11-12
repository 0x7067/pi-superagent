import type { Participant } from "../protocol.ts";
import { initials, personColour, sameName } from "./people.ts";

/** A person drawn the same way everywhere: a square in their own line colour, with their initials. */
export function PersonMark({
  name,
  size = "md",
}: {
  readonly name: string;
  readonly size?: "sm" | "md";
}) {
  return (
    <span
      className={`person-mark person-mark--${size}`}
      data-line={personColour(name)}
      aria-hidden="true"
    >
      {initials(name)}
    </span>
  );
}

/** A name with its mark. The viewer reads "you" beside theirs, in words. */
export function PersonName({
  name,
  you = false,
}: {
  readonly name: string;
  readonly you?: boolean;
}) {
  return (
    <span className="person">
      <PersonMark name={name} />
      <span className="person-name">{name}</span>
      {you ? <span className="person-you">you</span> : null}
    </span>
  );
}

/** Marks only, for a place where names would crowd: the names stay in the accessible text. */
export function PersonMarks({
  names,
  viewer,
  limit = 4,
}: {
  readonly names: readonly string[];
  readonly viewer: string;
  readonly limit?: number;
}) {
  if (names.length === 0) return null;
  const shown = names.slice(0, limit);
  const hidden = names.length - shown.length;
  const label = names.map((name) => (sameName(name, viewer) ? `${name} (you)` : name)).join(", ");
  return (
    <span className="person-marks" title={label}>
      <span className="visually-hidden">Open by {label}</span>
      {shown.map((name) => (
        <PersonMark key={name} name={name} size="sm" />
      ))}
      {hidden > 0 ? (
        <span className="person-more" aria-hidden="true">
          +{hidden}
        </span>
      ) : null}
    </span>
  );
}

/** Everyone in the session, the viewer first. */
export function PeopleStrip({
  people,
  viewer,
}: {
  readonly people: readonly Participant[];
  readonly viewer: string;
}) {
  const names = [...new Set(people.map(({ username }) => username))];
  const ordered = [
    ...names.filter((name) => sameName(name, viewer)),
    ...names.filter((name) => !sameName(name, viewer)),
  ];
  // Until the server lists them, the viewer is the one person known to be here.
  const shown = ordered.length === 0 ? [viewer] : ordered;
  return (
    <ul className="people-strip" aria-label="People in this session">
      {shown.map((name) => (
        <li key={name} title={sameName(name, viewer) ? `${name} (you)` : name}>
          <PersonName name={name} you={sameName(name, viewer)} />
        </li>
      ))}
    </ul>
  );
}
