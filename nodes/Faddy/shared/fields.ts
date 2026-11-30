// Form questions ↔ n8n fields, request bodies, error messages and the webhook signature
// (docs/product/automation-apps-spec.md §3–4). Pure: no requests, no n8n imports.

import type { FormShape, Json, Obj } from './normalize';

/** A Faddy question as an n8n resource-mapper field. */
export interface MapperField {
  id: string;
  displayName: string;
  required: boolean;
  defaultMatch: boolean;
  display: boolean;
  type: 'string' | 'number' | 'options' | 'array' | 'object';
  options?: { name: string; value: string }[];
  canBeUsedToMatch: boolean;
}

export const HIDDEN = 'hidden:';
const LIST_TYPES = new Set(['checkboxes', 'multi_select', 'ranking']);

/** `GET /forms/{id}` → one mapper field per question the API takes (typed), then the hidden fields. */
export const mapperFields = (form: FormShape | null): MapperField[] => {
  const out: MapperField[] = [];
  for (const f of form?.fields || []) {
    const field: MapperField = {
      id: f.key,
      displayName: f.label || f.key,
      required: Boolean(f.required),
      defaultMatch: false,
      display: true,
      type: 'string',
      canBeUsedToMatch: false,
    };
    if (f.type === 'number' || f.type === 'rating' || f.type === 'linear_scale') field.type = 'number';
    else if ((f.type === 'multiple_choice' || f.type === 'dropdown') && f.options?.length) {
      field.type = 'options';
      field.options = f.options.map((o) => ({ name: o.label, value: o.label }));
    } else if (LIST_TYPES.has(f.type)) field.type = 'array';
    else if (f.type === 'matrix') field.type = 'object';
    out.push(field);
  }
  for (const name of form?.hidden || []) {
    out.push({
      id: `${HIDDEN}${name}`,
      displayName: `Hidden field: ${name}`,
      required: false,
      defaultMatch: false,
      display: true,
      type: 'string',
      canBeUsedToMatch: false,
    });
  }
  return out;
};

const present = (v: unknown) => v !== undefined && v !== null && !(typeof v === 'string' && v.trim() === '') && !(Array.isArray(v) && v.length === 0);

const pad = (n: number) => String(n).padStart(2, '0');
const ymd = (y: number, m: number, d: number) => `${y}-${pad(m + 1)}-${pad(d)}`;

/**
 * A date → YYYY-MM-DD, the day as written, never shifted by the server's time zone:
 * ISO text keeps its own day; text with an offset ("GMT+0600") gives the day at that
 * offset; text in UTC gives the UTC day; text without a zone and Date objects give the
 * local day they mean.
 */
export const toDay = (v: unknown): string => {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? '' : ymd(v.getFullYear(), v.getMonth(), v.getDate());
  const s = String(v).trim();
  const iso = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  if (iso) return iso[1];
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return s;
  const offset = /(?:GMT|UTC|\d{2}:\d{2}(?::\d{2})?\s?)([+-])(\d{2}):?(\d{2})\b/.exec(s);
  if (offset) {
    const mins = (offset[1] === '-' ? -1 : 1) * (Number(offset[2]) * 60 + Number(offset[3]));
    const at = new Date(d.getTime() + mins * 60000);
    return ymd(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate());
  }
  if (/\b(?:UTC|GMT|Z)\b/i.test(s)) return ymd(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  return ymd(d.getFullYear(), d.getMonth(), d.getDate());
};

export const DEFAULT_BASE_URL = 'https://console.faddy.app';
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', 'host.docker.internal']);

/**
 * The credential's Base URL, checked, as an origin: https on faddy.app or one of its
 * subdomains, or a local test Faddy (localhost, 127.0.0.1, ::1, host.docker.internal).
 * Empty → the default. Anything else → '' (refused: the key is never sent there).
 */
export const cleanBaseUrl = (raw: unknown): string => {
  const s = typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : '';
  if (!s) return DEFAULT_BASE_URL;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return '';
  }
  if (u.username || u.password || u.search || u.hash || (u.pathname && u.pathname !== '/')) return '';
  const host = u.hostname.toLowerCase();
  const faddy = u.protocol === 'https:' && (host === 'faddy.app' || host.endsWith('.faddy.app'));
  const local = (u.protocol === 'http:' || u.protocol === 'https:') && LOCAL_HOSTS.has(host);
  return faddy || local ? u.origin : '';
};

/** Public form links for a Faddy: console.<domain> → forms.<domain>; a local Faddy serves both. */
export const formsUrlFor = (base: string): string => {
  const u = new URL(base);
  if (u.hostname.startsWith('console.')) u.hostname = `forms.${u.hostname.slice('console.'.length)}`;
  return u.origin;
};

/** Seconds to wait from a Retry-After header (seconds); 5 when missing, at least 1. */
export const retryWait = (header: unknown): number => {
  const n = Number(Array.isArray(header) ? header[0] : header);
  return Number.isFinite(n) && n > 0 ? Math.ceil(n) : 5;
};

