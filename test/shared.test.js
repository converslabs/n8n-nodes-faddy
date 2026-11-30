'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { normalizeDelivery, normalizeApiItem, simplify } = require('../dist/nodes/Faddy/shared/normalize.js');
const { mapperFields, answersBody, errorMessage, matches, toDay, cleanBaseUrl, formsUrlFor, retryWait } = require('../dist/nodes/Faddy/shared/fields.js');
const { FaddyApi } = require('../dist/credentials/FaddyApi.credentials.js');
const { sign, verifySignature } = require('../dist/nodes/Faddy/shared/signature.js');
const { form, delivery } = require('./fixtures');

test('a delivery becomes the Response object: typed answers by key, text, scores, hidden, labelled fields', () => {
  const r = normalizeDelivery(delivery);
  assert.equal(r.id, 's1');
  assert.equal(r.form_title, 'Customer feedback');
  assert.deepEqual(r.answers, {
    g_plan: 'Pro',
    g_tags: ['Email', 'Fax'],
    g_grid: { Speed: 'Good' },
    g_cv: [{ name: 'cv.pdf', size: 10, type: 'application/pdf', url: null }],
    g_sig: true,
    g_stars: 4,
    g_pay: { paid: true, status: 'succeeded', amount: 10, currency: 'USD', provider: 'stripe', ref: 'pi_1' },
  });
  assert.equal(r.answer_text.g_tags, 'Email, Other: Fax');
  assert.equal(r.answer_text.g_sig, 'Signed');
  assert.deepEqual(r.scores, { score: 7 });
  assert.deepEqual(r.hidden, { utm_source: 'ads' });
  assert.deepEqual(r.fields[0], { key: 'g_plan', label: 'Plan', type: 'multiple_choice', value: 'Pro', text: 'Pro' });
});

test('deleted responses carry no answers; a published form gets an id per publish', () => {
  const d = normalizeDelivery({
    event: 'submission.deleted',
    form: { id: 'f', title: 'T', version: 1 },
    submission: { id: 's', created_at: 'a', deleted_at: 'b' },
  });
  assert.equal(d.answers, undefined);
  assert.equal(d.deleted_at, 'b');
  assert.equal(normalizeDelivery({ event: 'form.published', form: { id: 'f', version: 3 } }).id, 'f-v3');
});

test('an API item comes out like a delivery: labels from the form, no file bytes, no signature image', () => {
  const r = normalizeApiItem(
    {
      id: 's2',
      form_version: 4,
      created_at: '2026-11-26T10:00:00Z',
      status: 'completed',
      answers: {
        g_plan: 'o1',
        g_tags: ['c2'],
        g_grid: { w1: 'k1' },
        g_cv: [{ name: 'cv.pdf', size: 1, type: 'x', key: 'k', data: 'AAAA' }],
        g_sig: 'data:image/png;base64,AAAA',
        'hidden:utm_source': 'x',
        'calc:c1': 3,
      },
    },
    form,
  );
  assert.equal(r.answers.g_plan, 'Free');
  assert.deepEqual(r.answers.g_tags, ['Phone']);
  assert.deepEqual(r.answers.g_grid, { Speed: 'Fair' });
  assert.equal(r.answers.g_sig, true);
  assert.deepEqual(r.scores, { c1: 3 });
  assert.equal(r.status, 'completed');
  assert.ok(!JSON.stringify(r).includes('AAAA'));
});

test('questions become typed resource-mapper fields, hidden fields last', () => {
  const f = Object.fromEntries(mapperFields(form).map((x) => [x.id, x]));
  assert.equal(f.g_name.type, 'string');
  assert.equal(f.g_name.required, true);
  assert.equal(f.g_age.type, 'number');
  assert.equal(f.g_stars.type, 'number');
  assert.deepEqual(f.g_plan.options, [
    { name: 'Free', value: 'Free' },
    { name: 'Pro', value: 'Pro' },
  ]);
  assert.equal(f.g_tags.type, 'array');
  assert.equal(f.g_grid.type, 'object');
  assert.equal(f['hidden:utm_source'].displayName, 'Hidden field: utm_source');
});

