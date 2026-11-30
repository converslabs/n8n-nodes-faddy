// The Response object every Faddy node puts out (docs/product/automation-apps-spec.md §3),
// built from a webhook delivery (services/api/src/webhooks/payload.rs) or from a
// GET /forms/{id}/submissions item plus the form (GET /forms/{id}). Pure: no requests.

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
export type Obj = { [k: string]: Json };

export interface FormOption {
  id: string;
  label: string;
}

export interface FormField {
  key: string;
  label: string;
  type: string;
  required?: boolean;
  options?: FormOption[];
  rows?: FormOption[];
  columns?: FormOption[];
}

export interface FormShape {
  id: string;
  title?: string;
  version?: number;
  fields?: FormField[];
  hidden?: string[];
}

interface DeliveryField {
  id: string;
  label?: string;
  type?: string;
  value?: Json;
  display?: string[];
  options?: { id: string; text: string }[];
}

const OTHER = '__other__:';
const SINGLE = new Set(['multiple_choice', 'dropdown']);
const MULTI = new Set(['checkboxes', 'multi_select', 'ranking']);
const NUMERIC = new Set(['number', 'rating', 'linear_scale']);

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

export const isAnswered = (v: unknown): boolean => {
  if (v === null || v === undefined) return false;
  if (typeof v === 'string') return v.trim() !== '';
  if (Array.isArray(v)) return v.length > 0;
  if (isObj(v)) return Object.keys(v).length > 0;
  return true;
};

const optionLabel = (options: DeliveryField['options'], v: Json): Json => {
  if (typeof v !== 'string') return v;
  if (v.startsWith(OTHER)) return v.slice(OTHER.length);
  const hit = (options || []).find((o) => o.id === v);
  return hit ? hit.text : v;
};

const toText = (v: Json | undefined): string => {
  if (v === null || v === undefined) return '';
  if (Array.isArray(v)) return v.map(toText).filter(Boolean).join(', ');
  if (isObj(v)) return JSON.stringify(v);
  return String(v);
};

const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);

/** One delivery field → [value, text] (spec §3, "answers by question type"). */
export const answerOf = (f: DeliveryField): [Json, string] => {
  const type = f.type || '';
  const v = f.value === undefined ? null : f.value;
  const display = Array.isArray(f.display) ? f.display : null;
  if (SINGLE.has(type)) {
    const value = optionLabel(f.options, v);
    return [value, display ? display.join(', ') : toText(value)];
  }
  if (MULTI.has(type)) {
    const value = (Array.isArray(v) ? v : [v]).map((x) => optionLabel(f.options, x));
    return [value, display ? display.join(', ') : value.join(', ')];
  }
  if (type === 'matrix') {
    const value: Obj = {};
    for (const line of display || []) {
      const i = line.indexOf(': ');
      if (i > 0) value[line.slice(0, i)] = line.slice(i + 2);
    }
    return [display ? value : v, display ? display.join('; ') : toText(v)];
  }
  if (type === 'file_upload') {
    const files = (Array.isArray(v) ? v : [v]).filter(isObj).map((x) => ({
      name: str(x.name, 'file'),
      size: typeof x.size === 'number' ? x.size : null,
      type: str(x.type),
      url: typeof x.url === 'string' ? x.url : null,
    }));
    return [files, files.map((x) => x.name).join(', ')];
  }
  if (type === 'signature') return [true, 'Signed'];
  if (type === 'payment') {
    const p = isObj(v) ? v : {};
    const value: Obj = {
      paid: Boolean(p.paid),
      status: str(p.status),
      amount: typeof p.amount === 'number' ? p.amount : null,
      currency: str(p.currency),
      provider: str(p.provider),
      ref: str(p.ref),
    };
    return [value, display ? display.join(', ') : `${value.amount ?? ''} ${value.currency}`.trim()];
  }
  if (NUMERIC.has(type)) {
    const n = typeof v === 'number' ? v : Number(v);
    const value = Number.isFinite(n) ? n : v;
    return [value, toText(value)];
  }
  return [v, display ? display.join(', ') : toText(v)];
};

/**
 * A webhook delivery body (or a `sample` item) → the Response object, or the Form object for
 * `form.published`. `delivery_id` (the body's, else the `Faddy-Delivery` header's) is the same
 * on every retry of one delivery, so a workflow can skip repeats.
 */
