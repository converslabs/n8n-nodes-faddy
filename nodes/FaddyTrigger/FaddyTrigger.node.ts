import type { IDataObject, IHookFunctions, INodeType, INodeTypeDescription, IWebhookFunctions, IWebhookResponseData } from 'n8n-workflow';
import { NodeConnectionTypes } from 'n8n-workflow';

import { formLocator } from '../Faddy/shared/properties';
import { normalizeDelivery, type Obj } from '../Faddy/shared/normalize';
import { verifySignature } from '../Faddy/shared/signature';
import { apiError, faddyCall, faddyRequest, getWorkspaces, searchForms } from '../Faddy/shared/transport';

/** Faddy's webhook events (docs/product/integrations-phase1-spec.md). */
export const EVENTS = [
  { name: 'New Response', value: 'submission.created', description: 'Someone submits a response' },
  {
    name: 'New Partial Response',
    value: 'submission.partial',
    description: "Someone leaves without finishing, about 30 minutes after their last answer. Needs Partial submissions on in the form's Settings.",
  },
  { name: 'Response Deleted', value: 'submission.deleted', description: 'A response is moved to the trash' },
  { name: 'Form Published', value: 'form.published', description: 'The form is published or republished' },
];

const SUBTITLE = `={{${JSON.stringify(Object.fromEntries(EVENTS.map((e) => [e.value, e.name])))}[$parameter["event"]]}}`;

type Static = IDataObject & { webhookId?: string; secret?: string; formId?: string; event?: string; url?: string; credentialId?: string };

const credentialIdOf = (ctx: IHookFunctions): string | undefined => {
  const c = ctx.getNode().credentials?.faddyApi;
  return c && typeof c.id === 'string' ? c.id : undefined;
};

const forget = (data: Static) => {
  for (const k of ['webhookId', 'secret', 'formId', 'event', 'url', 'credentialId']) delete data[k];
};

/** Remove one of this key's hooks. Gone already (404) is fine; anything else is an error the person sees. */
async function removeHook(ctx: IHookFunctions, id: string): Promise<'removed' | 'gone'> {
  const res = await faddyCall.call(ctx, 'DELETE', `/webhooks/${encodeURIComponent(id)}`);
  if (res.statusCode === 404) return 'gone';
  if (res.statusCode >= 400) throw apiError(ctx, res);
  return 'removed';
}

/** This key's hooks on a form (none when the form is gone or no longer allowed). */
async function hooksOn(ctx: IHookFunctions, formId: string): Promise<Obj[]> {
  const res = await faddyCall.call(ctx, 'GET', `/forms/${encodeURIComponent(formId)}/webhooks`);
  if (res.statusCode === 404 || res.statusCode === 403) return [];
  if (res.statusCode >= 400) throw apiError(ctx, res);
  return ((res.body && (res.body.items as Obj[])) || []) as Obj[];
}

/** The tag in a hook's name that says which n8n instance made it (instances can share a key and a path). */
export const instanceTag = (instanceId: string): string => `n8n ${String(instanceId || '').slice(0, 12)}`;

/** Same path as this node's webhook, whatever the host (n8n's WEBHOOK_URL changed). */
export const samePath = (hookUrl: unknown, ours: string): boolean => {
  try {
    return typeof hookUrl === 'string' && new URL(hookUrl).pathname.endsWith(new URL(ours).pathname);
  } catch {
    return false;
  }
};

export class FaddyTrigger implements INodeType {
  description: INodeTypeDescription = {
    displayName: 'Faddy Trigger',
    name: 'faddyTrigger',
    icon: { light: 'file:faddy.svg', dark: 'file:faddy.dark.svg' },
    group: ['trigger'],
    version: 1,
    subtitle: SUBTITLE,
    description: 'Starts the workflow when a Faddy form gets a response, a partial response, a deleted response or is published',
    defaults: { name: 'Faddy Trigger' },
    inputs: [],
    outputs: [NodeConnectionTypes.Main],
    credentials: [{ name: 'faddyApi', required: true }],
    webhooks: [{ name: 'default', httpMethod: 'POST', responseMode: 'onReceived', path: 'webhook' }],
    properties: [
      {
        displayName: 'Workspace Name or ID',
        name: 'workspaceId',
        type: 'options',
        typeOptions: { loadOptionsMethod: 'getWorkspaces' },
        default: '',
        description:
          'Only to narrow the form list when your key reaches several workspaces. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
      },
      formLocator('searchForms', 'The form to watch'),
      {
        displayName: 'Event',
        name: 'event',
        type: 'options',
        options: EVENTS,
        default: 'submission.created',
        description: 'What starts the workflow',
      },
    ],
  };

  methods = { loadOptions: { getWorkspaces }, listSearch: { searchForms } };