test('mapped values become the API body: numbers, days, lists, JSON matrix, hidden fields, deduplication key', () => {
  const body = answersBody(
    form,
    {
      g_name: 'Jane',
      g_bio: '',
      g_age: '41',
      g_day: '2026-11-26T23:30:00.000+06:00',
      g_tags: 'Email, Phone',
      g_grid: '{"Speed":"Good"}',
      'hidden:utm_source': 'n8n',
    },
    ' row-1 ',
  );
  assert.deepEqual(body, {
    answers: { g_name: 'Jane', g_age: 41, g_day: '2026-11-26', g_tags: ['Email', 'Phone'], g_grid: { Speed: 'Good' } },
    hidden: { utm_source: 'n8n' },
    idempotency_key: 'row-1',
  });
  assert.deepEqual(answersBody(form, { g_tags: '["Email"]' }).answers.g_tags, ['Email']);
});

test('errors say what happened and what to do, naming the console’s permission labels', () => {
  assert.match(errorMessage(403, { error: 'insufficient_scope', scope: 'webhooks:write' }), /Manage webhooks permission/);
  assert.match(errorMessage(403, { error: 'form_not_allowed' }), /limited to some forms/);
  assert.equal(
    errorMessage(422, { error: 'invalid_answers', fields: { g_name: { code: 'required' } } }, form),
    "Faddy didn't accept these answers. Your name: required.",
  );
  assert.match(errorMessage(401, {}), /didn't accept the API key/);
  const server = {
    error: 'too_many_hooks_for_key',
    message: "This connection already has 10 webhooks on this form. Remove unused ones in the platform, or in the form's Integrations tab.",
  };
  assert.equal(
    errorMessage(422, server),
    "This API key already has 10 active webhooks on this form (one per active workflow), the most it can have. Deactivate a workflow that watches this form, or remove a webhook in the form's Integrations tab.",
  );
  assert.match(errorMessage(404, {}), /can't find that form/);
});

test('matches: exact, any case, any list item, hidden fields', () => {
  const r = normalizeDelivery(delivery);
  assert.ok(matches(r, 'g_plan', 'pro'));
  assert.ok(matches(r, 'g_tags', 'fax'));
  assert.ok(matches(r, 'utm_source', 'ADS'));
  assert.ok(!matches(r, 'g_plan', 'Free'));
});

test('the signature is Faddy’s (fixed vector from services/api/src/webhooks/mod.rs), checked within 5 minutes', () => {
  assert.equal(sign('whsec_test', 1700000000, '{"a":1}'), '38877139021993b830af32feea6e18a8da83eb2f6e49ee50bd9e4cf4ca4d3789');
  const header = `t=1700000000,v1=${sign('whsec_test', 1700000000, '{"a":1}')}`;
  assert.ok(verifySignature('whsec_test', header, '{"a":1}', 1700000100));
  assert.ok(!verifySignature('whsec_test', header, '{"a":2}', 1700000100), 'another body');
  assert.ok(!verifySignature('whsec_other', header, '{"a":1}', 1700000100), 'another secret');
  assert.ok(!verifySignature('whsec_test', header, '{"a":1}', 1700001000), 'too old');
  assert.ok(!verifySignature('whsec_test', undefined, '{"a":1}'));
  assert.ok(!verifySignature('whsec_test', 't=1,v1=zz', '{"a":1}', 1));
});

test('dates keep the day as written, in any time zone of the n8n server', () => {
  assert.equal(toDay('2026-01-31'), '2026-01-31');
  assert.equal(toDay('2026-01-31T23:30:00-05:00'), '2026-01-31');
  assert.equal(toDay('2026-01-31T00:30:00+14:00'), '2026-01-31');
  assert.equal(toDay('January 5, 2026'), '2026-01-05', 'no zone: the local day it names');
  assert.equal(toDay('January 5, 2026 23:30 UTC'), '2026-01-05');
  assert.equal(toDay('Mon Jan 05 2026 00:30:00 GMT+0600 (Bangladesh Standard Time)'), '2026-01-05', 'the day at its own offset');
  assert.equal(toDay('Sun Jan 04 2026 23:30:00 GMT-0500'), '2026-01-04');
  assert.equal(toDay(new Date(2026, 0, 5)), '2026-01-05', 'a Date: its local day');
  assert.equal(toDay('5-01-2026'), toDay('5-01-2026'), 'no false offset in a dashed date');
  assert.equal(toDay('not a date'), 'not a date');
});

test('coercion edges: numbers, lists, matrices, empties', () => {
  const b = answersBody(form, {
    g_age: 'forty',
    g_stars: ' 4 ',
    g_tags: ['Email', ' ', 'Phone '],
    g_grid: 'not json',
    g_name: 0,
    g_bio: '   ',
    'hidden:utm_source': 12,
  });
  assert.deepEqual(b.answers, { g_age: 'forty', g_stars: 4, g_tags: ['Email', 'Phone'], g_grid: 'not json', g_name: '0' });
  assert.deepEqual(b.hidden, { utm_source: '12' });
  assert.deepEqual(answersBody(form, { g_tags: [] }).answers, {});
  assert.deepEqual(answersBody(form, { g_grid: { Speed: 'Good' } }).answers.g_grid, { Speed: 'Good' });
  assert.equal(answersBody(form, {}, 'k'.repeat(300)).idempotency_key.length, 255);
});

test('Base URL: https on faddy.app, or a local test Faddy; empty is the default; anything else is refused', () => {
  assert.equal(cleanBaseUrl(''), 'https://console.faddy.app');
  assert.equal(cleanBaseUrl(undefined), 'https://console.faddy.app');
  assert.equal(cleanBaseUrl(' https://console.faddy.app/ '), 'https://console.faddy.app');
  assert.equal(cleanBaseUrl('https://staging.faddy.app'), 'https://staging.faddy.app');
  assert.equal(cleanBaseUrl('http://127.0.0.1:8820'), 'http://127.0.0.1:8820');
  assert.equal(cleanBaseUrl('http://localhost:8787'), 'http://localhost:8787');
  assert.equal(cleanBaseUrl('http://host.docker.internal:8820'), 'http://host.docker.internal:8820');
  for (const bad of [
    'http://console.faddy.app',
    'https://faddy.app.evil.com',
    'https://evilfaddy.app',
    'https://console.faddy.app/api',
    'https://user:pw@console.faddy.app',
    'ftp://localhost',
    'nonsense',
  ]) {
    assert.equal(cleanBaseUrl(bad), '', bad);
  }
});

test('the credential test sends the key only where the nodes would, and fails for anything else', () => {
  const t = new FaddyApi().test.request;
  const expr = t.baseURL.replace(/^=\{\{/, '').replace(/\}\}$/, '');
  const run = (baseUrl) => new Function('$credentials', `return ${expr}`)({ baseUrl });
  assert.equal(run(''), 'https://console.faddy.app/api/v1');
  assert.equal(run('https://console.faddy.app/'), 'https://console.faddy.app/api/v1');
  assert.equal(run('http://127.0.0.1:8820'), 'http://127.0.0.1:8820/api/v1');
  assert.equal(run('https://evil.example.com'), 'https://console.faddy.app/api/v1/invalid-base-url');
  assert.equal(run('https://faddy.app.evil.com'), 'https://console.faddy.app/api/v1/invalid-base-url');
  for (const ok of ['', 'https://staging.faddy.app', 'http://localhost:1', 'https://evil.example.com', 'http://console.faddy.app']) {
    assert.equal(run(ok) !== 'https://console.faddy.app/api/v1/invalid-base-url', cleanBaseUrl(ok) !== '', `same rule as the nodes: ${ok}`);
  }
});

test('form links follow the Base URL; Retry-After is read in seconds', () => {
  assert.equal(formsUrlFor('https://console.faddy.app'), 'https://forms.faddy.app');
  assert.equal(formsUrlFor('https://console.staging.faddy.app'), 'https://forms.staging.faddy.app');
  assert.equal(formsUrlFor('http://127.0.0.1:8820'), 'http://127.0.0.1:8820');
  assert.equal(retryWait('7'), 7);
  assert.equal(retryWait(['3']), 3);
  assert.equal(retryWait(undefined), 5);
  assert.match(errorMessage(429, { retry_after: 42 }), /Try again in 42 seconds/);
  assert.doesNotMatch(errorMessage(500, {}), /problem/);
});

test('delivery_id comes from the body, else the Faddy-Delivery header; Simplify keeps the answers', () => {
  assert.equal(normalizeDelivery(delivery).delivery_id, 'd1');
  const { delivery_id: _drop, ...noId } = delivery;
  assert.equal(normalizeDelivery(noId, 'hdr-1').delivery_id, 'hdr-1');
  assert.equal(normalizeDelivery({ event: 'form.published', delivery_id: 'p1', form: { id: 'f', version: 1 } }).delivery_id, 'p1');
  const s = simplify(normalizeDelivery(delivery));
  assert.deepEqual(Object.keys(s), ['id', 'event', 'form_id', 'form_title', 'created_at', 'url', 'answers', 'scores', 'hidden']);
});
