/** UTC date for stored day keys and date labels. */
export const utcDay = (at: number): string => new Date(at).toISOString().split("T", 1)[0]!;
