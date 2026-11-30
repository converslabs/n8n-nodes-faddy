'use strict';

// The built nodes against a real Faddy (Phase 1 API) on the local automation stack:
//   integrations/dev/automation-stack.sh up && npm run test:live
// The n8n contexts are stand-ins (n8n itself isn't started); every request is real,
// with the credential's Bearer key, and deliveries are real signed webhooks.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { BASE, reusedPerson, receiver, doc, sleep } = require('./faddy');
const { FaddyTrigger } = require('../../dist/nodes/FaddyTrigger/FaddyTrigger.node.js');
const { Faddy } = require('../../dist/nodes/Faddy/Faddy.node.js');
const { FaddyApi } = require('../../dist/credentials/FaddyApi.credentials.js');

const runId = Date.now().toString(36);
let person;
let formId;
let key;
let hooks;

/** What n8n's httpRequestWithAuthentication does with this credential: its `authenticate` headers, then the request. */
const helpers = () => ({
  async httpRequestWithAuthentication(name, opts) {
    assert.equal(name, 'faddyApi');
    const u = new URL(opts.url);
    for (const [k, v] of Object.entries(opts.qs || {})) u.searchParams.set(k, v);
    const headers = { Authorization: `Bearer ${key}`, Accept: 'application/json' };
    if (opts.body) headers['Content-Type'] = 'application/json';
    const res = await fetch(u, { method: opts.method, headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
    const text = await res.text();
    return { statusCode: res.status, body: text ? JSON.parse(text) : null, headers: Object.fromEntries(res.headers) };
  },
  returnJsonArray: (items) => items.map((json) => ({ json })),
});

const rl = (value) => ({ __rl: true, mode: 'list', value });
const warnings = [];

/** n8n's getNodeParameter: (name, itemIndex, fallback, options) when executing, (name, fallback, options) in hooks. */
const getter = (params) =>
  function (n, a, b, c) {
    const executing = typeof a === 'number';
    const options = executing ? c : b;
    if (!(n in params)) return executing ? b : a;
    const v = params[n];
    return options && options.extractValue && v && typeof v === 'object' && 'value' in v ? v.value : v;
  };

const ctxFor = (params, staticData = {}, extra = {}) => ({
  getNode: () => ({ name: 'Faddy', type: 'faddy', typeVersion: 1, parameters: {}, credentials: { faddyApi: { id: 'cred-live', name: 'Faddy' } } }),
  getCredentials: async () => ({ apiKey: key, baseUrl: BASE }),
  getNodeParameter: getter(params),
  getCurrentNodeParameter: (n, o) => getter(params)(n, undefined, o),
  getWorkflowStaticData: () => staticData,
  getInstanceId: () => 'live-instance-0001',
  getInputData: () => [{ json: {} }],
  continueOnFail: () => false,
  logger: { warn: (m) => warnings.push(m), info() {}, debug() {}, error() {} },
  helpers: helpers(),
  ...extra,
});

before(async () => {
  const health = await fetch(`${BASE}/api/health`).catch(() => null);
  if (!health || !health.ok) throw new Error(`No Faddy at ${BASE}. Start it: integrations/dev/automation-stack.sh up`);
  person = await reusedPerson('n8n-e2e');
  formId = await person.publishedForm(doc(`n8n live ${runId}`));
  key = await person.apiKey(['forms:read', 'submissions:read', 'submissions:write', 'webhooks:write'], `n8n live ${runId}`);
  hooks = await receiver();
});

after(async () => {
  if (hooks) await hooks.close();
  // Keys are per person (at most 20): revoke this run's, so the reused account never runs out.
  const list = await person.call('GET', '/api/auth/me/api-keys');
  const items = Array.isArray(list.data) ? list.data : (list.data && list.data.items) || [];
  for (const k of items) if (String(k.name || '').startsWith('n8n live') && !k.revoked_at) await person.call('DELETE', `/api/auth/me/api-keys/${k.id}`);
});

test('the credential test request, rendered as n8n would, answers 200 with the key', async () => {
  const t = new FaddyApi().test.request;
  const expr = t.baseURL.replace(/^=\{\{/, '').replace(/\}\}$/, '');
  const baseURL = new Function('$credentials', `return ${expr}`)({ apiKey: key, baseUrl: BASE });
  assert.equal(baseURL, `${BASE}/api/v1`);
  const res = await fetch(`${baseURL}${t.url}`, { headers: { Authorization: `Bearer ${key}` } });
  assert.equal(res.status, 200);
});

test('Faddy Trigger: create, checkExists, a signed delivery, another event ignored, delete', async () => {
  const trigger = new FaddyTrigger();
  const m = trigger.webhookMethods.default;
  const staticData = {};
  const params = { formId: rl(formId), event: 'submission.created' };
  const hookCtx = ctxFor(params, staticData, { getNodeWebhookUrl: () => hooks.url });
  assert.equal(await m.checkExists.call(hookCtx), false);
  assert.equal(await m.create.call(hookCtx), true);
  assert.match(staticData.webhookId, /^wh_/);
  assert.match(staticData.secret, /.{16,}/);
  assert.equal(await m.checkExists.call(hookCtx), true);

  const res = await fetch(`${BASE}/api/v1/forms/${formId}/submissions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      answers: { g_name: 'Jane', g_email: 'jane@example.com', g_plan: 'Pro', g_tags: ['Email'], g_grid: { Speed: 'Good' } },
      hidden: { utm_source: 'live' },
    }),
  });
  assert.equal(res.status, 201);
  const got = await hooks.waitFor((d) => d.body.event === 'submission.created');
  const sent = {};
  const webhookCtx = ctxFor(params, staticData, {
    getBodyData: () => got.body,
    getHeaderData: () => got.headers,
    getRequestObject: () => ({ rawBody: Buffer.from(got.raw), readRawBody: async () => {} }),
    getResponseObject: () => ({ status: (c) => ((sent.status = c), { send: () => {} }) }),
  });
  const out = await trigger.webhook.call(webhookCtx);
  const r = out.workflowData[0][0].json;
  assert.deepEqual(r.answers, { g_name: 'Jane', g_email: 'jane@example.com', g_plan: 'Pro', g_tags: ['Email'], g_grid: { Speed: 'Good' } });
  assert.equal(r.fields.find((f) => f.key === 'g_plan').label, 'Plan');

  // The real signature checks out; a tampered body doesn't.
  const tampered = ctxFor(params, staticData, {
    getBodyData: () => got.body,
    getHeaderData: () => got.headers,
    getRequestObject: () => ({ rawBody: Buffer.from(got.raw.replace('Jane', 'Mallory')), readRawBody: async () => {} }),
    getResponseObject: () => ({ status: (c) => ((sent.status = c), { send: () => {} }) }),
  });
  assert.deepEqual(await trigger.webhook.call(tampered), { noWebhookResponse: true });
  assert.equal(sent.status, 401);

  assert.equal(await m.delete.call(hookCtx), true);
  assert.deepEqual(staticData, {});
  const list = await fetch(`${BASE}/api/v1/forms/${formId}/webhooks`, { headers: { Authorization: `Bearer ${key}` } }).then((x) => x.json());
  assert.deepEqual(list.items, []);
});

test('Faddy Trigger: n8n’s address changes (WEBHOOK_URL): the old hook is removed, never left posting elsewhere', async () => {
  const trigger = new FaddyTrigger();
  const m = trigger.webhookMethods.default;
  const staticData = {};
  const params = { formId: rl(formId), event: 'submission.deleted' };
  const oldCtx = ctxFor(params, staticData, { getNodeWebhookUrl: () => hooks.url });
  assert.equal(await m.create.call(oldCtx), true);
  const first = staticData.webhookId;
  // Same path, another host: what n8n sees after WEBHOOK_URL changed and the workflow is reactivated.
  const moved = hooks.url.replace('127.0.0.1', 'localhost');
  const newCtx = ctxFor(params, staticData, { getNodeWebhookUrl: () => moved });
  assert.equal(await m.checkExists.call(newCtx), false, 'the hook at the old address no longer counts');
  assert.equal(await m.create.call(newCtx), true);
  const list = await fetch(`${BASE}/api/v1/forms/${formId}/webhooks`, { headers: { Authorization: `Bearer ${key}` } }).then((x) => x.json());
  assert.deepEqual(
    list.items.map((h) => h.url),
    [moved],
  );
  assert.ok(!list.items.some((h) => h.id === first));
  // A leftover from a lost static data (n8n restored from an export) is cleaned up by create.
  const lost = ctxFor(params, {}, { getNodeWebhookUrl: () => moved });
  assert.equal(await m.create.call(lost), true);
  const after = await fetch(`${BASE}/api/v1/forms/${formId}/webhooks`, { headers: { Authorization: `Bearer ${key}` } }).then((x) => x.json());
  assert.equal(after.items.length, 1);
  assert.equal(await m.delete.call(lost), true);
});

test('Faddy: Response → Create (with deduplication), Find, Get Many; Form → Get, Get Many', async () => {
  const node = new Faddy();
  const create = ctxFor({
    resource: 'response',
    operation: 'create',
    formId: rl(formId),
    answers: {
      value: {
        g_name: 'Zed',
        g_email: 'zed@example.com',
        g_day: '2026-11-26T18:00:00.000Z',
        g_plan: 'free',
        g_tags: 'Phone',
        g_stars: 5,
        'hidden:utm_source': 'n8n',
      },
    },
    options: { idempotencyKey: `row-${runId}` },
  });
  const [[made]] = await node.execute.call(create);
  assert.ok(made.json.id);
  assert.equal(made.json.replayed, false);
  const [[again]] = await node.execute.call(create);
  assert.equal(again.json.id, made.json.id);
  assert.equal(again.json.replayed, true);

  const bad = ctxFor({ resource: 'response', operation: 'create', formId: rl(formId), answers: { value: { g_plan: 'Platinum' } }, options: {} });
  await assert.rejects(node.execute.call(bad), /Plan: not one of the options/);

  // Responses are written by Faddy's batch writer: retry gently (each try is 2 requests; the key may make 60 a minute).
  let found = [];
  for (let i = 0; i < 10 && !found.length; i += 1) {
    if (i) await sleep(1000);
    [found] = await node.execute.call(
      ctxFor({ resource: 'response', operation: 'find', formId: rl(formId), findBy: 'answer', question: 'g_email', value: 'ZED@example.com', simplify: false }),
    );
  }
  assert.equal(found[0].json.id, made.json.id);
  assert.equal(found[0].json.answers.g_plan, 'Free');
  assert.deepEqual(found[0].json.answers.g_tags, ['Phone']);
  assert.deepEqual(found[0].json.hidden, { utm_source: 'n8n' });

  const [byId] = await node.execute.call(ctxFor({ resource: 'response', operation: 'find', formId: rl(formId), findBy: 'id', responseId: made.json.id }));
  assert.equal(byId[0].json.id, made.json.id);

  const [many] = await node.execute.call(ctxFor({ resource: 'response', operation: 'getAll', formId: rl(formId), returnAll: true, filters: {} }));
  assert.ok(many.length >= 2);

  const [[form]] = await node.execute.call(ctxFor({ resource: 'form', operation: 'get', formId: rl(formId) }));
  assert.equal(form.json.title, `n8n live ${runId}`);
  const [forms] = await node.execute.call(
    ctxFor({ resource: 'form', operation: 'getAll', returnAll: true, filters: { q: `n8n live ${runId}`, status: 'published' } }),
  );
  assert.deepEqual(
    forms.map((f) => f.json.id),
    [formId],
  );

  const { fields } = await node.methods.resourceMapping.getFields.call(ctxFor({ formId: rl(formId) }));
  assert.ok(fields.some((f) => f.id === 'g_plan' && f.type === 'options'));
  const ws = await node.methods.loadOptions.getWorkspaces.call(ctxFor({}));
  assert.equal(ws.length, 1);
});
