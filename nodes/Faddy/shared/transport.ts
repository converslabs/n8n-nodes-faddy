// Calls to the Faddy API with the "Faddy API" credential, and the lists both nodes share.

import type {
  IDataObject,
  IExecuteFunctions,
  IHookFunctions,
  IHttpRequestMethods,
  ILoadOptionsFunctions,
  INodeListSearchResult,
  INodePropertyOptions,
} from 'n8n-workflow';
import { NodeApiError, NodeOperationError, sleep } from 'n8n-workflow';

import { DEFAULT_BASE_URL, cleanBaseUrl, errorMessage, formsUrlFor, retryWait } from './fields';
import type { FormShape, Obj } from './normalize';

type Ctx = IExecuteFunctions | IHookFunctions | ILoadOptionsFunctions;

export const CREDENTIAL = 'faddyApi';

export interface ApiAnswer {
  statusCode: number;
  body: Obj | null;
  headers: { [k: string]: unknown };
}

/** The credential's Faddy, checked: https on faddy.app, or a local test Faddy. Anything else is refused before the key is sent. */
export async function baseUrl(this: Ctx): Promise<string> {
  const creds = await this.getCredentials(CREDENTIAL);
  const base = cleanBaseUrl(creds.baseUrl);
  if (!base) {
    throw new NodeOperationError(
      this.getNode(),
      `The Faddy credential's Base URL must be an https address on faddy.app (or a local test Faddy). Leave it empty for ${DEFAULT_BASE_URL}.`,
    );
  }
  return base;
}

/** Public form links for the credential's Faddy (https://forms.faddy.app in production). */
export async function formsUrl(this: Ctx): Promise<string> {
  return formsUrlFor(await baseUrl.call(this));
}

const safeJson = (s: string): unknown => {
  try {
    return s ? JSON.parse(s) : null;
  } catch {
    return { message: s };
  }
};

/** At most this long in total is spent waiting on 429s within one call; longer waits fail with the wait in the message. */
export const MAX_WAIT_SECONDS = 30;

/** One API call. Answers `{statusCode, body}` without throwing for HTTP errors. Waits and retries on 429 within MAX_WAIT_SECONDS. */
export async function faddyCall(this: Ctx, method: IHttpRequestMethods, path: string, qs?: IDataObject, body?: IDataObject): Promise<ApiAnswer> {
  const url = `${await baseUrl.call(this)}/api/v1${path}`;
  let waited = 0;
  for (;;) {
    const res = (await this.helpers.httpRequestWithAuthentication.call(this, CREDENTIAL, {
      method,
      url,
      qs,
      body,
      json: true,
      returnFullResponse: true,
      ignoreHttpStatusErrors: true,
    })) as { statusCode: number; body: unknown; headers?: { [k: string]: unknown } };
    const parsed = typeof res.body === 'string' ? safeJson(res.body) : res.body;
    const answer: ApiAnswer = { statusCode: res.statusCode, body: (parsed as Obj) ?? null, headers: res.headers || {} };
    if (answer.statusCode !== 429) return answer;
    const wait = retryWait(answer.headers['retry-after']);
    if (waited + wait > MAX_WAIT_SECONDS) return { ...answer, body: { ...(answer.body || {}), retry_after: wait } };
    waited += wait;
    await sleep(wait * 1000);
  }
}

/** One API call that must succeed: a readable NodeApiError otherwise. */
export async function faddyRequest(
  this: Ctx,
  method: IHttpRequestMethods,
  path: string,
  qs?: IDataObject,
  body?: IDataObject,
  opts: { form?: FormShape | null; itemIndex?: number } = {},
): Promise<Obj | null> {
  const res = await faddyCall.call(this, method, path, qs, body);
  if (res.statusCode >= 400) throw apiError(this, res, opts);
  return res.body;
}

export const apiError = (ctx: Ctx, res: ApiAnswer, opts: { form?: FormShape | null; itemIndex?: number } = {}) =>
  new NodeApiError(ctx.getNode(), (res.body || {}) as IDataObject as never, {
    message: errorMessage(res.statusCode, res.body, opts.form),
    httpCode: String(res.statusCode),
    itemIndex: opts.itemIndex,
  });

