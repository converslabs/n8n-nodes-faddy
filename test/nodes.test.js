'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { FaddyTrigger, Faddy, hookCtx, webhookCtx, execCtx, KEY } = require('./helpers');
const { sign } = require('../dist/nodes/Faddy/shared/signature.js');
const { form, delivery } = require('./fixtures');

const trigger = new FaddyTrigger();
const node = new Faddy();
const hooks = trigger.webhookMethods.default;
const URL_ = 'https://n8n.example.com/webhook/abc/webhook';
const rl = (value) => ({ __rl: true, mode: 'list', value });

// ------------------------------------------------------------------ descriptions

test('descriptions: names, credential, events, subtitle labels, tool use, action names', () => {
  assert.equal(trigger.description.name, 'faddyTrigger');
  assert.deepEqual(
    trigger.description.properties.find((p) => p.name === 'event').options.map((o) => o.name),
    ['New Response', 'New Partial Response', 'Response Deleted', 'Form Published'],
  );
  const subtitle = trigger.description.subtitle.slice(3, -2).replace('$parameter["event"]', '"submission.partial"');
  assert.equal(new Function(`return ${subtitle}`)(), 'New Partial Response');
  assert.equal(node.description.usableAsTool, true);
  for (const d of [trigger.description, node.description]) assert.deepEqual(d.credentials, [{ name: 'faddyApi', required: true }]);
  const actions = node.description.properties.filter((p) => p.name === 'operation').flatMap((p) => p.options.map((o) => o.action));
  assert.deepEqual(actions, ['Create response', 'Find response', 'Get many responses', 'Get form', 'Get many forms']);
  assert.equal(node.description.properties.find((p) => p.name === 'formId').type, 'resourceLocator');
});

// ------------------------------------------------------------------ webhook: fail closed

const signed = (secret, raw, t = Math.floor(Date.now() / 1000)) => `t=${t},v1=${sign(secret, t, raw)}`;
const params = { event: 'submission.created' };

test('webhook: a signed delivery starts the workflow, with delivery_id', async () => {
  const raw = JSON.stringify(delivery);
  const { ctx } = webhookCtx({
    params,
    staticData: { secret: 'whsec_1' },
    body: delivery,
    rawBody: raw,
    headers: { 'faddy-signature': signed('whsec_1', raw) },
  });
  const out = await trigger.webhook.call(ctx);
  assert.equal(out.workflowData[0][0].json.answers.g_plan, 'Pro');
  assert.equal(out.workflowData[0][0].json.delivery_id, 'd1');
});

test('webhook: the raw body is read when n8n has not read it yet', async () => {
  const raw = JSON.stringify(delivery);
  const { ctx, sent } = webhookCtx({
    params,
    staticData: { secret: 'whsec_1' },
    body: delivery,
    lateRaw: raw,
    headers: { 'faddy-signature': signed('whsec_1', raw) },
  });
  const out = await trigger.webhook.call(ctx);
  assert.equal(sent.readRawBody, true);
  assert.equal(out.workflowData[0].length, 1);
});

for (const [name, setup] of [
  ['no secret stored', { staticData: {}, raw: true, header: true }],
  ['no raw body, even after readRawBody', { staticData: { secret: 'whsec_1' }, raw: false, header: true }],
  ['no Faddy-Signature header', { staticData: { secret: 'whsec_1' }, raw: true, header: false }],
  ['a stale timestamp (10 minutes old)', { staticData: { secret: 'whsec_1' }, raw: true, header: 'stale' }],
  ['a tampered body', { staticData: { secret: 'whsec_1' }, raw: 'tampered', header: true }],
]) {
  test(`webhook fails closed: ${name} → 401, nothing starts`, async () => {
    const raw = JSON.stringify(delivery);
    const t = setup.header === 'stale' ? Math.floor(Date.now() / 1000) - 600 : undefined;
    const headers = setup.header ? { 'faddy-signature': signed('whsec_1', raw, t) } : {};
    const rawBody = setup.raw === true ? raw : setup.raw === 'tampered' ? raw.replace('Pro', 'Free') : undefined;
    const { ctx, sent } = webhookCtx({ params, staticData: setup.staticData, body: delivery, rawBody, headers });
    assert.deepEqual(await trigger.webhook.call(ctx), { noWebhookResponse: true });
    assert.equal(sent.status, 401);
  });
}