const coerce = (type: string | undefined, v: unknown): Json => {
  if (type === 'number' || type === 'rating' || type === 'linear_scale') {
    const n = typeof v === 'number' ? v : Number(String(v).trim());
    return Number.isFinite(n) ? n : String(v);
  }
  if (type === 'date') return toDay(v);
  if (type && LIST_TYPES.has(type)) {
    let list: unknown[] = Array.isArray(v) ? v : [];
    if (!Array.isArray(v)) {
      const s = String(v).trim();
      try {
        const parsed = s.startsWith('[') ? JSON.parse(s) : null;
        list = Array.isArray(parsed) ? parsed : s.split(',');
      } catch {
        list = s.split(',');
      }
    }
    return list.map((x) => String(x).trim()).filter(Boolean);
  }
  if (type === 'matrix') {
    if (typeof v === 'string') {
      try {
        return JSON.parse(v) as Json;
      } catch {
        return v;
      }
    }
    return (v as Json) ?? {};
  }
  return typeof v === 'string' ? v : String(v);
};

/** Mapped values → the body of `POST /forms/{id}/submissions`. Empty values are left out. */
export const answersBody = (form: FormShape | null, values: { [k: string]: unknown }, idempotencyKey?: string): Obj => {
  const types = new Map((form?.fields || []).map((f) => [f.key, f.type]));
  const answers: Obj = {};
  const hidden: Obj = {};
  for (const [k, v] of Object.entries(values || {})) {
    if (!present(v)) continue;
    if (k.startsWith(HIDDEN)) hidden[k.slice(HIDDEN.length)] = String(v);
    else answers[k] = coerce(types.get(k), v);
  }
  const body: Obj = { answers, hidden };
  const key = (idempotencyKey || '').trim();
  if (key) body.idempotency_key = key.slice(0, 255);
  return body;
};

const SCOPE_LABELS: { [k: string]: string } = {
  'forms:read': 'Read form fields',
  'submissions:read': 'Read responses',
  'submissions:write': 'Create responses',
  'webhooks:write': 'Manage webhooks',
};

const CODES: { [k: string]: string } = {
  required: 'required',
  type: 'not the right kind of value',
  option: 'not one of the options',
  too_long: 'too long',
  unknown_field: 'not a question of this form',
  not_accepted: "can't be filled through the API",
};

/** A failed API call → what happened and what to do. `form` names the questions of refused answers. */
export const errorMessage = (status: number, body: Obj | null, form?: FormShape | null): string => {
  const b = body || {};
  const code = str(b.error);
  const theirs = str(b.message);
  if (status === 401) return "Faddy didn't accept the API key. Check it in the credential, or create a new one in Faddy: Profile settings, API & AI.";
  if (code === 'insufficient_scope') {
    const label = SCOPE_LABELS[str(b.scope)] || str(b.scope);
    return `This API key doesn't have the ${label} permission. Create a key with it in Faddy: Profile settings, API & AI, API keys.`;
  }
  if (code === 'form_not_allowed')
    return "This API key is limited to some forms, and this isn't one of them. Change its forms in Faddy: Profile settings, API & AI, API keys, Forms.";
  if (code === 'key_owner_left') return 'The person who created this API key is no longer in the workspace. Create a new key.';
  if (code === 'workspace_unavailable') return 'This Faddy workspace is paused. Ask its owner to contact Faddy support.';
  if (code === 'too_many_hooks_for_key')
    return "This API key already has 10 active webhooks on this form (one per active workflow), the most it can have. Deactivate a workflow that watches this form, or remove a webhook in the form's Integrations tab.";
  if (code === 'too_many_webhooks')
    return "This form has 20 integrations, the most it can have. Deactivate a workflow that watches this form, or remove an integration in the form's Integrations tab.";
  if (code === 'invalid_answers') {
    const labels = new Map((form?.fields || []).map((f) => [f.key, f.label]));
    const fields = isObj(b.fields) ? b.fields : {};
    const parts = Object.entries(fields).map(([k, e]) => {
      const name = k.startsWith('hidden:') ? `Hidden field ${k.slice(7)}` : labels.get(k) || k;
      const c = isObj(e) ? str(e.code) : '';
      return `${name}: ${CODES[c] || c || 'not accepted'}`;
    });
    return `Faddy didn't accept these answers.${parts.length ? ` ${parts.join('; ')}.` : ''}`;
  }
  if (status === 404) return "Faddy can't find that form. It may have been deleted or unpublished, or it's in a workspace this API key can't use.";
  if (status === 429) {
    const wait = typeof b.retry_after === 'number' ? b.retry_after : 60;
    return `Faddy asked to slow down: an API key may make 60 requests a minute. Try again in ${wait} seconds, or run fewer items at once.`;
  }
  if (status >= 500) return `Faddy couldn't answer just now (HTTP ${status}). Try again in a minute.`;
  return theirs || `Faddy answered ${status}${code ? ` (${code})` : ''}.`;
};

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Does a Response answer `question` with `value` (exact, any case; any list item; hidden fields and scores too)? */
export const matches = (response: Obj, question: string, value: string): boolean => {
  const want = String(value).trim().toLowerCase();
  for (const src of [response.answers, response.hidden, response.scores]) {
    if (!isObj(src) || !(question in src)) continue;
    const v = src[question];
    const list = Array.isArray(v) ? v : [v];
    if (list.some((x) => x !== null && typeof x !== 'object' && String(x).trim().toLowerCase() === want)) return true;
  }
  const text = isObj(response.answer_text) ? response.answer_text[question] : undefined;
  return text !== undefined && String(text).trim().toLowerCase() === want;
};
