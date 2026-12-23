import { expect, test } from 'bun:test';

const workflow = Bun.YAML.parse(await Bun.file('.github/workflows/ci.yml').text()) as {
  jobs: Record<string, { if: string; needs: string[]; steps: { run: string }[] }>;
};
const aggregate = workflow.jobs.test;
const shards = [
  'test-general',
  'test-container-outbound',
  'test-container-health',
  'test-container-rest',
];

test('required test check runs after every shard, including unsuccessful dependencies', () => {
  expect(aggregate.if).toBe('always()');
  expect(aggregate.needs).toEqual(shards);
});

test('shipped aggregate command rejects failed, cancelled, skipped and missing results', () => {
  const command = aggregate.steps[0].run;
  const run = (results: object) =>
    Bun.spawnSync(['node', '-e', command], {
      env: { ...process.env, SHARD_RESULTS: JSON.stringify(results) },
    }).exitCode;
  const success = Object.fromEntries(shards.map((name) => [name, { result: 'success' }]));
  expect(run(success)).toBe(0);
  for (const shard of shards) {
    for (const result of ['failure', 'cancelled', 'skipped', undefined]) {
      expect(run({ ...success, [shard]: { result } })).not.toBe(0);
    }
    const missing = { ...success };
    delete missing[shard];
    expect(run(missing)).not.toBe(0);
  }
  expect(run({})).not.toBe(0);
});
