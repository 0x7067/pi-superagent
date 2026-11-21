// This exact Cloudflare Vite 1.68.0 patch only changes inspector setup for local serving and preview.
// Keep its metadata out of the sandbox digest while retaining the plugin version, other patches and all dependencies.
const inspectorPatch = "003f42f734674edd478eaeb1cb32b648d3dc2b82ff3e9a3e9dfde7cf5ffcc2c7";

export function sandboxLockfile(lockfile) {
  return lockfile
    .replace(`  '@cloudflare/vite-plugin@1.68.0': ${inspectorPatch}\n`, "")
    .replaceAll(`(patch_hash=${inspectorPatch})`, "");
}
