import { describe, expect, test } from 'bun:test';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { redactUrl } from './ensure-test-db';

const source = join(import.meta.dir, '../..');

async function checkout(root: string, settings: Record<string, string> = {}, symlink = false) {
  const home = mkdtempSync(join(homedir(), 'beacon-preload-'));
  const directory = mkdtempSync(join(root, 'beacon-preload-'));
  try {
    if (settings.LINKED) {
      const primary = join(home, 'primary');
      mkdirSync(primary);
      for (const args of [
        ['init', primary],
        [
          '-C',
          primary,
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.com',
          'commit',
          '--allow-empty',
          '-m',
          'fixture',
        ],
        ['-C', primary, 'worktree', 'add', '--detach', directory],
      ]) {
        const result = Bun.spawnSync(['git', ...args]);
        if (result.exitCode) throw new Error(result.stderr.toString());
      }
    }
    mkdirSync(join(directory, 'test/setup'), { recursive: true });
    copyFileSync(
      join(source, 'test/setup/ensure-test-db.ts'),
      join(directory, 'test/setup/ensure-test-db.ts'),
    );
    copyFileSync(join(source, 'bunfig.toml'), join(directory, 'bunfig.toml'));
    symlinkSync(join(source, 'node_modules'), join(directory, 'node_modules'));
    writeFileSync(
      join(directory, 'smoke.test.ts'),
      `import { test, expect } from 'bun:test';
      test('starts', () => { expect(true).toBe(true); console.log('DATABASE=' + process.env.TEST_DATABASE_URL); });`,
    );
    const marker = join(home, 'docker-called');
    writeFileSync(
      join(home, 'docker'),
      '#!/bin/sh\nif [ "$DOCKER_FAIL" = yes ]; then exit 1; fi\nif [ "$2" = port ]; then echo "[::]:${DISCOVERED_PORT:-45678}"; exit 0; fi\nprintf "%s\\n" "$@" >> "$DOCKER_MARKER"\n',
      {
        mode: 0o755,
      },
    );
    const env = { ...process.env };
    delete env.TEST_DATABASE_URL;
    delete env.BEACON_TEST_DB;
    const alias = join(home, 'checkout');
    if (symlink) symlinkSync(directory, alias);
    const child = Bun.spawn([process.execPath, 'test', './smoke.test.ts'], {
      cwd: symlink ? alias : directory,
      env: {
        ...env,
        BEACON_PG_PORT: '5547',
        PATH: `${home}:${env.PATH}`,
        DOCKER_MARKER: marker,
        ...settings,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return {
      code,
      output: stdout + stderr,
      docker: existsSync(marker) ? readFileSync(marker, 'utf8') : '',
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
}

describe('preload through bun test', () => {
  for (const root of new Set([tmpdir(), '/tmp'])) {
    for (const alias of [false, true]) {
      test(`refuses bootstrap in ${root}, symlink=${alias}`, async () => {
        const result = await checkout(root, {}, alias);
        expect(result.docker).toBe('');
        expect(result.code).not.toBe(0);
        expect(result.output).toContain('TEST_DATABASE_URL');
        expect(result.output).toContain('BEACON_TEST_DB=off');
      });
    }
  }
  test('off stays DB-free in a temporary checkout', async () => {
    const result = await checkout(tmpdir(), { BEACON_TEST_DB: 'off' });
    expect(result.code).toBe(0);
    expect(result.docker).toBe('');
    expect(result.output).toContain('DATABASE=undefined');
  });
  // Port 99999 fails at postgres.js construction; port 1 fails on the awaited query.
  for (const [off, port] of [
    ['', '99999'],
    ['off', '1'],
  ]) {
    test(`explicit URL on port ${port} probes even with off=${off}`, async () => {
      const result = await checkout(tmpdir(), {
        TEST_DATABASE_URL: `postgres://u:p@127.0.0.1:${port}/db`,
        BEACON_TEST_DB: off,
      });
      expect(result.code).not.toBe(0);
      expect(result.output).toContain('is set but its Postgres is unreachable');
      expect(result.docker).toBe('');
    });
  }
  test('linked checkout resolves a fresh endpoint each run', async () => {
    for (const port of ['45679', '45680']) {
      const result = await checkout(homedir(), { LINKED: 'yes', DISCOVERED_PORT: port });
      expect(result.code).toBe(0);
      expect(result.output).toContain('localhost:' + port + '/beacon');
    }
  });
  for (const settings of [{ DOCKER_FAIL: 'yes' }, { DISCOVERED_PORT: 'invalid' }]) {
    test('linked checkout refuses failed bootstrap ' + JSON.stringify(settings), async () => {
      const result = await checkout(homedir(), { LINKED: 'yes', ...settings });
      expect(result.code).not.toBe(0);
      expect(result.output).not.toContain('DATABASE=postgres');
    });
  }
  test('ordinary checkout and temporary-prefix sibling bootstrap', async () => {
    const root = mkdtempSync(join(homedir(), 'beacon-roots-'));
    try {
      const temporary = join(root, 'scratch');
      const sibling = join(root, 'scratch-sibling');
      mkdirSync(temporary);
      mkdirSync(sibling);
      for (const location of [root, sibling]) {
        const result = await checkout(location, { TMPDIR: temporary });
        expect(result.code).toBe(0);
        expect(result.docker).toBe('compose\nup\n-d\n--wait\n--wait-timeout\n60\n');
        expect(result.output).toContain('DATABASE=postgres://beacon:beacon@localhost:45678/beacon');
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('redactUrl (credential scrubbing for CI logs)', () => {
  test('strips user:password userinfo from a well-formed URL', () => {
    const redacted = redactUrl('postgres://beacon:s3cret@localhost:5544/beacon');
    expect(redacted).not.toContain('s3cret');
    expect(redacted).not.toContain('beacon:');
    expect(redacted).toBe('postgres://localhost:5544/beacon');
  });

  test('strips a password-only userinfo', () => {
    expect(redactUrl('postgres://:s3cret@localhost:5544/beacon')).not.toContain('s3cret');
  });

  test('falls back to a constant (never echoes) on an unparseable URL', () => {
    // Out-of-range port: WHATWG URL throws, so we must not risk echoing the input.
    expect(redactUrl('postgres://u:s3cret@127.0.0.1:99999/db')).toBe('<unparseable-url>');
  });
});
