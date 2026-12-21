import express, { Express } from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';
import {
  compressResponses,
  IMMUTABLE_CACHE_CONTROL,
  isHashedFileName,
  mountStaticFiles,
  REVALIDATE_CACHE_CONTROL,
  setIndexHtmlHeaders,
} from '../middleware/staticFiles';

const HASHED_SCRIPT = 'main.0123456789abcdef0123.js';
const LARGE_SCRIPT = `console.log("${'eurorails '.repeat(500)}");`;

describe('staticFiles', () => {
  let rootDir: string;
  let clientDir: string;
  let assetsDir: string;
  let app: Express;

  beforeAll(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'static-files-test-'));
    clientDir = path.join(rootDir, 'client');
    assetsDir = path.join(rootDir, 'assets');
    fs.mkdirSync(clientDir);
    fs.mkdirSync(path.join(assetsDir, 'loads'), { recursive: true });
    fs.writeFileSync(path.join(clientDir, 'index.html'), '<!doctype html><title>EuroRails</title>');
    fs.writeFileSync(path.join(clientDir, 'favicon.png'), Buffer.alloc(2048, 1));
    fs.writeFileSync(path.join(clientDir, HASHED_SCRIPT), LARGE_SCRIPT);
    fs.writeFileSync(path.join(assetsDir, 'map.png'), Buffer.alloc(4096, 7));
    fs.writeFileSync(path.join(assetsDir, 'loads', 'Beer.svg'), `<svg>${'<g/>'.repeat(600)}</svg>`);
  });

  afterAll(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    app = express();
    app.use(compressResponses());
    app.get('/api/state', (_req, res) => {
      res.json({ players: Array.from({ length: 200 }, (_, i) => ({ id: i, name: `player-${i}` })) });
    });
    mountStaticFiles(app, { clientDir, assetsDir });
    app.get('*', (_req, res) => {
      setIndexHtmlHeaders(res);
      res.sendFile(path.join(clientDir, 'index.html'));
    });
  });

  describe('isHashedFileName', () => {
    it('recognises webpack content-hashed output', () => {
      expect(isHashedFileName('/app/dist/client/main.0123456789abcdef0123.js')).toBe(true);
      expect(isHashedFileName('phaser.0123456789abcdef0123.js.map')).toBe(true);
      expect(isHashedFileName('0123456789abcdef0123.png')).toBe(true);
    });

    it('does not treat unhashed names as hashed', () => {
      expect(isHashedFileName('index.html')).toBe(false);
      expect(isHashedFileName('favicon.png')).toBe(false);
      expect(isHashedFileName('main.js')).toBe(false);
      // A hash in a directory name says nothing about the file.
      expect(isHashedFileName('/builds/0123456789abcdef0123.x/index.html')).toBe(false);
    });
  });

  describe('cache headers', () => {
    it('caches content-hashed client files for a year, immutable', async () => {
      const res = await request(app).get(`/${HASHED_SCRIPT}`);
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe(IMMUTABLE_CACHE_CONTROL);
    });

    it('revalidates index.html at the root', async () => {
      const res = await request(app).get('/');
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('text/html');
      expect(res.headers['cache-control']).toBe(REVALIDATE_CACHE_CONTROL);
    });

    it('revalidates index.html served for a client-side route', async () => {
      const res = await request(app).get('/game/11111111-2222-4333-8444-555555555555');
      expect(res.status).toBe(200);
      expect(res.text).toContain('EuroRails');
      expect(res.headers['cache-control']).toBe(REVALIDATE_CACHE_CONTROL);
    });

    it('revalidates unhashed client files', async () => {
      const res = await request(app).get('/favicon.png');
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe(REVALIDATE_CACHE_CONTROL);
    });

    it('caches versioned art for a year, immutable', async () => {
      const res = await request(app).get('/assets/map.png?v=3f2a9c1b77aa');
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe(IMMUTABLE_CACHE_CONTROL);
    });

    it('revalidates art requested without a version', async () => {
      const plain = await request(app).get('/assets/map.png');
      expect(plain.headers['cache-control']).toBe(REVALIDATE_CACHE_CONTROL);
      const emptyVersion = await request(app).get('/assets/loads/Beer.svg?v=');
      expect(emptyVersion.headers['cache-control']).toBe(REVALIDATE_CACHE_CONTROL);
    });

    it('answers a revalidation with 304 when the file is unchanged', async () => {
      const first = await request(app).get('/assets/map.png');
      const second = await request(app).get('/assets/map.png').set('If-None-Match', first.headers.etag);
      expect(second.status).toBe(304);
    });
  });

  describe('compression', () => {
    it('compresses scripts with brotli when the browser accepts it', async () => {
      const res = await request(app).get(`/${HASHED_SCRIPT}`).set('Accept-Encoding', 'gzip, deflate, br');
      expect(res.headers['content-encoding']).toBe('br');
      expect(res.headers.vary).toContain('Accept-Encoding');
    });

    it('falls back to gzip', async () => {
      const res = await request(app).get(`/${HASHED_SCRIPT}`).set('Accept-Encoding', 'gzip');
      expect(res.headers['content-encoding']).toBe('gzip');
      expect(res.text).toBe(LARGE_SCRIPT);
    });

    it('compresses JSON API responses', async () => {
      const res = await request(app).get('/api/state').set('Accept-Encoding', 'gzip');
      expect(res.headers['content-encoding']).toBe('gzip');
      expect(res.body.players).toHaveLength(200);
    });

    it('compresses SVG art', async () => {
      const res = await request(app).get('/assets/loads/Beer.svg?v=abc').set('Accept-Encoding', 'gzip');
      expect(res.headers['content-encoding']).toBe('gzip');
    });

    it('leaves images uncompressed', async () => {
      const res = await request(app).get('/assets/map.png').set('Accept-Encoding', 'gzip, deflate, br');
      expect(res.headers['content-encoding']).toBeUndefined();
    });

    it('sends plain content to a client that accepts no encoding', async () => {
      const res = await request(app).get(`/${HASHED_SCRIPT}`).set('Accept-Encoding', 'identity');
      expect(res.headers['content-encoding']).toBeUndefined();
    });
  });
});
