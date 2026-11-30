'use strict';

// Fake n8n contexts for unit tests: just what the Faddy nodes call. Requests go to
// `api(method, path, qs, body)`, a function each test provides, instead of the network;
// it answers [status, body] or [status, body, headers], or throws (a network error).

const { FaddyTrigger } = require('../dist/nodes/FaddyTrigger/FaddyTrigger.node.js');
const { Faddy } = require('../dist/nodes/Faddy/Faddy.node.js');

const BASE = 'https://console.faddy.app';
const KEY = 'fdy_unit_test_key_0123456789';

const httpHelper = (calls, api) => ({
  async httpRequestWithAuthentication(credential, opts) {
    const path = opts.url.replace(`${BASE}/api/v1`, '');
    calls.push({ credential, method: opts.method, path, qs: opts.qs, body: opts.body, url: opts.url });
    const [statusCode, body, headers] = await api(opts.method, path, opts.qs || {}, opts.body);
    return { statusCode, body, headers: headers || {} };
  },
  returnJsonArray: (items) => items.map((json) => ({ json })),
});

/** n8n's getNodeParameter: (name, itemIndex, fallback, options) when executing, (name, fallback, options) in hooks. */
const paramGetter = (params) =>
  function (name, a, b, c) {
    const executing = typeof a === 'number';
    const fallback = executing ? b : a;
    const options = executing ? c : b;
    if (!(name in params)) return fallback;
    const v = params[name];
    return options && options.extractValue && v && typeof v === 'object' && 'value' in v ? v.value : v;
  };

const base = ({ params, staticData, calls, api, credentials = { apiKey: KEY, baseUrl: `${BASE}/` }, credentialId = 'cred-1', warnings = [] }) => ({
  getNode: () => ({
    name: 'Faddy',
    type: 'n8n-nodes-faddy.faddy',
    typeVersion: 1,
    parameters: {},
    credentials: { faddyApi: { id: credentialId, name: 'Faddy' } },
  }),
  getCredentials: async () => credentials,
  getNodeParameter: paramGetter(params),
  getCurrentNodeParameter: (name, options) => paramGetter(params)(name, undefined, options),
  getWorkflowStaticData: () => staticData,
  getInstanceId: () => 'inst0123456789abcdef',
  logger: { warn: (m) => warnings.push(m), info() {}, debug() {}, error() {} },
  helpers: httpHelper(calls, api),
});

/** An IHookFunctions for the trigger's webhook lifecycle. */
const hookCtx = ({ params, staticData = {}, api, webhookUrl = 'https://n8n.example.com/webhook/abc/webhook', credentialId }) => {
  const calls = [];
  const warnings = [];
  const ctx = { ...base({ params, staticData, calls, api, credentialId, warnings }), getNodeWebhookUrl: () => webhookUrl };
  return { ctx, calls, staticData, warnings };
};

/** An IWebhookFunctions for one delivery. `rawBody` undefined: not read yet; `lateRaw`: what readRawBody() fills in. */
const webhookCtx = ({ params, staticData = {}, body, rawBody, lateRaw, headers = {} }) => {
  const sent = {};
  const req = {
    rawBody: rawBody === undefined ? undefined : Buffer.from(rawBody),
    async readRawBody() {
      sent.readRawBody = true;
      if (lateRaw !== undefined) this.rawBody = Buffer.from(lateRaw);
    },
  };
  const ctx = {
    ...base({ params, staticData, calls: [], api: async () => [500, {}] }),
    getBodyData: () => body,
    getHeaderData: () => headers,
    getRequestObject: () => req,
    getResponseObject: () => ({
      status(code) {
        sent.status = code;
        return this;
      },
      send(text) {
        sent.text = text;
        return this;
      },
    }),
  };
  return { ctx, sent };
};

/** An IExecuteFunctions for `items` input items (each with its own params when `params` is a function of the index). */
const execCtx = ({ params, api, continueOnFail = false, items = 1, credentials }) => {
  const calls = [];
  const ctx = {
    ...base({ params: typeof params === 'function' ? {} : params, staticData: {}, calls, api, credentials }),
    getInputData: () => Array.from({ length: items }, () => ({ json: {} })),
    continueOnFail: () => continueOnFail,
  };
  if (typeof params === 'function') ctx.getNodeParameter = (name, i, fallback, options) => paramGetter(params(i))(name, i, fallback, options);
  return { ctx, calls };
};

module.exports = { FaddyTrigger, Faddy, hookCtx, webhookCtx, execCtx, BASE, KEY };
