import { globSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SERVER_VERSION } from '../src/server.js';
import { UPDATE_KEYS } from '../src/update-keys.js';

// The version is stated in three places that ship independently: package.json
// (npx), manifest.json (MCPB), and the MCP handshake the client actually reads.
// When they drift, a running server misreports which build it is — which makes
// "did my update take effect?" unanswerable from the outside.
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (name: string): { version: string } =>
  JSON.parse(readFileSync(join(repoRoot, name), 'utf8'));

describe('version consistency', () => {
  it('package.json, manifest.json and the advertised server version agree', () => {
    expect(readJson('package.json').version).toBe(SERVER_VERSION);
    expect(readJson('manifest.json').version).toBe(SERVER_VERSION);
  });

  it('SERVER_VERSION is a plain semver triple', () => {
    expect(SERVER_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });

  // A remote Worker verifies updates only with keys its own release shipped: one released
  // without any could never update itself again.
  it('ships at least one self-update signing key', () => {
    expect(Object.values(UPDATE_KEYS).filter((k) => /^[A-Za-z0-9+/]{43}=$/.test(k)).length).toBeGreaterThan(0);
  });
});

// `import { z } from 'zod'` can't be tree-shaken: it bundles every zod locale and grows
// dist/worker.js by about 55%, which every self-update then has to download and hash.
it('imports zod only as a namespace', () => {
  const files = globSync('src/**/*.ts', { cwd: repoRoot });
  expect(files.length).toBeGreaterThan(0);
  const bad = files.filter((f) => /import\s*(type\s*)?\{[^}]*\}\s*from 'zod'/.test(readFileSync(join(repoRoot, f), 'utf8')));
  expect(bad).toEqual([]);
});
