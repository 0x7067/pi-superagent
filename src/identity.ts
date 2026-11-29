export const MAX_USERNAME_CHARACTERS = 40;

export function normalizeUsername(value: string): string {
  const normalized = value
    .normalize("NFKC")
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/[\[\]]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  return Array.from(normalized).slice(0, MAX_USERNAME_CHARACTERS).join("");
}

/** The email key shared by the workspace and device directories. */
export function personEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** The display name a signed-in person starts with, from the local part of their email. */
export function usernameFromEmail(email?: string): string {
  return normalizeUsername(email?.split("@", 1)[0] ?? "");
}
