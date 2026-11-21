import type { PageFile, PageStore } from "../src/pages.ts";

/** Snapshots in a map, as the session's SQLite keeps them: by item, version and path. */
export class MemoryPages implements PageStore {
  readonly versions = new Map<string, Map<string, PageFile>>();

  async put(item: string, version: number, files: readonly PageFile[]): Promise<void> {
    this.versions.set(`${item} ${version}`, new Map(files.map((file) => [file.path, file])));
  }

  async get(item: string, version: number, path: string): Promise<PageFile | undefined> {
    return this.versions.get(`${item} ${version}`)?.get(path);
  }

  async prune(item: string, below?: number): Promise<void> {
    for (const key of [...this.versions.keys()]) {
      const [owner, version] = key.split(" ");
      if (owner === item && (below === undefined || Number(version) < below))
        this.versions.delete(key);
    }
  }
}
