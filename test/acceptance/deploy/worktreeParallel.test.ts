import { expect, test } from 'bun:test';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { checked, checkedAsync, configured, project, root } from './worktreeTeardown.fixture';

test('configured worktrees persist settings and run independently', async () => {
  const dir = mkdtempSync(join(homedir(), 'beacon-parallel-'));
  const env = { ...process.env };
  for (const key of [
    'TEST_DATABASE_URL',
    'BEACON_TEST_DB',
    'COMPOSE_PROJECT_NAME',
    'COMPOSE_FILE',
    'BEACON_PG_PORT',
    'ADMIN_PORT',
    'DENY_PORT',
    'CUSTOM_PORT',
  ])
    delete env[key];
  const worktrees: string[] = [];
  const errors: unknown[] = [];
  let control: ReturnType<typeof project> | undefined;
  const docker = (cwd: string, ...args: string[]) =>
    checked(['docker', 'compose', ...args], cwd, env);
  const sql = (cwd: string, query: string) =>
    docker(cwd, 'exec', '-T', 'postgres', 'psql', '-U', 'beacon', '-Atc', query);
  try {
    for (let i = 0; i < 2; i++) {
      const primary = join(dir, String(i));
      mkdirSync(primary);
      checked(['git', 'init'], primary, env);
      const files = checked(['git', 'ls-files'], root).split('\n');
      for (const file of files) {
        mkdirSync(dirname(join(primary, file)), { recursive: true });
        copyFileSync(join(root, file), join(primary, file));
      }
      checked(['git', 'add', '.'], primary, env);
      checked(
        [
          'git',
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@example.invalid',
          'commit',
          '-m',
          'fixture',
        ],
        primary,
        env,
      );
      const setup = readFileSync(join(primary, '.xp/config.yml'), 'utf8')
        .match(/^worktree_setup:\s*([^#\n]+)/m)?.[1]
        ?.trim();
      expect(setup).toBe('./scripts/setup-worktree.sh');
      const before = checked(
        ['git', 'status', '--porcelain', '--untracked-files=all'],
        primary,
        env,
      );
      const refused = Bun.spawnSync([setup as string], { cwd: primary, env });
      expect(refused.exitCode).not.toBe(0);
      expect(existsSync(join(primary, '.env'))).toBe(false);
      expect(existsSync(join(primary, 'node_modules'))).toBe(false);
      expect(checked(['git', 'status', '--porcelain', '--untracked-files=all'], primary, env)).toBe(
        before,
      );
      const cwd = join(primary, 'same-card');
      checked(['git', 'worktree', 'add', '--detach', cwd], primary, env);
      worktrees.push(cwd);
      writeFileSync(join(cwd, '.env'), 'UNRELATED=kept');
      await checkedAsync([setup as string], cwd, env);
      const first = readFileSync(join(cwd, '.env'), 'utf8');
      expect(first).toStartWith('UNRELATED=kept\n');
      await checkedAsync([setup as string], cwd, env);
      expect(readFileSync(join(cwd, '.env'), 'utf8')).toBe(first);
      const name = JSON.parse(docker(cwd, 'config', '--format', 'json')).name;
      expect(name).toStartWith('beacon-');
      if (i === 0) {
        const sibling = join(primary, 'other-card');
        checked(['git', 'worktree', 'add', '--detach', sibling], primary, env);
        await checkedAsync([setup as string], sibling, env);
        expect(JSON.parse(docker(sibling, 'config', '--format', 'json')).name).not.toBe(name);
      }
      if (i === 0) {
        const overlay = join(dir, 'overlay.yml');
        writeFileSync(overlay, 'services:\n  postgres: {}\n');
        control = project(primary, overlay);
        control.start();
        control.docker(
          'compose',
          'exec',
          '-T',
          'postgres',
          'psql',
          '-U',
          'beacon',
          '-c',
          "create table sentinel (value text); insert into sentinel values ('primary')",
        );
      }
    }
    await Promise.all(
      worktrees.map((cwd) =>
        checkedAsync(['bun', 'test', './test/acceptance/http.acceptance.test.ts'], cwd, env),
      ),
    );
    const ids = worktrees.map((cwd) => docker(cwd, 'ps', '-q', 'postgres'));
    expect(new Set(ids).size).toBe(2);
    const ports = worktrees.map((cwd) => docker(cwd, 'port', 'postgres', '5432'));
    expect(new Set(ports).size).toBe(2);
    worktrees.forEach((cwd, i) => {
      sql(cwd, `create table sentinel (value text); insert into sentinel values ('${i}')`);
    });
    const browserResults = await Promise.allSettled(
      worktrees.map((cwd) => checkedAsync(['bun', 'run', 'test:e2e'], cwd, env)),
    );
    for (const result of browserResults) if (result.status === 'rejected') throw result.reason;
    worktrees.forEach((cwd, i) => {
      expect(sql(cwd, 'select value from sentinel')).toBe(String(i));
    });
    const first = worktrees[0] as string;
    const name = JSON.parse(docker(first, 'config', '--format', 'json')).name;
    checked(configured(first), first, env);
    expect(
      checked(
        ['docker', 'ps', '-aq', '--filter', 'label=com.docker.compose.project=' + name],
        first,
        env,
      ),
    ).toBe('');
    expect(
      checked(
        ['docker', 'network', 'ls', '-q', '--filter', 'label=com.docker.compose.project=' + name],
        first,
        env,
      ),
    ).toBe('');
    expect(docker(worktrees[1] as string, 'ps', '-q', 'postgres')).toBe(ids[1]);
    expect(sql(worktrees[1] as string, 'select value from sentinel')).toBe('1');
    expect(
      control?.docker(
        'compose',
        'exec',
        '-T',
        'postgres',
        'psql',
        '-U',
        'beacon',
        '-Atc',
        'select value from sentinel',
      ),
    ).toBe('primary');
  } catch (error) {
    errors.push(error);
  } finally {
    for (const cwd of worktrees) {
      try {
        checked(configured(cwd), cwd, env);
      } catch (error) {
        errors.push(error);
      }
    }
    try {
      control?.cleanup();
    } catch (error) {
      errors.push(error);
    }
    rmSync(dir, { recursive: true, force: true });
  }
  if (errors.length) throw new AggregateError(errors, 'parallel worktrees');
}, 360_000);
