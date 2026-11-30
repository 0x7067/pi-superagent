/** POSIX path resolution: `.` and `..` folded, no trailing slash. */
export function resolvePosixPath(cwd: string, path: string): string {
  const parts: string[] = [];
  for (const part of (path.startsWith("/") ? path : `${cwd}/${path}`).split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

/** Quotes one word for `sh`. */
export const shellQuote = (word: string): string => `'${word.replaceAll("'", `'\\''`)}'`;
