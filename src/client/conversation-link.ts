/** The conversation a `?conversation=` value names: a positive whole number a JavaScript number holds exactly. */
export const conversationFromLink = (value: string | null): number | undefined => {
  if (value === null || !/^\d+$/.test(value)) return undefined;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
};