test('webhook: another event starts nothing', async () => {
  const body = { ...delivery, event: 'form.published' };
  const raw = JSON.stringify(body);
  const { ctx } = webhookCtx({ params, staticData: { secret: 's' }, body, rawBody: raw, headers: { 'faddy-signature': signed('s', raw) } });
  assert.deepEqual(await trigger.webhook.call(ctx), {});
});

// ------------------------------------------------------------------ webhook lifecycle

const hook = (over = {}) => ({ id: 'wh_1', url: URL_, events: ['submission.created'], status: 'active', ...over });
const stored = (over = {}) => ({ webhookId: 'wh_1', secret: 's', formId: 'k3Jd9a', event: 'submission.created', url: URL_, credentialId: 'cred-1', ...over });
const lifecycleParams = { formId: rl('k3Jd9a'), event: 'submission.created' };

test('create: removes this instance’s leftovers for this node on any host, never another n8n’s; then subscribes and stores id, secret, URL and credential', async () => {
  const OURS = 'n8n: New Response · n8n inst01234567';
  const api = async (m) => {
    if (m === 'GET')
      return [
        200,
        {
          items: [
            hook({ id: 'old-ours', url: 'https://old-host.example.org/n8n/webhook/abc/webhook', name: OURS }),
            hook({ id: 'staging', url: 'https://staging.example.org/webhook/abc/webhook', name: 'n8n: New Response · n8n otherinstanc' }),
            hook({ id: 'stored', url: 'https://moved.example.org/webhook/abc/webhook', name: 'n8n: New Response' }),
            hook({ id: 'other-node', url: 'https://n8n.example.com/webhook/zzz/webhook', name: OURS }),
          ],
        },
      ];
    if (m === 'DELETE') return [204, null];
    return [201, { id: 'wh_new', secret: 'whsec_new', events: ['submission.partial'] }];
  };
  const { ctx, calls, staticData } = hookCtx({
    params: { formId: rl('k3Jd9a'), event: 'submission.partial' },
    staticData: { url: 'https://moved.example.org/webhook/abc/webhook' },
    api,
  });
  assert.equal(await hooks.create.call(ctx), true);
  assert.deepEqual(
    calls.map((c) => `${c.method} ${c.path}`),
    ['GET /forms/k3Jd9a/webhooks', 'DELETE /webhooks/old-ours', 'DELETE /webhooks/stored', 'POST /forms/k3Jd9a/webhooks'],
    'staging’s hook (same path, other host, not ours) is kept',
  );
  assert.deepEqual(calls[3].body, { url: URL_, events: ['submission.partial'], name: 'n8n: New Partial Response · n8n inst01234567' });
  assert.deepEqual(staticData, { webhookId: 'wh_new', secret: 'whsec_new', formId: 'k3Jd9a', event: 'submission.partial', url: URL_, credentialId: 'cred-1' });
});

test('create: the per-key cap and a missing permission are readable errors', async () => {
  const full = hookCtx({
    params: lifecycleParams,
    api: async (m) =>
      m === 'GET'
        ? [200, { items: [] }]
        : [
            422,
            {
              error: 'too_many_hooks_for_key',
              message: "This connection already has 10 webhooks on this form. Remove unused ones in the platform, or in the form's Integrations tab.",
            },
          ],
  });
  await assert.rejects(hooks.create.call(full.ctx), /already has 10 active webhooks on this form \(one per active workflow\)/);
  const scope = hookCtx({ params: lifecycleParams, api: async () => [403, { error: 'insufficient_scope', scope: 'webhooks:write' }] });
  await assert.rejects(hooks.create.call(scope.ctx), /Manage webhooks permission/);
});

