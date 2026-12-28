import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error -- plain .mjs release script, no type declarations
import { manifestFor, publicHalf, publishedWorker, signatureLine } from '../scripts/release-lib.mjs';
import { UPDATE_KEYS } from '../src/update-keys.js';
import { verifyManifest } from '../src/update.js';

// The release scripts sign what deployed Workers verify. A mismatch would stop every
// server from updating, and nothing else checks it before a real release.
describe('release signing', () => {
  it('produces a manifest and signature that the Worker accepts', async () => {
    const { privateKey } = generateKeyPairSync('ed25519');
    const { raw, keyId } = publicHalf(privateKey);
    const manifest: Buffer = manifestFor('9.9.9', Buffer.from('export default {}'));
    const sig: string = signatureLine(manifest, privateKey);

    expect(await verifyManifest(manifest, sig, { [keyId]: raw })).toBe(true);
    expect(await verifyManifest(Buffer.from(manifest.toString().replace('9.9.9', '9.9.8')), sig, { [keyId]: raw })).toBe(false);
    expect(await verifyManifest(manifest, sig, { ...UPDATE_KEYS })).toBe(false);
  });

  it('derives key ids the way the shipped keys were named', () => {
    for (const [keyId, raw] of Object.entries(UPDATE_KEYS)) {
      expect(createHash('sha256').update(Buffer.from(raw, 'base64')).digest('hex').slice(0, 8)).toBe(keyId);
    }
  });
});

// A stand-in `npm` on PATH fails its first `failures` calls, then packs a real tarball.
describe('waiting for npm to serve the published tarball', () => {
  const WORKER = 'const SERVER_VERSION = "9.9.9";\n';
  let dir: string;
  let out: string;
  const calls = () => readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').length;

  function fakeNpm(failures: number) {
    writeFileSync(
      join(dir, 'bin', 'npm'),
      `#!/bin/sh\necho "$*" >> "${dir}/calls"\n[ "$(wc -l < "${dir}/calls")" -gt ${failures} ] || exit 1\n` +
        `while [ "$1" != --pack-destination ]; do shift; done\ncp "${dir}/published.tgz" "$2/mjucius-cozi-mcp-9.9.9.tgz"\n`,
      { mode: 0o755 },
    );
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cozi-sign-test-'));
    out = join(dir, 'out');
    for (const d of ['bin', 'out', 'package/dist']) mkdirSync(join(dir, d), { recursive: true });
    writeFileSync(join(dir, 'package/dist/worker.js'), WORKER);
    execFileSync('tar', ['-czf', 'published.tgz', 'package'], { cwd: dir });
    vi.stubEnv('PATH', `${join(dir, 'bin')}${delimiter}${process.env.PATH}`);
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it('retries every 30 seconds until the tarball downloads', () => {
    fakeNpm(3);
    const pause = vi.fn();
    expect(publishedWorker('9.9.9', out, 31, pause).toString()).toBe(WORKER);
    expect(pause.mock.calls).toEqual([[30_000], [30_000], [30_000]]);
    expect(calls()).toBe(4);
  });

  it('stops after the last try and says how long it waited', () => {
    fakeNpm(1000);
    const pause = vi.fn();
    expect(() => publishedWorker('9.9.9', out, 31, pause)).toThrow(
      /Could not download @mjucius\/cozi-mcp@9\.9\.9 from npm after 31 tries over 15 minutes; not signing/,
    );
    expect(pause).toHaveBeenCalledTimes(30);
    expect(calls()).toBe(31);
  });

  it('refuses a worker.js that differs from npm at once, without retrying', () => {
    fakeNpm(0);
    writeFileSync(join(dir, 'bin', 'gh'), `#!/bin/sh\ntouch "${dir}/uploaded"\n`, { mode: 0o755 });
    writeFileSync(join(dir, 'package.json'), '{"version":"9.9.9"}');
    writeFileSync(join(dir, 'built.js'), `${WORKER}// changed\n`);
    const result = spawnSync(process.execPath, [resolve('scripts/release-sign-ci.mjs'), 'v9.9.9', 'built.js'], {
      cwd: dir,
      env: { ...process.env, WORKER_SIGNING_KEY: 'unused' },
      encoding: 'utf8',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/differs from npm's/);
    expect(calls()).toBe(1);
    expect(existsSync(join(dir, 'uploaded'))).toBe(false);
  });
});
