export type DiskUsage = { readonly used: number; readonly total: number };

/**
 * When the workspace's computer is almost full, as in Grok Bot's computer settings
 * (https://docs.x.ai/grok-bot/computer-and-apps#work-with-files).
 */
export const DISK_FULL_PERCENT = 90;

export const diskPercent = ({ used, total }: DiskUsage): number =>
  total <= 0 ? 0 : Math.round((used / total) * 100);

/** The workspace computer's sizes in decimal units, as shown in Settings and chat. */
export const diskSizeWords = (bytes: number): string =>
  bytes >= 1e9
    ? `${(bytes / 1e9).toFixed(1)} GB`
    : bytes >= 1e6
      ? `${(bytes / 1e6).toFixed(1)} MB`
      : `${Math.ceil(bytes / 1e3)} KB`;
