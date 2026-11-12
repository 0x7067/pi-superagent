/** The slice of a remote sandbox the agent's tools need. Nimbus implements it in production, a map in tests. */
export interface SandboxPort {
  /** Stable identity: equal ids see the same files. */
  readonly id: string;
  /** Directory relative paths resolve against. */
  readonly root: string;
  exec(command: string, options?: SandboxExecOptions): Promise<SandboxExecResult>;
  /** `null` when the path does not exist. */
  readBytes(path: string): Promise<Uint8Array | null>;
  /** Creates missing parent directories. */
  write(path: string, content: string | Uint8Array): Promise<void>;
  /** `null` when the path does not exist. */
  stat(path: string): Promise<SandboxStat | null>;
  /** Releases the sandbox and its disk. Safe to call again. */
  destroy(reason: string): Promise<void>;
}

export interface SandboxExecOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}

export interface SandboxExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface SandboxStat {
  readonly kind: "file" | "directory" | "symlink";
  readonly size: number;
  readonly mtimeMs: number;
}

/** Opens the sandbox with this id, creating it on first use. */
export type SandboxProvider = (id: string) => SandboxPort;