test('checkExists: true only for our active hook at our URL with our event', async () => {
  const ok = hookCtx({ params: lifecycleParams, staticData: stored(), api: async () => [200, { items: [hook()] }] });
  assert.equal(await hooks.checkExists.call(ok.ctx), true);
  assert.equal(ok.calls.length, 1);
});

for (const [name, over] of [
  ['the URL changed (WEBHOOK_URL)', { url: 'https://old-host.example.org/webhook/abc/webhook' }],
  ['the hook is paused (410 or the console)', { status: 'paused' }],
  ['the hook listens to other events', { events: ['submission.created', 'submission.deleted'] }],
]) {
  test(`checkExists: ${name} → the hook is deleted, then false`, async () => {
    const { ctx, calls, staticData } = hookCtx({
      params: lifecycleParams,
      staticData: stored(),
      api: async (m) => (m === 'GET' ? [200, { items: [hook(over)] }] : [204, null]),
    });
    assert.equal(await hooks.checkExists.call(ctx), false);
    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.path}`),
      ['GET /forms/k3Jd9a/webhooks', 'DELETE /webhooks/wh_1'],
    );
    assert.deepEqual(staticData, {});
  });
}

test('checkExists: the form changed → the old form’s hook is deleted, then false', async () => {
  const { ctx, calls } = hookCtx({ params: { formId: rl('other'), event: 'submission.created' }, staticData: stored(), api: async () => [204, null] });
  assert.equal(await hooks.checkExists.call(ctx), false);
  assert.deepEqual(
    calls.map((c) => `${c.method} ${c.path}`),
    ['DELETE /webhooks/wh_1'],
  );
});

test('checkExists: the credential changed → a warning naming the old hook, no call with the new key, false', async () => {
  const { ctx, calls, warnings, staticData } = hookCtx({
    params: lifecycleParams,
    staticData: stored({ credentialId: 'cred-old' }),
    api: async () => [200, { items: [] }],
  });
  assert.equal(await hooks.checkExists.call(ctx), false);
  assert.equal(calls.length, 0);
  assert.match(warnings[0], /credential changed.*wh_1.*Integrations tab/);
  assert.deepEqual(staticData, {});
});

test('checkExists: a hook that is gone is forgotten; nothing stored → false without a call', async () => {
  const gone = hookCtx({ params: lifecycleParams, staticData: stored(), api: async () => [200, { items: [] }] });
  assert.equal(await hooks.checkExists.call(gone.ctx), false);
  assert.deepEqual(gone.staticData, {});
  const none = hookCtx({ params: lifecycleParams, api: async () => [500, {}] });
  assert.equal(await hooks.checkExists.call(none.ctx), false);
  assert.equal(none.calls.length, 0);
});

test('delete: removes the hook; one already gone is fine', async () => {
  const a = hookCtx({ params: {}, staticData: stored(), api: async () => [204, null] });
  assert.equal(await hooks.delete.call(a.ctx), true);
  assert.equal(a.calls[0].path, '/webhooks/wh_1');
  assert.deepEqual(a.staticData, {});
  const b = hookCtx({ params: {}, staticData: stored(), api: async () => [404, { error: 'not_found' }] });
  assert.equal(await hooks.delete.call(b.ctx), true);
  assert.equal(b.warnings.length, 0);
});

test('delete: with another credential, a 404 warns that the old hook is still there', async () => {
  const { ctx, warnings } = hookCtx({ params: {}, staticData: stored({ credentialId: 'cred-old' }), api: async () => [404, { error: 'not_found' }] });
  assert.equal(await hooks.delete.call(ctx), true);
  assert.match(warnings[0], /made with another API key/);
});

for (const [status, body, pattern] of [
  [401, {}, /didn't accept the API key/],
  [403, { error: 'insufficient_scope', scope: 'webhooks:write' }, /Manage webhooks permission/],
  [502, {}, /couldn't answer just now \(HTTP 502\)/],
]) {
  test(`delete: ${status} is an error, never a silent leftover`, async () => {
    const { ctx, staticData } = hookCtx({ params: {}, staticData: stored(), api: async () => [status, body] });
    await assert.rejects(hooks.delete.call(ctx), pattern);
    assert.equal(staticData.webhookId, 'wh_1', 'kept, so a retry can still remove it');
  });
}

// ------------------------------------------------------------------ Faddy node

const formApi = (extra) => async (method, path, qs, body) => {
  if (method === 'GET' && path === '/forms/k3Jd9a') return [200, form];
  return extra(method, path, qs, body);
};

test('Response → Create: labels, deduplication key; refused answers name the questions, with the item index', async () => {
  let sent;
  const { ctx } = execCtx({
    params: {
      resource: 'response',
      operation: 'create',
      formId: rl('k3Jd9a'),
      answers: { value: { g_name: 'Jane', g_plan: 'Pro', 'hidden:utm_source': 'n8n' } },
      options: { idempotencyKey: 'r1' },
    },
    api: formApi(async (m, p, q, b) => ((sent = b), [201, { submission_id: 'sub_1' }])),
  });
  const [[item]] = await node.execute.call(ctx);
  assert.deepEqual(item.json, { id: 'sub_1', form_id: 'k3Jd9a', form_title: 'Customer feedback', replayed: false });
  assert.deepEqual(item.pairedItem, { item: 0 });
  assert.deepEqual(sent, { answers: { g_name: 'Jane', g_plan: 'Pro' }, hidden: { utm_source: 'n8n' }, idempotency_key: 'r1' });

  const bad = execCtx({
    params: { resource: 'response', operation: 'create', formId: rl('k3Jd9a'), answers: { value: {} }, options: {} },
    api: formApi(async () => [422, { error: 'invalid_answers', fields: { g_name: { code: 'required' } } }]),
  });
  await assert.rejects(node.execute.call(bad.ctx), (e) => /Your name: required/.test(e.message) && e.context && e.context.itemIndex === 0);
});

test('Response → Create: the form is read once per form per run, not per item', async () => {
  let formReads = 0;
  const { ctx } = execCtx({
    items: 3,
    params: { resource: 'response', operation: 'create', formId: rl('k3Jd9a'), answers: { value: { g_name: 'A' } }, options: {} },
    api: async (m, p) => {
      if (m === 'GET') return formReads++, [200, form];
      return [201, { submission_id: `s${formReads}` }];
    },
  });
  const [items] = await node.execute.call(ctx);
  assert.equal(items.length, 3);
  assert.equal(formReads, 1);
});

test('a failed form read is not kept: the next item tries again', async () => {
  let reads = 0;
  const { ctx } = execCtx({
    items: 2,
    continueOnFail: true,
    params: { resource: 'response', operation: 'create', formId: rl('k3Jd9a'), answers: { value: { g_name: 'A' } }, options: {} },
    api: async (m) => {
      if (m === 'GET') return ++reads === 1 ? [503, {}] : [200, form];
      return [201, { submission_id: 's-ok' }];
    },
  });
  const [items] = await node.execute.call(ctx);
  assert.deepEqual(
    items.map((x) => x.json.id || x.json.error),
    ["Faddy couldn't answer just now (HTTP 503). Try again in a minute.", 's-ok'],
  );
  assert.equal(reads, 2);
});

test('several items with continueOnFail: failures become error items, each paired with its input', async () => {
  const { ctx } = execCtx({
    items: 3,
    continueOnFail: true,
    params: (i) => ({ resource: 'response', operation: 'create', formId: rl('k3Jd9a'), answers: { value: { g_name: i === 1 ? '' : `N${i}` } }, options: {} }),
    api: formApi(async (m, p, q, b) =>
      b.answers.g_name ? [201, { submission_id: `s-${b.answers.g_name}` }] : [422, { error: 'invalid_answers', fields: { g_name: { code: 'required' } } }],
    ),
  });
  const [items] = await node.execute.call(ctx);
  assert.deepEqual(
    items.map((x) => [x.pairedItem.item, x.json.id || x.json.error]),
    [
      [0, 's-N0'],
      [1, "Faddy didn't accept these answers. Your name: required."],
      [2, 's-N2'],
    ],
  );
});

test('429: waits for Retry-After and tries again; a long wait fails with the wait in the message', async () => {
  let n = 0;
  const { ctx } = execCtx({
    params: { resource: 'form', operation: 'get', formId: rl('k3Jd9a') },
    api: async () => (++n === 1 ? [429, { error: 'rate_limited' }, { 'retry-after': '1' }] : [200, { items: [{ id: 'k3Jd9a', title: 'T', status: 'draft' }] }]),
  });
  const started = Date.now();
  const [[f]] = await node.execute.call(ctx);
  assert.equal(f.json.id, 'k3Jd9a');
  assert.ok(Date.now() - started >= 900, 'waited about a second');
  const slow = execCtx({
    params: { resource: 'form', operation: 'get', formId: rl('k3Jd9a') },
    api: async () => [429, { error: 'rate_limited' }, { 'retry-after': '120' }],
  });
  await assert.rejects(node.execute.call(slow.ctx), /Try again in 120 seconds/);
});

test('a network error is wrapped, with the item index, and never shows the key', async () => {
  const { ctx } = execCtx({
    params: { resource: 'form', operation: 'get', formId: rl('k3Jd9a') },
    api: async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:443');
    },
  });
  await assert.rejects(
    node.execute.call(ctx),
    (e) => /refused the connection/.test(e.message) && e.context.itemIndex === 0 && !JSON.stringify({ m: e.message, d: e.description }).includes(KEY),
  );
});

test('a Base URL that is not Faddy is refused before the key is sent', async () => {
  const { ctx, calls } = execCtx({
    params: { resource: 'form', operation: 'get', formId: rl('k3Jd9a') },
    credentials: { apiKey: KEY, baseUrl: 'https://evil.example.com' },
    api: async () => [200, { items: [] }],
  });
  await assert.rejects(node.execute.call(ctx), /Base URL must be an https address on faddy.app/);
  assert.equal(calls.length, 0);
});

test('Response → Find: by answer across pages, Simplify on by default; Status passed on; at most 500 read', async () => {
  let pages = 0;
  const { ctx } = execCtx({
    params: {
      resource: 'response',
      operation: 'find',
      formId: rl('k3Jd9a'),
      findBy: 'answer',
      question: 'g_plan',
      value: 'pro',
      findOptions: { status: 'trashed' },
    },
    api: formApi(async (m, p, q) => {
      pages += 1;
      assert.equal(q.status, 'trashed');
      if (!q.cursor) return [200, { items: [{ id: 's1', form_version: 4, created_at: 'x', answers: { g_plan: 'o1' } }], next_cursor: 'n1' }];
      return [200, { items: [{ id: 's2', form_version: 4, created_at: 'x', answers: { g_plan: 'o2' } }], next_cursor: null }];
    }),
  });
  const [[hit]] = await node.execute.call(ctx);
  assert.equal(hit.json.id, 's2');
  assert.equal(hit.json.fields, undefined, 'simplified');
  assert.equal(pages, 2);

  let reads = 0;
  const many = execCtx({
    params: { resource: 'response', operation: 'find', formId: rl('k3Jd9a'), findBy: 'id', responseId: 'nope', simplify: false },
    api: formApi(async () => {
      reads += 1;
      return [200, { items: Array.from({ length: 100 }, (_, i) => ({ id: `s${reads}-${i}`, answers: {} })), next_cursor: `c${reads}` }];
    }),
  });
  assert.deepEqual(await node.execute.call(many.ctx), [[]]);
  assert.equal(reads, 5);
});

test('Response → Get Many: limit 150 reads 100 then 50 across pages; filters; Simplify off keeps fields', async () => {
  const seen = [];
  const { ctx } = execCtx({
    params: {
      resource: 'response',
      operation: 'getAll',
      formId: rl('k3Jd9a'),
      returnAll: false,
      limit: 150,
      simplify: false,
      filters: { since: '2026-11-01T00:00:00Z', status: 'completed' },
    },
    api: formApi(async (m, p, q) => {
      seen.push(q);
      return [
        200,
        {
          items: Array.from({ length: q.limit }, (_, i) => ({ id: `${q.cursor || 'p1'}-${i}`, answers: { g_name: 'A' } })),
          next_cursor: q.cursor ? 'p3' : 'p2',
        },
      ];
    }),
  });
  const [items] = await node.execute.call(ctx);
  assert.equal(items.length, 150);
  assert.deepEqual(
    seen.map((q) => [q.limit, q.cursor]),
    [
      [100, undefined],
      [50, 'p2'],
    ],
  );
  assert.equal(seen[0].since, '2026-11-01T00:00:00.000Z');
  assert.ok(Array.isArray(items[0].json.fields));
});

test('Form → Get Many: Draft and Published both go to the API; limit across pages; links follow the Base URL', async () => {
  const seen = [];
  const { ctx } = execCtx({
    params: { resource: 'form', operation: 'getAll', workspaceId: 'w1', returnAll: false, limit: 120, filters: { q: 'feed', status: 'draft' } },
    api: async (m, p, q) => (
      seen.push(q), [200, { items: Array.from({ length: q.limit }, (_, i) => ({ id: `f${i}`, status: 'draft' })), next_cursor: 'more' }]
    ),
  });
  const [items] = await node.execute.call(ctx);
  assert.equal(items.length, 120);
  assert.deepEqual(
    seen.map((q) => [q.status, q.limit, q.workspace_id, q.q]),
    [
      ['draft', 100, 'w1', 'feed'],
      ['draft', 20, 'w1', 'feed'],
    ],
  );
  const pub = execCtx({
    params: { resource: 'form', operation: 'get', formId: rl('k3Jd9a') },
    api: async () => [200, { items: [{ id: 'k3Jd9a', status: 'published' }] }],
  });
  const [[f]] = await node.execute.call(pub.ctx);
  assert.equal(f.json.url, 'https://forms.faddy.app/r/k3Jd9a');
  const local = execCtx({
    params: { resource: 'form', operation: 'get', formId: rl('k3Jd9a') },
    credentials: { apiKey: KEY, baseUrl: 'http://127.0.0.1:8820' },
    api: async () => [200, { items: [{ id: 'k3Jd9a', status: 'published' }] }],
  });
  const [[g]] = await node.execute.call(local.ctx);
  assert.equal(g.json.url, 'http://127.0.0.1:8820/r/k3Jd9a');
});

test('lists, the field mapper and the question list read the resource locator’s value', async () => {
  const api = async (m, p, q) => {
    if (p === '/workspaces') return [200, { items: [{ id: 'w1', name: 'Acme' }] }];
    if (p === '/forms') return [200, { items: [{ id: 'a', title: q.q || 'Alpha', status: q.status || 'draft' }], next_cursor: 'nx' }];
    if (p === '/forms/k3Jd9a') return [200, form];
    return [404, {}];
  };
  const { ctx } = execCtx({ params: { formId: rl('k3Jd9a'), workspaceId: 'w1' }, api });
  assert.deepEqual(await node.methods.loadOptions.getWorkspaces.call(ctx), [{ name: 'Acme', value: 'w1' }]);
  const list = await node.methods.listSearch.searchForms.call(ctx, 'Alp', undefined);
  assert.deepEqual(list, { results: [{ name: 'Alp (draft)', value: 'a', url: 'https://console.faddy.app/forms/a' }], paginationToken: 'nx' });
  const pub = await node.methods.listSearch.searchPublishedForms.call(ctx, undefined, 'nx');
  assert.equal(pub.results[0].name, 'Alpha');
  assert.equal((await node.methods.loadOptions.getQuestions.call(ctx)).at(-1).name, 'Hidden field: utm_source');
  const { fields } = await node.methods.resourceMapping.getFields.call(ctx);
  assert.equal(fields.length, form.fields.length + 1);
  const draft = execCtx({ params: { formId: rl('draft') }, api });
  assert.match((await node.methods.resourceMapping.getFields.call(draft.ctx)).emptyFieldsNotice, /not published/);
});
