/**
 * assetUrl — add a content-hash version to a game art URL.
 *
 * The server caches `/assets` responses for a year when the URL carries a
 * `?v=` query (see src/server/middleware/staticFiles.ts). The version is a
 * hash of the file's content, computed by webpack.config.js at build time, so
 * a changed file gets a new URL and unchanged files stay cached across deploys.
 */

/** Map of asset URL path to content hash, injected by webpack's DefinePlugin. */
declare const __ASSET_VERSIONS__: Record<string, string> | undefined;

function assetVersions(): Record<string, string> {
  // Not defined outside a webpack build (for example under Jest).
  return typeof __ASSET_VERSIONS__ === 'undefined' || !__ASSET_VERSIONS__ ? {} : __ASSET_VERSIONS__;
}

/**
 * Return the URL to request for an art file, for example
 * `/assets/map.png` → `/assets/map.png?v=3f2a9c1b`. A path with no known
 * version is returned unchanged and is revalidated by the browser as before.
 */
export function assetUrl(assetPath: string, versions: Record<string, string> = assetVersions()): string {
  const version = versions[assetPath];
  return version ? `${assetPath}?v=${version}` : assetPath;
}
