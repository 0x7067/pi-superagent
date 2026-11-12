let next = 0;

/**
 * A name no earlier test, and no earlier repeat of the same test, has used. A Durable Object keeps its storage for
 * the whole test file, so a test that names one with a literal finds what its previous run left there.
 */
export const uniqueName = (prefix: string): string => `${prefix}-${++next}`;