  webhookMethods = {
    default: {
      /** True only for this key's active hook with this node's URL and event; a stale one is removed. */
      async checkExists(this: IHookFunctions): Promise<boolean> {
        const data = this.getWorkflowStaticData('node') as Static;
        if (!data.webhookId) return false;
        const credentialId = credentialIdOf(this);
        if (data.credentialId && credentialId && data.credentialId !== credentialId) {
          this.logger.warn(
            `Faddy Trigger: the credential changed. The webhook ${data.webhookId} made with the previous API key can't be removed with this one: remove it in Faddy (the form's Integrations tab) or revoke the old key.`,
          );
          forget(data);
          return false;
        }
        const formId = this.getNodeParameter('formId', '', { extractValue: true }) as string;
        const event = this.getNodeParameter('event') as string;
        const url = this.getNodeWebhookUrl('default') as string;
        if (data.formId && data.formId !== formId) {
          await removeHook(this, data.webhookId);
          forget(data);
          return false;
        }
        const hook = (await hooksOn(this, formId)).find((h) => h.id === data.webhookId);
        if (!hook) {
          forget(data);
          return false;
        }
        const events = Array.isArray(hook.events) ? hook.events : [];
        if (hook.url !== url || hook.status !== 'active' || events.length !== 1 || events[0] !== event) {
          await removeHook(this, data.webhookId);
          forget(data);
          return false;
        }
        return true;
      },
      /** Removes this instance's leftover hooks for this node (any host), then subscribes. */
      async create(this: IHookFunctions): Promise<boolean> {
        const formId = this.getNodeParameter('formId', '', { extractValue: true }) as string;
        const event = this.getNodeParameter('event') as string;
        const url = this.getNodeWebhookUrl('default') as string;
        // Only this instance's leftovers: another n8n (staging, an imported copy of this workflow)
        // shares the path and maybe the key, and its hooks are none of this node's business.
        const data0 = this.getWorkflowStaticData('node') as Static;
        const tag = instanceTag(this.getInstanceId());
        for (const h of await hooksOn(this, formId)) {
          const ours = h.id === data0.webhookId || (data0.url && h.url === data0.url) || String(h.name || '').endsWith(`· ${tag}`);
          if (ours && samePath(h.url, url)) await removeHook(this, String(h.id));
        }
        const label = EVENTS.find((e) => e.value === event)?.name || event;
        const hook = (await faddyRequest.call(this, 'POST', `/forms/${encodeURIComponent(formId)}/webhooks`, undefined, {
          url,
          events: [event],
          name: `n8n: ${label} · ${tag}`,
        })) as Obj;
        const data = this.getWorkflowStaticData('node') as Static;
        data.webhookId = String(hook.id);
        data.secret = String(hook.secret);
        data.formId = formId;
        data.event = event;
        data.url = url;
        const credentialId = credentialIdOf(this);
        if (credentialId) data.credentialId = credentialId;
        return true;
      },
      /** Removes the hook. A failure is an error, never a silent leftover. */
      async delete(this: IHookFunctions): Promise<boolean> {
        const data = this.getWorkflowStaticData('node') as Static;
        if (data.webhookId) {
          const changed = data.credentialId && credentialIdOf(this) && data.credentialId !== credentialIdOf(this);
          const result = await removeHook(this, data.webhookId);
          if (result === 'gone' && changed) {
            this.logger.warn(
              `Faddy Trigger: the webhook ${data.webhookId} was made with another API key, so this one can't remove it. Remove it in Faddy (the form's Integrations tab) or revoke the old key.`,
            );
          }
        }
        forget(data);
        return true;
      },
    },
  };

  async webhook(this: IWebhookFunctions): Promise<IWebhookResponseData> {
    const data = this.getWorkflowStaticData('node') as Static;
    const req = this.getRequestObject();
    if (!req.rawBody && typeof req.readRawBody === 'function') await req.readRawBody();
    const raw: string | undefined = req.rawBody ? Buffer.from(req.rawBody).toString('utf8') : undefined;
    const header = this.getHeaderData()['faddy-signature'];
    // Fail closed: only a delivery signed with this subscription's secret starts the workflow.
    if (!data.secret || raw === undefined || !verifySignature(data.secret, Array.isArray(header) ? header[0] : header, raw)) {
      this.getResponseObject().status(401).send('Invalid or missing Faddy-Signature');
      return { noWebhookResponse: true };
    }
    const body = this.getBodyData() as IDataObject;
    const event = this.getNodeParameter('event') as string;
    if (body.event && body.event !== event) return {};
    const delivery = this.getHeaderData()['faddy-delivery'];
    return {
      workflowData: [this.helpers.returnJsonArray([normalizeDelivery(body as Obj, Array.isArray(delivery) ? delivery[0] : delivery) as IDataObject])],
    };
  }
}
