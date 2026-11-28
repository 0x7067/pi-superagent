/**
 * The device directory: every device token the Worker issued, whose it is, and whether it still signs in.
 *
 * A device token (src/auth.ts) carries an id, and the directory keeps one row per id: the person, a label, when it was
 * issued, when it expires, when it was last used and when it was revoked. A token is admitted only while its row is
 * there, unrevoked and unexpired, so revoking one device signs out that device alone.
 *
 * Tokens issued before tokens carried an id have no row. They stay valid until they expire, and the directory keeps
 * one line per person about them, written as they are used: when one was last used and the latest expiry seen. The
 * list shows them as one "Older devices" entry, and revoking it sets the person's cutoff: every token without an id
 * issued before it is refused from then on. No token without an id is issued any more, so the cutoff ends them all.
 *
 * The directory lives in one SessionIndex object (`deviceDirectory`), so a revocation is seen by the next request
 * everywhere. A Worker isolate remembers only refusals, which never turn back into admissions (a revoked id stays
 * revoked, and an id the directory does not know was never issued), so an admission always asks the directory.
 */
import { DEVICE_SIGNED_OUT } from "./protocol.ts";

export { DEVICE_SIGNED_OUT };

/** The deployment's one device directory, addressed by callers on the Worker and in Node. */
export const deviceDirectory = <Stub>(env: {
  readonly SESSION_INDEX: { getByName(name: string): Stub };
}): Stub => env.SESSION_INDEX.getByName("device-directory");

/** The id of the one entry that stands for every token issued before tokens carried an id. */
export const OLDER_DEVICES = "older";

/** The tag a session gives a socket a device token opened, so revoking the device finds it. */
export const deviceTag = (id: string): string => `device:${id}`;

/**
 * What stands for a token issued before ids where an id would: the sockets such a token opens carry it, and revoking
 * the person's older devices closes them.
 */
export const olderDevicesOf = (person: string): string => `${OLDER_DEVICES}:${person}`;

/** The most characters a device's label keeps. */
export const MAX_DEVICE_LABEL = 60;

/** How often a token's last use is written: a device that calls every second costs one write a minute. */
const LAST_USED_GRANULARITY_MS = 60_000;

/** A device as its person's list shows it. Times are milliseconds since the epoch. */
export type DeviceListing = {
  /** The token's id, or `OLDER_DEVICES` for the tokens issued before ids. */
  readonly id: string;
  /** What the device is: the label given at issue, else the platform it first signed in from; "" when neither. */
  readonly label: string;
  /** When it was issued; absent for the older devices, whose issue the directory never saw. */
  readonly issuedAt?: number;
  /** When it stops signing in: for the older devices, the latest expiry among those seen. */
  readonly expiresAt: number;
  readonly lastUsedAt?: number;
  /** The token the request that listed it carried. */
  readonly current: boolean;
  /** The entry for every token issued before ids. */
  readonly older: boolean;
};

/** What a device token claims once its signature checks out, as `admit` reads it. */
export type PresentedDevice = {
  readonly person: string;
  /** Its id; absent on a token issued before ids. */
  readonly id?: string;
  /** Its expiry, in milliseconds. */
  readonly expiresAt: number;
  /** When it was issued, in milliseconds: for a token without an id, its expiry less the lifetime every token had. */
  readonly issuedAt: number;
  /** The client's `User-Agent`, from which a device without a label is named on its first use. */
  readonly agent?: string;
  /** The fingerprint of the secret it was signed with (`personKeyId`), which an older token's use records. */
  readonly key: string;
};

/**
 * Who reads the list: the fingerprint of the secret tokens are signed with now, since a token signed with an earlier
 * one no longer signs in and is listed no more; and the device that asks, `OLDER_DEVICES` for a token issued before
 * ids, if a device token asks.
 */
export type DeviceViewer = {
  readonly key: string;
  readonly current?: string;
};

/**
 * What revoking one device answered: whether the device is the person's (revoked now or before), whose it is, and that
 * person's list after it.
 */
