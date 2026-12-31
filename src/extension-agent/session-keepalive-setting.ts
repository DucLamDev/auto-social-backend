/**
 * The session keep-alive interval, stored in SystemSetting. Read by the keep-alive itself and by
 * the publish worker, which parks (rather than fails) the post of a signed-out Chrome account
 * while the keep-alive is on. Kept free of services so both can import it.
 */
export const SESSION_KEEPALIVE_SETTING_KEY = 'extension.sessionKeepAlive';
/** Hours between two runs for one account; 0 turns the keep-alive (and holding posts) off. */
export const KEEPALIVE_INTERVALS = [0, 6, 12, 24] as const;
export const DEFAULT_KEEPALIVE_HOURS = 12;

export function parseKeepAliveHours(value: unknown): number {
  const hours = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>).intervalHours : undefined;
  return typeof hours === 'number' && (KEEPALIVE_INTERVALS as readonly number[]).includes(hours) ? hours : DEFAULT_KEEPALIVE_HOURS;
}

/** The interval of a stored setting row; the default when there is none. */
export function keepAliveHoursOf(row: { value: unknown; secret: boolean } | null | undefined): number {
  return row && !row.secret ? parseKeepAliveHours(row.value) : DEFAULT_KEEPALIVE_HOURS;
}
