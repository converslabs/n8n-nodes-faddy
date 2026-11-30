'use strict';

// The package in a real n8n (Docker image docker.n8n.io/n8nio/n8n:2.49.6) against a real Faddy
// (the automation stack, Phase 1 API):
//   AUTOMATION_API_PORT=8820 integrations/dev/automation-stack.sh up
//   FADDY_LIVE_URL=http://127.0.0.1:8820 npm run test:e2e
// n8n runs in a container with this folder mounted as a custom node package; it reaches Faddy at
// host.docker.internal, and Faddy delivers to n8n on 127.0.0.1 (WEBHOOKS_ALLOW_PRIVATE=1 on the stack).
// Ports: N8N_E2E_PORT (5688). The container and its data folder are removed at the end.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { BASE, Person, doc, sleep } = require('../live/faddy');

const IMAGE = 'docker.n8n.io/n8nio/n8n:2.49.6';
const PORT = Number(process.env.N8N_E2E_PORT || 5688);
const N8N = `http://127.0.0.1:${PORT}`;
const NAME = `faddy-n8n-e2e-${process.pid}`;
const PKG = path.resolve(__dirname, '../..');
const DATA = path.resolve(PKG, '../../.logs', `n8n-e2e-${process.pid}`);
const FADDY_FROM_DOCKER = BASE.replace('127.0.0.1', 'host.docker.internal').replace('localhost', 'host.docker.internal');
const OWNER = { email: 'owner@example.test', password: 'E2e-password-123', firstName: 'E2E', lastName: 'Owner' };
const WEBHOOK_ID = '0f7e3a5e-5c1e-4b39-9d7e-2b8a1c3d4e5f';

let cookie = '';
let person;
let key;
let formId;
let credential;
let workflow;

const SESSION = path.resolve(PKG, '../../.logs', 'n8n-e2e-session.json');
const reusedPerson = async () => {
  try {
    const saved = JSON.parse(fs.readFileSync(SESSION, 'utf8'));
    const p = new Person(saved.email);
    p.cookies = new Map(saved.cookies);
    if ((await p.call('GET', '/api/workspaces')).status === 200) return p;
  } catch {
    /* no saved session, or it expired */
  }
  const p = await new Person(`n8n-e2e-${Date.now().toString(36)}@example.test`).signIn();
  fs.writeFileSync(SESSION, JSON.stringify({ email: p.email, cookies: [...p.cookies] }));
  return p;
};

const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const startN8n = async (webhookUrl) => {
  docker(
    'run',
    '-d',
    '--name',
    NAME,
    '-p',
    `${PORT}:5678`,
    '-e',
    'N8N_DIAGNOSTICS_ENABLED=false',
    '-e',
    'N8N_PERSONALIZATION_ENABLED=false',
    '-e',
    'N8N_SECURE_COOKIE=false',
    '-e',
    `WEBHOOK_URL=${webhookUrl}`,
    '-e',
    'GENERIC_TIMEZONE=UTC',
    '-v',
    `${DATA}:/home/node/.n8n`,
    '-v',
    `${PKG}:/home/node/.n8n/custom/node_modules/n8n-nodes-faddy:ro`,
    IMAGE,
  );
  for (let i = 0; i < 120; i += 1) {
    const ok = await fetch(`${N8N}/healthz/readiness`).then(
      (r) => r.ok,
      () => false,
    );
    if (ok) return;
    await sleep(1000);
  }
  throw new Error(`n8n did not start: docker logs ${NAME}`);
};
const stopN8n = () => {
  try {
    docker('rm', '-f', NAME);
  } catch {
    /* not running */
  }
};