export type Revocation =
  | { readonly found: false }
  | { readonly found: true; readonly person: string; readonly devices: DeviceListing[] };

/** A person as the directory keys them: their email, trimmed and lowercased, as a workspace's owner is. */
export const devicePerson = (email: string): string => email.trim().toLowerCase();

/** A label as given at issue: one line, trimmed and bounded; "" when none was given. */
export const deviceLabel = (value: unknown): string =>
  typeof value === "string" ? value.replace(/\s+/gu, " ").trim().slice(0, MAX_DEVICE_LABEL) : "";

/** The platform a `User-Agent` names, as a person recognises their own device; "" when it names none. */
export function platformOf(agent: string | undefined): string {
  const value = agent ?? "";
  if (/iPhone/u.test(value)) return "iPhone";
  if (/iPad/u.test(value)) return "iPad";
  if (/Android/u.test(value)) return "Android";
  if (/Macintosh|Mac OS X|Darwin/u.test(value)) return "Mac";
  if (/Windows/u.test(value)) return "Windows";
  if (/Linux|X11/u.test(value)) return "Linux";
  if (/^curl\//u.test(value)) return "curl";
  if (/node|undici|Bun|python|Go-http-client/iu.test(value)) return "Script";
  return "";
}

type DeviceRow = {
  readonly id: string;
  readonly person: string;
  readonly label: string;
  readonly issued_at: number;
  readonly expires_at: number;
  readonly last_used_at: number | null;
  readonly revoked_at: number | null;
  readonly key_id: string;
};

type OlderRow = {
  readonly person: string;
  readonly cutoff: number | null;
  readonly last_used_at: number | null;
  readonly expires_at: number | null;
  /** The newest issue among the tokens seen, so a token issued after the cutoff is listed to be revoked. */
  readonly issued_at: number | null;
  readonly key_id: string;
};

/**
 * The directory's tables and rules, over a SessionIndex's SQLite. One object holds them (`deviceDirectory`), so each
 * method runs alone and a revocation is in force for the next admission.
 */
export class DeviceDirectory {
  readonly #sql: SqlStorage;
  /** When each token's last use was written, so a busy device is written once a minute. */
  readonly #written = new Map<string, number>();

  constructor(sql: SqlStorage) {
    this.#sql = sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS devices (
      id TEXT PRIMARY KEY,
      person TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT '',
      issued_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      last_used_at INTEGER,
      revoked_at INTEGER,
      key_id TEXT NOT NULL DEFAULT ''
    )`);
    sql.exec("CREATE INDEX IF NOT EXISTS devices_by_person ON devices (person, issued_at)");
    // The tokens issued before ids, one line per person: the cutoff that ends them, and what their use showed.
    sql.exec(`CREATE TABLE IF NOT EXISTS older_devices (
      person TEXT PRIMARY KEY,
      cutoff INTEGER,
      last_used_at INTEGER,
      expires_at INTEGER,
      issued_at INTEGER,
      key_id TEXT NOT NULL DEFAULT ''
    )`);
    // A directory an earlier build of this table made (a staging deploy) lacks the columns that came after it: each
    // is added empty, so its rows read as from no known secret and are listed no more, as a rotation leaves them.
    for (const [table, column, definition] of [
      ["devices", "key_id", "TEXT NOT NULL DEFAULT ''"],
      ["older_devices", "key_id", "TEXT NOT NULL DEFAULT ''"],
      ["older_devices", "issued_at", "INTEGER"],
    ] as const) {
      const columns = sql
        .exec<{ name: string }>(`PRAGMA table_info(${table})`)
        .toArray()
        .map(({ name }) => name);
      if (!columns.includes(column))
        sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  /** Records a token about to be handed out. Rows of tokens that have expired go, as nothing admits them. */
  record(
    person: string,
    id: string,
    label: string,
    issuedAt: number,
    expiresAt: number,
    key: string,
  ): void {
    this.#sql.exec("DELETE FROM devices WHERE expires_at <= ?", issuedAt);
    this.#sql.exec(
      "INSERT INTO devices (id, person, label, issued_at, expires_at, key_id) VALUES (?, ?, ?, ?, ?, ?)",
      id,
      person,
      label,
      issuedAt,
      expiresAt,
      key,
    );
  }

  /** Whether a token whose signature checked out still signs in at `now`, noting its use when it does. */
  admit(device: PresentedDevice, now: number): boolean {
    if (device.expiresAt <= now) return false;
    return device.id === undefined ? this.#admitOlder(device, now) : this.#admitIssued(device, now);
  }

  #admitIssued(device: PresentedDevice, now: number): boolean {
    const row = this.#sql
      .exec<DeviceRow>("SELECT * FROM devices WHERE id = ?", device.id ?? "")
      .toArray()[0];
    if (
      row === undefined ||
      row.person !== device.person ||
      row.revoked_at !== null ||
      row.expires_at <= now
    )
      return false;
    if (now - (this.#written.get(row.id) ?? row.last_used_at ?? 0) >= LAST_USED_GRANULARITY_MS) {
      // The label a person gave stays; a device without one is named by the platform it first signs in from.
      const label = row.label !== "" ? row.label : platformOf(device.agent);
      this.#sql.exec(
        "UPDATE devices SET last_used_at = ?, label = ? WHERE id = ?",
        now,
        label,
        row.id,
      );
      this.#written.set(row.id, now);
    }
    return true;
  }

  #admitOlder(device: PresentedDevice, now: number): boolean {
    const row = this.#older(device.person);
    const cutoff = row?.cutoff ?? null;
    if (cutoff !== null && device.issuedAt < cutoff) return false;
    const key = `older:${device.person}`;
    const stale =
      now - (this.#written.get(key) ?? row?.last_used_at ?? 0) >= LAST_USED_GRANULARITY_MS;
    if (
      stale ||
      (row?.expires_at ?? 0) < device.expiresAt ||
      (row?.issued_at ?? 0) < device.issuedAt ||
      row?.key_id !== device.key
    ) {
      // A use under another secret than the last one seen starts the record again: what came before no longer signs in.
      this.#sql.exec(
        `INSERT INTO older_devices (person, last_used_at, expires_at, issued_at, key_id) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (person) DO UPDATE SET last_used_at = excluded.last_used_at,
           expires_at = CASE WHEN older_devices.key_id = excluded.key_id
             THEN max(coalesce(older_devices.expires_at, 0), excluded.expires_at) ELSE excluded.expires_at END,
           issued_at = CASE WHEN older_devices.key_id = excluded.key_id
             THEN max(coalesce(older_devices.issued_at, 0), excluded.issued_at) ELSE excluded.issued_at END,
           key_id = excluded.key_id`,
        device.person,
        now,
        device.expiresAt,
        device.issuedAt,
        device.key,
      );
      this.#written.set(key, now);
    }
    return true;
  }

  #older(person: string): OlderRow | undefined {
    return this.#sql
      .exec<OlderRow>("SELECT * FROM older_devices WHERE person = ?", person)
      .toArray()[0];
  }

  /**
   * The person's devices that still sign in, newest first, then the older devices while one of them that still signs
   * in was seen. A token signed with another secret than today's signs in no more, and is not listed.
   */
  list(person: string, now: number, viewer: DeviceViewer): DeviceListing[] {
    const { key, current } = viewer;
    const issued = this.#sql
      .exec<DeviceRow>(
        `SELECT * FROM devices WHERE person = ? AND revoked_at IS NULL AND expires_at > ? AND key_id = ?
         ORDER BY issued_at DESC, id`,
        person,
        now,
        key,
      )
      .toArray()
      .map((row): DeviceListing => ({
        id: row.id,
        label: row.label,
        issuedAt: row.issued_at,
        expiresAt: row.expires_at,
        ...(row.last_used_at === null ? {} : { lastUsedAt: row.last_used_at }),
        current: row.id === current,
        older: false,
      }));
    const older = this.#older(person);
    const olderShown =
      older !== undefined &&
      // Listed while a token of theirs still signs in: none was cut off, or one issued after the cutoff (a version
      // without ids minted it after a rollback) was used since.
      (older.cutoff === null || (older.issued_at ?? 0) >= older.cutoff) &&
      older.key_id === key &&
      older.expires_at !== null &&
      older.expires_at > now;
    return olderShown
      ? [
          ...issued,
          {
            id: OLDER_DEVICES,
            label: "",
            expiresAt: older.expires_at ?? now,
            ...(older.last_used_at === null ? {} : { lastUsedAt: older.last_used_at }),
            current: current === OLDER_DEVICES,
            older: true,
          },
        ]
      : issued;
  }

  /**
   * Revokes one device of the person's: an issued token by its id, or `OLDER_DEVICES` for every token issued before
   * ids. With no `person` (the admin token) an issued token is revoked whoever holds it. Revoking a device again
   * answers as the first time did; a device of another person's is not found.
   */
  revoke(person: string | undefined, id: string, now: number, viewer: DeviceViewer): Revocation {
    if (id === OLDER_DEVICES) {
      if (person === undefined) return { found: false };
      this.#cutOlder(person, now);
      return { found: true, person, devices: this.list(person, now, viewer) };
    }
    const row = this.#sql.exec<DeviceRow>("SELECT * FROM devices WHERE id = ?", id).toArray()[0];
    if (row === undefined || (person !== undefined && row.person !== person))
      return { found: false };
    if (row.revoked_at === null)
      this.#sql.exec("UPDATE devices SET revoked_at = ? WHERE id = ?", now, id);
    this.#written.delete(id);
    return { found: true, person: row.person, devices: this.list(row.person, now, viewer) };
  }

  /**
   * Revokes every device of the person's but `keep` (the token that asks, if a token asks), the older devices with
   * them. Answers the ids of the issued tokens it revoked.
   */
  revokeOthers(person: string, now: number, keep?: string): string[] {
    const ids = this.#sql
      .exec<{ id: string }>(
        "SELECT id FROM devices WHERE person = ? AND revoked_at IS NULL AND expires_at > ? AND id != ?",
        person,
        now,
        keep ?? "",
      )
      .toArray()
      .map(({ id }) => id);
    for (const id of ids) {
      this.#sql.exec("UPDATE devices SET revoked_at = ? WHERE id = ?", now, id);
      this.#written.delete(id);
    }
    this.#cutOlder(person, now);
    return ids;
  }

  /**
   * Whether the device a socket was opened with still signs in: an issued token's id, or `olderDevicesOf(person)` for
   * a token issued before ids, with when it was issued, which the person's cutoff is held against as `admit` holds it.
   * A session asks right after it accepts the socket, so a revocation that finished while the socket was being opened,
   * before the session could close it, still closes it.
   */
  signedIn(device: string, now: number, issuedAt?: number): boolean {
    const olderPrefix = `${OLDER_DEVICES}:`;
    if (device.startsWith(olderPrefix)) {
      const cutoff = this.#older(device.slice(olderPrefix.length))?.cutoff ?? null;
      // A socket of an older token that names no issue gives nothing to hold the cutoff against: any cutoff ends it.
      return cutoff === null || (issuedAt !== undefined && issuedAt >= cutoff);
    }
    const row = this.#sql
      .exec<DeviceRow>("SELECT * FROM devices WHERE id = ?", device)
      .toArray()[0];
    return row !== undefined && row.revoked_at === null && row.expires_at > now;
  }

  /** Ends every token of the person's issued before ids: those issued before `now`, which is all of them. */
  #cutOlder(person: string, now: number): void {
    this.#sql.exec(
      `INSERT INTO older_devices (person, cutoff) VALUES (?, ?)
       ON CONFLICT (person) DO UPDATE SET cutoff = excluded.cutoff`,
      person,
      now,
    );
    this.#written.delete(`older:${person}`);
  }
}