export const normalizeDelivery = (body: Obj, deliveryHeader?: string): Obj => {
  const form = isObj(body.form) ? body.form : {};
  const deliveryId = str(body.delivery_id) || deliveryHeader || null;
  if (body.event === 'form.published') {
    return {
      id: `${str(form.id)}-v${form.version}`,
      delivery_id: deliveryId,
      event: 'form.published',
      form_id: str(form.id),
      title: str(form.title),
      version: typeof form.version === 'number' ? form.version : null,
      published_at: str(form.published_at) || null,
      url: str(form.url) || null,
      editor_url: str(form.editor_url) || null,
      test: Boolean(body.test),
    };
  }
  const sub = isObj(body.submission) ? body.submission : {};
  const out: Obj = {
    id: String(sub.id ?? ''),
    event: str(body.event, 'submission.created'),
    form_id: str(form.id),
    form_title: str(form.title),
    form_version: typeof form.version === 'number' ? form.version : null,
    created_at: str(sub.created_at) || null,
  };
  if (deliveryId) out.delivery_id = deliveryId;
  if (sub.updated_at) out.updated_at = sub.updated_at;
  if (sub.deleted_at) out.deleted_at = sub.deleted_at;
  if (sub.partial) out.partial = true;
  if (sub.url) out.url = sub.url;
  if (sub.signed_in_email) out.respondent_email = sub.signed_in_email;
  out.test = Boolean(body.test);
  if (out.event === 'submission.deleted') return out;
  const answers: Obj = {};
  const text: Obj = {};
  const fields: Json[] = [];
  for (const f of Array.isArray(sub.fields) ? sub.fields : []) {
    if (!isObj(f) || typeof f.id !== 'string') continue;
    const [value, line] = answerOf(f as unknown as DeliveryField);
    answers[f.id] = value;
    text[f.id] = line;
    fields.push({ key: f.id, label: str(f.label, f.id), type: str(f.type), value, text: line });
  }
  out.answers = answers;
  out.answer_text = text;
  out.scores = isObj(sub.calculated) ? { ...sub.calculated } : {};
  out.hidden = isObj(sub.hidden) ? { ...sub.hidden } : {};
  out.fields = fields;
  if (sub.truncated) out.truncated = true;
  return out;
};

const guessType = (v: Json): string => {
  if (Array.isArray(v) && v.length && v.every((x) => isObj(x) && 'name' in x)) return 'file_upload';
  if (typeof v === 'string' && v.startsWith('data:')) return 'signature';
  if (isObj(v) && ('amountMinor' in v || 'paid' in v)) return 'payment';
  return '';
};

/** A `GET /forms/{id}/submissions` item + the form → the same Response object (labels from the form; no file bytes, no signature image). */
export const normalizeApiItem = (item: Obj, form: FormShape | null): Obj => {
  const raw = isObj(item.answers) ? item.answers : {};
  const shape = (form?.fields || []).filter((f) => f && f.key);
  const known = new Set(shape.map((f) => f.key));
  const fields: Json[] = [];
  const hidden: Obj = {};
  const calculated: Obj = {};
  for (const f of shape) {
    const v = raw[f.key];
    if (!isAnswered(v)) continue;
    const field: Obj = { id: f.key, label: f.label, type: f.type, value: v };
    if (f.options) field.options = f.options.map((o) => ({ id: o.id, text: o.label }));
    if (f.type === 'matrix' && isObj(v)) {
      const rows = new Map((f.rows || []).map((r) => [r.id, r.label]));
      const cols = new Map((f.columns || []).map((c) => [c.id, c.label]));
      const col = (c: Json) => (typeof c === 'string' ? cols.get(c) || (c.startsWith(OTHER) ? c.slice(OTHER.length) : c) : toText(c));
      field.display = Object.entries(v).map(([r, c]) => `${rows.get(r) || r}: ${Array.isArray(c) ? c.map(col).join(', ') : col(c)}`);
    }
    fields.push(field);
  }
  for (const [k, v] of Object.entries(raw)) {
    if (!isAnswered(v) || known.has(k)) continue;
    if (k.startsWith('hidden:')) hidden[k.slice(7)] = v;
    else if (k.startsWith('calc:')) calculated[k.slice(5)] = v;
    else fields.push({ id: k, label: k, type: guessType(v), value: v });
  }
  const out = normalizeDelivery({
    event: 'submission.created',
    test: false,
    form: { id: form?.id || '', title: form?.title || '', version: typeof item.form_version === 'number' ? item.form_version : null },
    submission: { id: item.id ?? null, created_at: item.created_at ?? null, fields, hidden, calculated },
  });
  if (item.status) out.status = item.status;
  return out;
};

/** "Simplify": the answers without the per-question `fields` list and the text copies. */
export const simplify = (r: Obj): Obj => {
  const out: Obj = {};
  for (const k of ['id', 'event', 'status', 'form_id', 'form_title', 'created_at', 'url', 'respondent_email', 'answers', 'scores', 'hidden']) {
    if (k in r) out[k] = r[k];
  }
  return out;
};
