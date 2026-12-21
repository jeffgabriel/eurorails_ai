/**
 * staticFiles — response compression and cache headers for the built client
 * and the game art. Shared by both server entry points (index.ts and app.ts).
 *
 * Cache policy:
 * - Content-hashed build output (main.<hash>.js): cached for a year and never
 *   revalidated. A changed file has a new name.
 * - index.html and anything else unhashed: revalidated on every load, so a new
 *   deploy is picked up at once.
 * - /assets requested with a `?v=<content hash>` query (see the client's
 *   assetUrl): cached for a year. Without the query: revalidated.
 */

import compression from 'compression';
import express, { Express, RequestHandler, Response } from 'express';
import path from 'path';

/** For files whose URL changes whenever their content does. */
export const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';
/** For files that keep their URL: store, but check with the server before each use. */
export const REVALIDATE_CACHE_CONTROL = 'no-cache';

/** webpack's `[contenthash]` (20 hex characters) as a segment of the file name. */
const CONTENT_HASH_SEGMENT = /(^|\.)[0-9a-f]{20}\./i;

/** Directories served as static files. */
export interface StaticFileDirs {
  /** Built client (webpack output). */
  clientDir: string;
  /** Game art, served under /assets. */
  assetsDir: string;
}

/** Whether a file name carries a webpack content hash. */
export function isHashedFileName(filePath: string): boolean {
  return CONTENT_HASH_SEGMENT.test(path.basename(filePath));
}

/**
 * Compress text responses (scripts, JSON, SVG, HTML) with brotli or gzip.
 * Images are already compressed and pass through untouched. Mount this before
 * the API routes and the static files.
 */
export function compressResponses(): RequestHandler {
  return compression();
}

/** Serve the built client and the game art with the cache policy above. */
export function mountStaticFiles(app: Express, dirs: StaticFileDirs): void {
  app.use(express.static(dirs.clientDir, {
    setHeaders: (res: Response, filePath: string): void => {
      res.setHeader('Cache-Control', isHashedFileName(filePath) ? IMMUTABLE_CACHE_CONTROL : REVALIDATE_CACHE_CONTROL);
    },
  }));
  app.use('/assets', express.static(dirs.assetsDir, {
    setHeaders: (res: Response): void => {
      const versioned = typeof res.req.query.v === 'string' && res.req.query.v.length > 0;
      res.setHeader('Cache-Control', versioned ? IMMUTABLE_CACHE_CONTROL : REVALIDATE_CACHE_CONTROL);
    },
  }));
}

/** Headers for index.html when it is sent as the fallback for client-side routes. */
export function setIndexHtmlHeaders(res: Response): void {
  res.setHeader('Cache-Control', REVALIDATE_CACHE_CONTROL);
}