/** `GET /forms/{id}`: the published form's questions, or null when it isn't published. */
export async function formShape(this: Ctx, formId: string, itemIndex?: number): Promise<FormShape | null> {
  const res = await faddyCall.call(this, 'GET', `/forms/${encodeURIComponent(formId)}`);
  if (res.statusCode === 404) return null;
  if (res.statusCode >= 400) throw apiError(this, res, { itemIndex });
  return res.body as unknown as FormShape;
}

/** Forms of the key (or of one workspace), newest edit first, following the cursor up to `max`. */
export async function allForms(
  this: Ctx,
  opts: { workspaceId?: string; status?: 'draft' | 'published'; q?: string; max?: number; itemIndex?: number } = {},
): Promise<Obj[]> {
  const out: Obj[] = [];
  let cursor: string | undefined;
  const max = opts.max ?? 1000;
  do {
    const qs: IDataObject = { limit: Math.min(100, Math.max(1, max - out.length)) };
    if (cursor) qs.cursor = cursor;
    if (opts.workspaceId) qs.workspace_id = opts.workspaceId;
    if (opts.status) qs.status = opts.status;
    if (opts.q) qs.q = opts.q;
    const page = (await faddyRequest.call(this, 'GET', '/forms', qs, undefined, { itemIndex: opts.itemIndex })) || {};
    out.push(...((page.items as Obj[]) || []));
    cursor = typeof page.next_cursor === 'string' ? page.next_cursor : undefined;
  } while (cursor && out.length < max);
  return out.slice(0, max);
}

const formName = (f: Obj): string => (f.status === 'published' ? String(f.title || 'Untitled form') : `${f.title || 'Untitled form'} (draft)`);

/** The form id of a plain or resource-locator parameter, as the list and mapper methods see it. */
export const formIdOf = (ctx: ILoadOptionsFunctions): string => {
  const v = ctx.getCurrentNodeParameter('formId', { extractValue: true });
  return typeof v === 'string' ? v : '';
};

const workspaceOf = (ctx: ILoadOptionsFunctions): string | undefined => {
  const ws = ctx.getCurrentNodeParameter('workspaceId');
  return typeof ws === 'string' && ws ? ws : undefined;
};

export async function getWorkspaces(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
  const data = (await faddyRequest.call(this, 'GET', '/workspaces')) || {};
  return ((data.items as Obj[]) || []).map((w) => ({ name: String(w.name), value: String(w.id) }));
}

/** The form picker's list (searchable), for the trigger and the actions. Published only for Create. */
async function searchFormsOf(
  ctx: ILoadOptionsFunctions,
  filter: string | undefined,
  paginationToken: string | undefined,
  published: boolean,
): Promise<INodeListSearchResult> {
  const qs: IDataObject = { limit: 100 };
  if (paginationToken) qs.cursor = paginationToken;
  if (filter) qs.q = filter;
  if (published) qs.status = 'published';
  const ws = workspaceOf(ctx);
  if (ws) qs.workspace_id = ws;
  const page = (await faddyRequest.call(ctx, 'GET', '/forms', qs)) || {};
  const base = await baseUrl.call(ctx);
  return {
    results: ((page.items as Obj[]) || []).map((f) => ({ name: formName(f), value: String(f.id), url: `${base}/forms/${f.id}` })),
    paginationToken: typeof page.next_cursor === 'string' ? page.next_cursor : undefined,
  };
}

export async function searchForms(this: ILoadOptionsFunctions, filter?: string, paginationToken?: string): Promise<INodeListSearchResult> {
  return searchFormsOf(this, filter, paginationToken, false);
}

export async function searchPublishedForms(this: ILoadOptionsFunctions, filter?: string, paginationToken?: string): Promise<INodeListSearchResult> {
  return searchFormsOf(this, filter, paginationToken, true);
}

export async function getQuestions(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
  const formId = formIdOf(this);
  if (!formId) return [];
  const form = await formShape.call(this, formId);
  const out: INodePropertyOptions[] = (form?.fields || []).map((f) => ({ name: f.label || f.key, value: f.key }));
  for (const h of form?.hidden || []) out.push({ name: `Hidden field: ${h}`, value: h });
  return out;
}
