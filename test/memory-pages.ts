import type { PageFile, PageStore } from "../src/pages.ts";

/** Snapshots in a map, as the session's SQLite keeps them: by item, version and path. */
export class MemoryPages implements PageStore {
  readonly versions = new Map<string, Map<string, PageFile>>();

  async put(item: string, version: string, files: readonly PageFile[]): Promise<void> {
    this.versions.set(`${item} ${version}`, new Map(files.map((file) => [file.path, file])));
  }

  async get(item: string, version: string, path: string): Promise<PageFile | undefined> {
    return this.versions.get(`${item} ${version}`)?.get(path);
  }

  async prune(item: string, keep?: string): Promise<void> {
    for (const key of [...this.versions.keys()]) {
      if (key.startsWith(`${item} `) && key !== `${item} ${keep}`) this.versions.delete(key);
    }
  }
}