const n8n = async (method, p, body) => {
  const res = await fetch(`${N8N}${p}`, {
    method,
    headers: { cookie, 'browser-id': 'faddy-e2e', 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  for (const c of res.headers.getSetCookie()) if (c.startsWith('n8n-auth=')) cookie = c.split(';')[0];
  const text = await res.text();
  const json = text ? JSON.parse(text) : null;
  if (res.status >= 400) throw new Error(`${method} ${p} → ${res.status} ${text.slice(0, 300)}`);
  return json && 'data' in json ? json.data : json;
};

const faddyHooks = async () =>
  (await fetch(`${BASE}/api/v1/forms/${formId}/webhooks`, { headers: { Authorization: `Bearer ${key}` } }).then((r) => r.json())).items;

/** n8n activates and deactivates in the background: wait until Faddy's hooks match. */
const hooksWhen = async (pred, ms = 30000) => {
  const end = Date.now() + ms;
  let hooks = [];
  while (Date.now() < end) {
    hooks = await faddyHooks();
    if (pred(hooks)) return hooks;
    await sleep(500);
  }
  return hooks;
};

const submit = async (name) => {
  const res = await fetch(`${BASE}/api/v1/forms/${formId}/submissions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ answers: { g_name: name, g_email: `${name.toLowerCase()}@example.com`, g_plan: 'Pro' } }),
  });
  assert.equal(res.status, 201);
};

const executions = async () => {
  const data = await n8n('GET', `/rest/executions?filter=${encodeURIComponent(JSON.stringify({ workflowId: workflow.id }))}`);
  return data.results || data;
};

/** Wait for an execution whose saved data contains `text`. */
const executionWith = async (text, ms = 40000, mode) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    for (const e of await executions()) {
      if (mode && e.mode !== mode) continue;
      const full = await n8n('GET', `/rest/executions/${e.id}`);
      if (JSON.stringify(full).includes(text)) return full;
    }
    await sleep(1000);
  }
  throw new Error(`no n8n execution with ${text}`);
};

before(async () => {
  const health = await fetch(`${BASE}/api/health`).catch(() => null);
  if (!health || !health.ok) throw new Error(`No Faddy at ${BASE}. Start it: integrations/dev/automation-stack.sh up`);
  fs.rmSync(DATA, { recursive: true, force: true });
  fs.mkdirSync(DATA, { recursive: true });
  stopN8n();
  await startN8n(`http://127.0.0.1:${PORT}/`);
  await n8n('POST', '/rest/owner/setup', OWNER);
  // One Faddy account for every run, its session kept in .logs: the stack limits sign-in codes per IP
  // per hour (ip_sends_per_hour), and repeated runs would otherwise hit it.
  person = await reusedPerson();
  formId = await person.publishedForm(doc(`n8n e2e ${Date.now().toString(36)}`));
  key = await person.apiKey(['forms:read', 'submissions:read', 'submissions:write', 'webhooks:write'], `n8n e2e ${Date.now().toString(36)}`);
});

after(async () => {
  // Keys are per person (at most 20): revoke this run's, so the reused account never runs out.
  if (person) {
    const list = await person.call('GET', '/api/auth/me/api-keys');
    const items = Array.isArray(list.data) ? list.data : (list.data && list.data.items) || [];
    for (const k of items) if (String(k.name || '').startsWith('n8n e2e') && !k.revoked_at) await person.call('DELETE', `/api/auth/me/api-keys/${k.id}`);
  }
  stopN8n();
  fs.rmSync(DATA, { recursive: true, force: true });
});

test('the package loads in n8n; the credential test passes, and fails for a Base URL that is not Faddy', async () => {
  // The node catalogue is large (about 18 MB) and fills in after readiness: look for our two names, for up to 10 s.
  let types = '';
  for (let i = 0; i < 20 && !(types.includes('"name":"CUSTOM.faddy"') && types.includes('"name":"CUSTOM.faddyTrigger"')); i += 1) {
    if (i) await sleep(500);
    types = await fetch(`${N8N}/types/nodes.json`, { headers: { cookie, 'browser-id': 'faddy-e2e' } }).then(
      (r) => r.text(),
      () => '',
    );
  }
  assert.ok(types.includes('"name":"CUSTOM.faddy"') && types.includes('"name":"CUSTOM.faddyTrigger"'), 'both nodes are loaded');
  credential = await n8n('POST', '/rest/credentials', { name: 'Faddy e2e', type: 'faddyApi', data: { apiKey: key, baseUrl: FADDY_FROM_DOCKER } });
  const ok = await n8n('POST', '/rest/credentials/test', {
    credentials: { id: credential.id, name: credential.name, type: 'faddyApi', data: { apiKey: key, baseUrl: FADDY_FROM_DOCKER } },
  });
  assert.equal(ok.status, 'OK');
  const bad = await n8n('POST', '/rest/credentials/test', {
    credentials: { id: credential.id, name: credential.name, type: 'faddyApi', data: { apiKey: key, baseUrl: 'https://evil.example.com' } },
  });
  assert.equal(bad.status, 'Error');
});

test('activate: one hook at n8n’s URL; a real delivery runs the workflow; a forged one gets 401', async () => {
  workflow = await n8n('POST', '/rest/workflows', {
    name: 'Faddy e2e',
    active: false,
    settings: { saveManualExecutions: true },
    connections: {},
    nodes: [
      {
        id: 'n1',
        name: 'Faddy Trigger',
        type: 'CUSTOM.faddyTrigger',
        typeVersion: 1,
        position: [0, 0],
        webhookId: WEBHOOK_ID,
        parameters: { formId: { __rl: true, mode: 'id', value: formId }, event: 'submission.created' },
        credentials: { faddyApi: { id: credential.id, name: credential.name } },
      },
    ],
  });
  await n8n('POST', `/rest/workflows/${workflow.id}/activate`, { versionId: workflow.versionId });
  const hooks = await hooksWhen((h) => h.length > 0);
  assert.deepEqual(
    hooks.map((h) => [h.url, h.events, h.status]),
    [[`http://127.0.0.1:${PORT}/webhook/${WEBHOOK_ID}/webhook`, ['submission.created'], 'active']],
  );

  await submit('Jane');
  const run = await executionWith('jane@example.com');
  assert.ok(JSON.stringify(run).includes('delivery_id'));

  const before = (await executions()).length;
  const forged = await fetch(`http://127.0.0.1:${PORT}/webhook/${WEBHOOK_ID}/webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ event: 'submission.created', form: { id: formId }, submission: { id: 'x', fields: [{ id: 'g_name', value: 'Mallory' }] } }),
  });
  assert.equal(forged.status, 401);
  await sleep(1500);
  assert.equal((await executions()).length, before, 'nothing started');
});

test('restart: n8n keeps the same hook (it makes no webhook calls on start), and deliveries still run the workflow', async () => {
  const [hookBefore] = await faddyHooks();
  docker('restart', NAME);
  for (let i = 0; i < 120; i += 1) {
    if (
      await fetch(`${N8N}/healthz/readiness`).then(
        (r) => r.ok,
        () => false,
      )
    )
      break;
    await sleep(1000);
  }
  await n8n('POST', '/rest/login', { emailOrLdapLoginId: OWNER.email, password: OWNER.password });
  await sleep(2000);
  const hooks = await faddyHooks();
  assert.deepEqual(
    hooks.map((h) => h.id),
    [hookBefore.id],
  );
  await submit('Kim');
  await executionWith('kim@example.com');
});

test('Listen for test event: a test hook is made, a real delivery reaches it (the secret is there in test mode), then it is removed', async () => {
  await n8n('POST', `/rest/workflows/${workflow.id}/run`, {
    workflowData: workflow,
    triggerToStartFrom: { name: 'Faddy Trigger' },
  });
  let hooks = [];
  for (let i = 0; i < 20; i += 1) {
    hooks = await faddyHooks();
    if (hooks.some((h) => h.url.includes('/webhook-test/'))) break;
    await sleep(500);
  }
  const testHook = hooks.find((h) => h.url.includes('/webhook-test/'));
  assert.ok(testHook, 'a test hook was made');
  await submit('Lee');
  // The production hook runs the workflow too; the test hook's run is the manual one.
  const manual = await executionWith('lee@example.com', 40000, 'manual');
  assert.equal(manual.mode, 'manual');
  for (let i = 0; i < 20; i += 1) {
    hooks = await faddyHooks();
    if (!hooks.some((h) => h.url.includes('/webhook-test/'))) break;
    await sleep(500);
  }
  assert.ok(!hooks.some((h) => h.url.includes('/webhook-test/')), 'the test hook is removed after the test');
  assert.equal(hooks.length, 1, 'the production hook stays');
});

test('deactivate removes the hook; after WEBHOOK_URL changes, reactivating leaves no hook at the old address', async () => {
  await n8n('POST', `/rest/workflows/${workflow.id}/deactivate`, {});
  assert.deepEqual(await hooksWhen((h) => h.length === 0), []);
  let wf = await n8n('GET', `/rest/workflows/${workflow.id}`);
  await n8n('POST', `/rest/workflows/${workflow.id}/activate`, { versionId: wf.versionId });
  assert.equal((await hooksWhen((h) => h.length === 1))[0].url, `http://127.0.0.1:${PORT}/webhook/${WEBHOOK_ID}/webhook`);

  // n8n moves: same data, another public address. n8n 2.49 makes no webhook calls when it
  // starts (it only re-registers its routes), so the hook still names the old address...
  stopN8n();
  await startN8n(`http://localhost:${PORT}/`);
  await n8n('POST', '/rest/login', { emailOrLdapLoginId: OWNER.email, password: OWNER.password });
  await sleep(3000);
  assert.equal((await faddyHooks())[0].url, `http://127.0.0.1:${PORT}/webhook/${WEBHOOK_ID}/webhook`, 'n8n did not touch hooks on start');
  // ...until the workflow is deactivated and activated again (the README says so): then only the new address remains.
  await n8n('POST', `/rest/workflows/${workflow.id}/deactivate`, {});
  wf = await n8n('GET', `/rest/workflows/${workflow.id}`);
  await n8n('POST', `/rest/workflows/${workflow.id}/activate`, { versionId: wf.versionId });
  const hooks = await hooksWhen((h) => h.length === 1 && h[0].url.startsWith('http://localhost'));
  assert.deepEqual(
    hooks.map((h) => h.url),
    [`http://localhost:${PORT}/webhook/${WEBHOOK_ID}/webhook`],
  );
  await submit('Max');
  await executionWith('max@example.com');
});
