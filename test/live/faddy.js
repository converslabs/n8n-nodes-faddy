'use strict';

// A person using the Faddy console of the local automation stack
// (integrations/dev/automation-stack.sh): sign-in by the logged code, forms, publish,
// API keys, and the Allow step of OAuth. Only for the live tests.

const fs = require('node:fs');
const crypto = require('node:crypto');

const BASE = (process.env.FADDY_LIVE_URL || 'http://127.0.0.1:8810').replace(/\/+$/, '');
const LOG = process.env.FADDY_LIVE_LOG || `${__dirname}/../../../../.logs/automation-api.log`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const codes = (email) =>
  fs
    .readFileSync(LOG, 'utf8')
    .replace(/\x1b\[[0-9;]*m/g, '')
    .split('\n')
    .filter((l) => /email code/.test(l) && l.includes('kind="login"') && l.includes(`to=${email} `));

class Person {
  constructor(email) {
    this.email = email;
    this.cookies = new Map();
  }

  async call(method, path, body) {
    const headers = { Origin: BASE, 'X-Faddy-Request': '1', Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (this.cookies.size) headers.Cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await fetch(`${BASE}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      this.cookies.set(pair.slice(0, i), pair.slice(i + 1));
    }
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    return { status: res.status, data, headers: res.headers };
  }

  async ok(method, path, body) {
    const r = await this.call(method, path, body);
    if (r.status >= 400) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(r.data)}`);
    return r.data;
  }

  async signIn(name = 'Automation Tester') {
    const before = fs.existsSync(LOG) ? codes(this.email).length : 0;
    await this.ok('POST', '/api/auth/start', { email: this.email });
    let code;
    for (let i = 0; i < 60 && !code; i += 1) {
      const lines = codes(this.email);
      if (lines.length > before) code = lines[lines.length - 1].replace(/.*code=(\d+).*/, '$1');
      else await sleep(250);
    }
    if (!code) throw new Error(`no sign-in code for ${this.email} in ${LOG}`);
    await this.ok('POST', '/api/auth/verify', { email: this.email, code });
    await this.call('PATCH', '/api/auth/me', { name });
    return this;
  }

  async workspaceId() {
    const list = await this.ok('GET', '/api/workspaces');
    return (Array.isArray(list) ? list : list.items)[0].id;
  }

  async publishedForm(doc) {
    const f = await this.ok('POST', '/api/forms', { doc, title: doc.title });
    await this.ok('POST', `/api/forms/${f.id}/publish`, {});
    return f.id;
  }

  /** A personal API key with these scopes (the n8n credential, and Zapier's create test until A1). */
  async apiKey(scopes, name = 'Automation test') {
    const k = await this.ok('POST', '/api/auth/me/api-keys', { name, scopes });
    return k.secret;
  }

  async trash(formId, ids) {
    return this.ok('POST', `/api/forms/${formId}/submissions/trash`, { ids });
  }
}

/**
 * One Faddy account per test file, its session kept in .logs between runs: the stack limits
 * sign-in codes per IP per hour (ip_sends_per_hour), and repeated runs would otherwise hit it.
 */
const reusedPerson = async (tag) => {
  const file = `${__dirname}/../../../../.logs/${tag}-session.json`;
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    const p = new Person(saved.email);
    p.cookies = new Map(saved.cookies);
    if ((await p.call('GET', '/api/workspaces')).status === 200) return p;
  } catch {
    /* no saved session, or it expired */
  }
  const p = await new Person(`${tag}-${Date.now().toString(36)}@example.test`).signIn();
  fs.writeFileSync(file, JSON.stringify({ email: p.email, cookies: [...p.cookies] }));
  return p;
};

/** PKCE verifier and challenge, as Zapier makes them. */
const pkce = () => {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
};

/** Register a public OAuth client the way the owner will for a platform (spec §9). */
const registerClient = async (name, redirectUri, scope) => {
  const res = await fetch(`${BASE}/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: name, redirect_uris: [redirectUri], scope }),
  });
  const data = await res.json();
  if (res.status !== 201) throw new Error(`register → ${res.status} ${JSON.stringify(data)}`);
  return data;
};

/**
 * The browser part of "Connect": open the authorize URL (it redirects to the consent
 * screen), then press Allow as `person` in their workspace. Returns the code and state.
 */
const allow = async (person, authorizeUrl, choice = {}) => {
  const first = await fetch(authorizeUrl, { redirect: 'manual' });
  const to = first.headers.get('location');
  if (!to || first.status >= 400) throw new Error(`authorize → ${first.status} ${await first.text()}`);
  const q = Object.fromEntries(new URL(to, BASE).searchParams);
  const info = await person.ok('GET', `/api/oauth/consent?${new URLSearchParams(q)}`);
  const body = { ...q, workspace_id: info.workspaces[0].id, approve: true, ...choice };
  const { redirect_to: back } = await person.ok('POST', '/api/oauth/consent', body);
  const u = new URL(back);
  return { code: u.searchParams.get('code'), state: u.searchParams.get('state'), info };
};

/** A local endpoint that collects webhook deliveries (WEBHOOKS_ALLOW_PRIVATE=1 on the stack). */
const receiver = async () => {
  const http = require('node:http');
  const got = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      got.push({ headers: req.headers, body: JSON.parse(raw || '{}'), raw });
      res.writeHead(200).end('ok');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/hook`;
  const waitFor = async (pred, ms = 30000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const hit = got.find(pred);
      if (hit) return hit;
      await sleep(200);
    }
    throw new Error(`no matching delivery within ${ms} ms; got ${got.map((g) => g.body.event).join(', ') || 'none'}`);
  };
  return { url, got, waitFor, close: () => new Promise((r) => server.close(r)) };
};

/** A form with one question of each type the apps map. */
const doc = (title) => {
  const q = (gid, type, text, extra = []) => [
    { id: `t_${gid}`, type: 'question_title', groupId: gid, payload: { text } },
    {
      id: `i_${gid}`,
      type,
      groupId: gid,
      payload:
        type === 'matrix'
          ? {
              rows: [
                { id: 'w1', label: 'Speed' },
                { id: 'w2', label: 'Price' },
              ],
              cols: [
                { id: 'k1', label: 'Fair' },
                { id: 'k2', label: 'Good' },
              ],
            }
          : {},
    },
    ...extra.map(([id, label]) => ({ id, type: 'option', groupId: gid, payload: { text: label } })),
  ];
  return {
    title,
    blocks: [
      ...q('g_name', 'short_answer', 'Your name'),
      ...q('g_email', 'email', 'Your email'),
      ...q('g_age', 'number', 'Age'),
      ...q('g_day', 'date', 'Start date'),
      ...q('g_plan', 'multiple_choice', 'Plan', [
        ['o_free', 'Free'],
        ['o_pro', 'Pro'],
      ]),
      ...q('g_tags', 'checkboxes', 'Channels', [
        ['c_mail', 'Email'],
        ['c_phone', 'Phone'],
      ]),
      ...q('g_stars', 'rating', 'Stars'),
      ...q('g_grid', 'matrix', 'Rate us'),
      { id: 'h1', type: 'hidden_fields', groupId: 'h1', payload: { fields: ['utm_source'] } },
    ],
    settings: {},
    theme: {},
  };
};

module.exports = { BASE, Person, reusedPerson, pkce, registerClient, allow, receiver, doc, sleep };
