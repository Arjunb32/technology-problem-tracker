// Pass a baseline Wrangler dry-run bundle and one or two candidates.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { loadWorker } from './lib/worker-package.mjs';

const bundles = process.argv.slice(2);
assert.ok([2, 3].includes(bundles.length), 'Pass two or three Worker bundle paths.');
const fixture = JSON.parse(
  await readFile(new URL('../apps/api/src/demo-state.json', import.meta.url), 'utf8'),
);
const sql = await readFile(
  new URL('../supabase/migrations/001_tracker.sql', import.meta.url),
  'utf8',
);
const users = ['10000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000002'];
const env = {
  SUPABASE_URL: 'https://fixture.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'local-fixture',
  ALLOWED_ORIGINS: 'https://site.example',
  API_PUBLIC_URL: 'https://api.example',
  APP_ENV: 'production',
};
const queries = [
  ['Dock Ethernet', 'Networking'],
  ['Thermal fan', 'Computers'],
  ['Render driver', 'Software'],
  ['xqznoop', 'Networking'],
];
const input = {
  revisionId: 'rev-0',
  outcome: 'Worked',
  setup: 'T14 / Windows 11 / Ethernet driver 10.63',
  evidence: 'Three simulated resume cycles completed.',
};

async function seed(db) {
  await db.exec(
    `CREATE ROLE anon;
     CREATE ROLE authenticated;
     CREATE ROLE service_role BYPASSRLS;
     CREATE SCHEMA auth;
     CREATE SCHEMA storage;
     CREATE SCHEMA extensions;
     CREATE TABLE auth.users (id uuid PRIMARY KEY);
     CREATE TABLE storage.buckets (
       id text PRIMARY KEY, name text NOT NULL, public boolean DEFAULT false,
       file_size_limit bigint, allowed_mime_types text[]
     );`,
  );
  await db.exec(sql);
  for (const id of users) await db.query('INSERT INTO auth.users VALUES ($1)', [id]);
  const profiles = users.map((id, i) => ({ ...fixture.profiles[i], id }));
  const problems = [],
    solutions = [],
    revisions = [],
    participation = [];
  for (let i = 0; i < 96; i++) {
    const [topic, category] = queries[i % 3];
    const problem = {
      ...fixture.problems[0],
      id: 'problem-' + i,
      authorId: users[0],
      category,
      title: topic + ' case ' + i,
      description: 'Reproduced after resume.',
      tags: [],
      setup: input.setup,
      status: 'Reported',
      demo: false,
    };
    problems.push(problem);
    participation.push({
      ...fixture.participation[0],
      id: 'affected-' + i,
      userId: users[0],
      problemId: problem.id,
      setup: input.setup,
    });
    if (i % 2 === 0) {
      const solution = {
        ...fixture.solutions[0],
        id: 'solution-' + i,
        authorId: users[1],
        problemId: problem.id,
        demo: false,
      };
      solutions.push(solution);
      revisions.push({
        ...fixture.revisions[0],
        id: 'rev-' + i,
        solutionId: solution.id,
        supportedSetup: input.setup,
      });
    }
  }
  const changes = Object.fromEntries(
    Object.entries({ profiles, problems, solutions, revisions, participation }).map(
      ([k, upsert]) => [k, { upsert, remove: [] }],
    ),
  );
  const { rows } = await db.query('SELECT tracker_commit(0,$1::jsonb) AS saved', [
    JSON.stringify(changes),
  ]);
  assert.equal(rows[0].saved, true);
}

// Only the HTTP transport and identity provider are replaced. Search, snapshot and commit run the migration SQL.
function transport(db) {
  return async (url, init) => {
    const request = new Request(url, init),
      endpoint = new URL(request.url);
    assert.equal(endpoint.origin, env.SUPABASE_URL);
    if (endpoint.pathname === '/auth/v1/user') {
      assert.equal(request.headers.get('authorization'), 'Bearer bench-user');
      return Response.json({ id: users[0], user_metadata: { full_name: 'Benchmark technician' } });
    }
    if (endpoint.pathname === '/rest/v1/profiles') {
      assert.equal(endpoint.searchParams.get('id'), 'eq.' + users[0]);
      return Response.json(
        (await db.query('SELECT payload FROM profiles WHERE id=$1', [users[0]])).rows,
      );
    }
    const body = await request.json();
    let result;
    switch (endpoint.pathname) {
      case '/rest/v1/rpc/tracker_feed':
        result = await db.query('SELECT tracker_feed($1,$2,$3,$4,$5) AS value', [
          body.p_sort,
          body.p_category,
          body.p_query,
          body.p_viewer,
          body.p_offset,
        ]);
        break;
      case '/rest/v1/rpc/tracker_snapshot':
        result = await db.query('SELECT tracker_snapshot($1) AS value', [body.p_problem_id]);
        break;
      case '/rest/v1/rpc/tracker_commit':
        result = await db.query('SELECT tracker_commit($1,$2::jsonb) AS value', [
          body.p_expected,
          JSON.stringify(body.p_changes),
        ]);
        break;
      default:
        assert.fail(endpoint.pathname);
    }
    return Response.json(result.rows[0].value);
  };
}

async function measure(worker, db, operation) {
  const save = operation === queries.length;
  const [q, category] = queries[operation] ?? [];
  const path = save
    ? '/solutions/solution-0/tests'
    : '/problems?' + new URLSearchParams({ q, category, sort: 'new' });
  const request = new Request(
    env.API_PUBLIC_URL + '/api/v1' + path,
    save
      ? {
          method: 'PUT',
          headers: { Authorization: 'Bearer bench-user', 'Content-Type': 'application/json' },
          body: JSON.stringify(input),
        }
      : {},
  );
  const start = performance.now();
  const response = await worker.fetch(request, env);
  const body = await response.json();
  const milliseconds = performance.now() - start;
  assert.equal(response.status, 200, JSON.stringify(body));
  if (save) {
    assert.equal(body.currentRevision.tests.length, 1);
    const { rows } = await db.query('SELECT payload FROM tests');
    assert.equal(rows.length, 1);
    const saved = rows[0].payload;
    for (const [key, value] of Object.entries({ ...input, userId: users[0] }))
      assert.equal(saved[key], value);
    // Restore a first insert for the next sample. The timed request has already committed.
    await db.exec(
      'BEGIN; DELETE FROM tests; DELETE FROM limits; UPDATE tracker_version SET version=1; COMMIT;',
    );
  } else {
    const expected = operation === 3 ? 0 : 32;
    assert.equal(body.total, expected);
    assert.equal(body.items.length, expected);
    assert.ok(body.items.every((item) => item.category === category && item.title.startsWith(q)));
  }
  return milliseconds;
}

const median = (values) => {
  const a = values.toSorted((x, y) => x - y),
    m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
};
const db = await PGlite.create({ extensions: { pg_trgm } });
const originalFetch = globalThis.fetch;
try {
  await seed(db);
  globalThis.fetch = transport(db);
  const workers = await Promise.all(bundles.map((file) => loadWorker(resolve(file))));
  const names = [...queries.map(([q]) => q), 'first result save'];
  const samples = names.map(() => workers.map(() => []));
  const orders =
    workers.length === 2
      ? [
          [0, 1],
          [1, 0],
        ]
      : [
          [0, 1, 2],
          [2, 1, 0],
          [1, 2, 0],
          [0, 2, 1],
          [2, 0, 1],
          [1, 0, 2],
        ];
  const warmups = 6;
  for (let round = 0; round < warmups + 36; round++) {
    const order = orders[round % orders.length];
    for (let step = 0; step < names.length; step++) {
      const op = (step + round) % names.length;
      for (const side of order) {
        const ms = await measure(workers[side], db, op);
        if (round >= warmups) samples[op][side].push(ms);
      }
    }
  }
  for (const [i, name] of names.entries()) {
    const [baseline, ...candidates] = samples[i];
    const changes = candidates.map((candidate) => {
      const differences = candidate
        .map((value, round) => value - baseline[round])
        .sort((a, b) => a - b);
      // Two-sided sign interval for the paired median, n=36 (coverage above 95%).
      return { median: median(differences), interval: [differences[11], differences[24]] };
    });
    console.log(
      JSON.stringify({
        name,
        unit: 'ms',
        runs: baseline.length,
        medians: samples[i].map(median),
        changes,
        samples: samples[i],
      }),
    );
  }
} finally {
  globalThis.fetch = originalFetch;
  await db.close();
}
