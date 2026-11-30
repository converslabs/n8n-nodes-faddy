import type {
  IDataObject,
  IExecuteFunctions,
  ILoadOptionsFunctions,
  INodeExecutionData,
  INodeProperties,
  INodeType,
  INodeTypeDescription,
  ResourceMapperFields,
} from 'n8n-workflow';
import { NodeApiError, NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';

import { answersBody, mapperFields, matches } from './shared/fields';
import { normalizeApiItem, simplify, type FormShape, type Obj } from './shared/normalize';
import { formLocator } from './shared/properties';
import { allForms, faddyRequest, formIdOf, formShape, formsUrl, getQuestions, getWorkspaces, searchForms, searchPublishedForms } from './shared/transport';

/** Find reads at most this many of the newest responses (docs/product/automation-apps-spec.md D10). */
export const FIND_MAX = 500;

const show = (resource: string, operation: string[]) => ({ show: { resource: [resource], operation } });

const workspacePicker = (ops: string[], resource: string): INodeProperties => ({
  displayName: 'Workspace Name or ID',
  name: 'workspaceId',
  type: 'options',
  typeOptions: { loadOptionsMethod: 'getWorkspaces' },
  default: '',
  description:
    'Only to narrow the form list when your key reaches several workspaces. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
  displayOptions: show(resource, ops),
});

const limitFields = (resource: string, op: string): INodeProperties[] => [
  {
    displayName: 'Return All',
    name: 'returnAll',
    type: 'boolean',
    default: false,
    description: 'Whether to return all results or only up to a given limit',
    displayOptions: show(resource, [op]),
  },
  {
    displayName: 'Limit',
    name: 'limit',
    type: 'number',
    typeOptions: { minValue: 1 },
    default: 50,
    description: 'Max number of results to return',
    displayOptions: { show: { resource: [resource], operation: [op], returnAll: [false] } },
  },
];

const simplifyField = (ops: string[]): INodeProperties => ({
  displayName: 'Simplify',
  name: 'simplify',
  type: 'boolean',
  default: true,
  description: 'Whether to return only the answers, scores and hidden fields, without the per-question details and text copies',
  displayOptions: show('response', ops),
});

const statusOption: INodeProperties = {
  displayName: 'Status',
  name: 'status',
  type: 'options',
  options: [
    { name: 'Completed', value: 'completed' },
    { name: 'In Trash', value: 'trashed' },
  ],
  default: 'completed',
};

export class Faddy implements INodeType {
  description: INodeTypeDescription = {
    displayName: 'Faddy',
    name: 'faddy',
    icon: { light: 'file:faddy.svg', dark: 'file:faddy.dark.svg' },
    group: ['transform'],
    version: 1,
    subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
    description: 'Create and find responses and forms in Faddy',
    defaults: { name: 'Faddy' },
    usableAsTool: true,
    inputs: [NodeConnectionTypes.Main],
    outputs: [NodeConnectionTypes.Main],
    credentials: [{ name: 'faddyApi', required: true }],
    properties: [
      {
        displayName: 'Resource',
        name: 'resource',
        type: 'options',
        noDataExpression: true,
        options: [
          { name: 'Response', value: 'response' },
          { name: 'Form', value: 'form' },
        ],
        default: 'response',
      },
      {
        displayName: 'Operation',
        name: 'operation',
        type: 'options',
        noDataExpression: true,
        displayOptions: { show: { resource: ['response'] } },
        options: [
          { name: 'Create', value: 'create', action: 'Create response', description: 'Add a response to a form, as if someone had filled it in' },
          { name: 'Find', value: 'find', action: 'Find response', description: 'Find a response by its ID or by an answer, among the newest 500' },
          { name: 'Get Many', value: 'getAll', action: 'Get many responses', description: 'Get the responses of a form, newest first' },
        ],
        default: 'create',
      },
      {
        displayName: 'Operation',
        name: 'operation',
        type: 'options',
        noDataExpression: true,
        displayOptions: { show: { resource: ['form'] } },
        options: [
          { name: 'Get', value: 'get', action: 'Get form', description: 'Get a form: its title, status, response count and links' },
          { name: 'Get Many', value: 'getAll', action: 'Get many forms', description: 'Get forms, most recently edited first' },
        ],
        default: 'getAll',
      },

      // ------------------------------------------------ response
      workspacePicker(['create', 'find', 'getAll'], 'response'),
      formLocator('searchPublishedForms', 'A published form', show('response', ['create'])),
      formLocator('searchForms', 'The form whose responses to read', show('response', ['find', 'getAll'])),
      {
        displayName: 'Answers',
        name: 'answers',
        type: 'resourceMapper',
        noDataExpression: true,
        default: { mappingMode: 'defineBelow', value: null },
        required: true,
        typeOptions: {
          loadOptionsDependsOn: ['formId.value'],
          resourceMapper: {
            resourceMapperMethod: 'getFields',
            mode: 'add',
            fieldWords: { singular: 'question', plural: 'questions' },
            addAllFields: true,
            multiKeyMatch: false,
            supportAutoMap: true,
          },
        },
        displayOptions: show('response', ['create']),
      },
      {
        displayName: 'Options',
        name: 'options',
        type: 'collection',
        placeholder: 'Add option',
        default: {},
        displayOptions: show('response', ['create']),
        options: [
          {
            displayName: 'Deduplication Key',
            name: 'idempotencyKey',
            type: 'string',
            default: '',
            description:
              'A value that is unique per response, for example the ID of the record that started this workflow. If the node runs again with the same value within 24 hours, Faddy returns the first response instead of adding a second. Recommended for batches.',
          },
        ],
      },
      {
        displayName: 'Find By',
        name: 'findBy',
        type: 'options',
        options: [
          { name: 'Answer', value: 'answer', description: 'The newest response whose answer to a question equals a value' },
          { name: 'Response ID', value: 'id', description: 'The response with this ID, if it is among the newest 500' },
        ],
        default: 'answer',
        displayOptions: show('response', ['find']),
      },
      {
        displayName: 'Response ID',
        name: 'responseId',
        type: 'string',
        required: true,
        default: '',
        description: 'The newest 500 responses with the chosen status are searched',
        displayOptions: { show: { resource: ['response'], operation: ['find'], findBy: ['id'] } },
      },
      {
        displayName: 'Question Name or ID',
        name: 'question',
        type: 'options',
        typeOptions: { loadOptionsMethod: 'getQuestions', loadOptionsDependsOn: ['formId.value'] },
        required: true,
        default: '',
        description: 'Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>',
        displayOptions: { show: { resource: ['response'], operation: ['find'], findBy: ['answer'] } },
      },
      {
        displayName: 'Answer',
        name: 'value',
        type: 'string',
        required: true,
        default: '',
        description: `The answer to look for. Case does not matter. The newest ${FIND_MAX} responses are searched.`,
        displayOptions: { show: { resource: ['response'], operation: ['find'], findBy: ['answer'] } },
      },
      {
        displayName: 'Options',
        name: 'findOptions',
        type: 'collection',
        placeholder: 'Add option',
        default: {},
        displayOptions: show('response', ['find']),
        options: [statusOption],
      },
      ...limitFields('response', 'getAll'),
      {
        displayName: 'Filters',
        name: 'filters',
        type: 'collection',
        placeholder: 'Add filter',
        default: {},
        displayOptions: show('response', ['getAll']),
        options: [
          { displayName: 'Since', name: 'since', type: 'dateTime', default: '', description: 'Only responses submitted at or after this time' },
          { displayName: 'Until', name: 'until', type: 'dateTime', default: '', description: 'Only responses submitted before this time' },
          statusOption,
        ],
      },
      simplifyField(['find', 'getAll']),

      // ------------------------------------------------ form
      workspacePicker(['get', 'getAll'], 'form'),
      formLocator('searchForms', 'The form', show('form', ['get'])),
      {
        displayName: 'Filters',
        name: 'filters',
        type: 'collection',
        placeholder: 'Add filter',
        default: {},
        displayOptions: show('form', ['getAll']),
        options: [
          { displayName: 'Title Contains', name: 'q', type: 'string', default: '', description: 'Part of the form title. Case does not matter.' },
          {
            displayName: 'Status',
            name: 'status',
            type: 'options',
            options: [
              { name: 'Draft', value: 'draft' },
              { name: 'Published', value: 'published' },
            ],
            default: 'published',
          },
        ],
      },
      ...limitFields('form', 'getAll'),
    ],
  };

  methods = {
    loadOptions: { getWorkspaces, getQuestions },
    listSearch: { searchForms, searchPublishedForms },
    resourceMapping: {
      async getFields(this: ILoadOptionsFunctions): Promise<ResourceMapperFields> {
        const formId = formIdOf(this);
        if (!formId) return { fields: [], emptyFieldsNotice: 'Pick a published form first' };
        const form = await formShape.call(this, formId);
        if (!form) return { fields: [], emptyFieldsNotice: 'This form is not published, so it does not take responses yet' };
        return { fields: mapperFields(form) };
      },
    },
  };

  async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
    const items = this.getInputData();
    const out: INodeExecutionData[] = [];
    // One GET /forms/{id} per form per run, however many items use it (the key may make 60 requests a minute).
    const forms = new Map<string, Promise<FormShape | null>>();
    const shapeOf = (formId: string, i: number) => {
      if (!forms.has(formId)) {
        const read = formShape.call(this, formId, i);
        forms.set(formId, read);
        // A failed read (a 5xx, a long 429) isn't kept: the next item tries again.
        read.catch(() => forms.delete(formId));
      }
      return forms.get(formId) as Promise<FormShape | null>;
    };
    for (let i = 0; i < items.length; i++) {
      try {
        const resource = this.getNodeParameter('resource', i) as string;
        const operation = this.getNodeParameter('operation', i) as string;
        const rows = await run.call(this, resource, operation, i, shapeOf);
        for (const json of rows) out.push({ json, pairedItem: { item: i } });
      } catch (error) {
        if (this.continueOnFail()) {
          out.push({ json: { error: (error as Error).message }, pairedItem: { item: i } });
          continue;
        }
        // Faddy's own errors are already readable NodeApiErrors; anything else is wrapped.
        const known = error instanceof NodeApiError || error instanceof NodeOperationError;
        throw known ? error : new NodeOperationError(this.getNode(), error as Error, { itemIndex: i });
      }
    }
    return [out];
  }
}

type ShapeOf = (formId: string, i: number) => Promise<FormShape | null>;

async function run(this: IExecuteFunctions, resource: string, operation: string, i: number, shapeOf: ShapeOf): Promise<IDataObject[]> {
  const opts = { itemIndex: i };
  const links = await formsUrl.call(this);
  const formOut = (f: Obj): IDataObject => ({ ...(f as IDataObject), url: f.status === 'published' ? `${links}/r/${f.id}` : null });
  const formId = () => this.getNodeParameter('formId', i, '', { extractValue: true }) as string;

  if (resource === 'form' && operation === 'get') {
    const page = (await faddyRequest.call(this, 'GET', '/forms', { ids: formId() }, undefined, opts)) || {};
    const form = ((page.items as Obj[]) || [])[0];
    if (!form) throw new NodeOperationError(this.getNode(), "Faddy can't find that form, or this API key can't use it.", { itemIndex: i });
    return [formOut(form)];
  }
  if (resource === 'form' && operation === 'getAll') {
    const filters = this.getNodeParameter('filters', i, {}) as IDataObject;
    const returnAll = this.getNodeParameter('returnAll', i) as boolean;
    const max = returnAll ? 10000 : (this.getNodeParameter('limit', i) as number);
    const status = filters.status === 'draft' || filters.status === 'published' ? filters.status : undefined;
    const forms = await allForms.call(this, {
      workspaceId: (this.getNodeParameter('workspaceId', i, '') as string) || undefined,
      status,
      q: (filters.q as string) || undefined,
      max,
      itemIndex: i,
    });
    return forms.map(formOut);
  }

  const id = formId();
  const path = `/forms/${encodeURIComponent(id)}/submissions`;
  if (operation === 'create') {
    const form = await shapeOf(id, i);
    if (!form)
      throw new NodeOperationError(this.getNode(), 'This form is not published, so it does not take responses. Publish it in Faddy first.', { itemIndex: i });
    const mapped = this.getNodeParameter('answers', i) as { value: IDataObject | null };
    const options = this.getNodeParameter('options', i, {}) as IDataObject;
    const body = answersBody(form, mapped.value || {}, options.idempotencyKey as string | undefined);
    const res = (await faddyRequest.call(this, 'POST', path, undefined, body as IDataObject, { form, itemIndex: i })) || {};
    return [{ id: res.submission_id as string, form_id: id, form_title: form.title || '', replayed: Boolean(res.replayed) }];
  }

  const form = (await shapeOf(id, i)) || { id };
  const shaped = (r: Obj): IDataObject => ((this.getNodeParameter('simplify', i, true) as boolean) ? simplify(r) : r) as IDataObject;
  if (operation === 'find') {
    const findBy = this.getNodeParameter('findBy', i) as string;
    const findOptions = this.getNodeParameter('findOptions', i, {}) as IDataObject;
    const responseId = findBy === 'id' ? (this.getNodeParameter('responseId', i) as string).trim() : '';
    const question = findBy === 'answer' ? (this.getNodeParameter('question', i) as string) : '';
    const value = findBy === 'answer' ? (this.getNodeParameter('value', i) as string) : '';
    let cursor: string | undefined;
    let seen = 0;
    do {
      const qs: IDataObject = { limit: 100 };
      if (cursor) qs.cursor = cursor;
      if (findOptions.status) qs.status = findOptions.status;
      const page = (await faddyRequest.call(this, 'GET', path, qs, undefined, opts)) || {};
      for (const item of (page.items as Obj[]) || []) {
        seen += 1;
        if (responseId && item.id !== responseId) continue;
        const r = normalizeApiItem(item, form);
        if (responseId || matches(r, question, value)) return [shaped(r)];
      }
      cursor = typeof page.next_cursor === 'string' ? page.next_cursor : undefined;
    } while (cursor && seen < FIND_MAX);
    return [];
  }

  // getAll
  const filters = this.getNodeParameter('filters', i, {}) as IDataObject;
  const returnAll = this.getNodeParameter('returnAll', i) as boolean;
  const max = returnAll ? Infinity : (this.getNodeParameter('limit', i) as number);
  const out: IDataObject[] = [];
  let cursor: string | undefined;
  do {
    const qs: IDataObject = { limit: Math.min(100, max - out.length) };
    if (cursor) qs.cursor = cursor;
    if (filters.status) qs.status = filters.status;
    if (filters.since) qs.since = new Date(filters.since as string).toISOString();
    if (filters.until) qs.until = new Date(filters.until as string).toISOString();
    const page = (await faddyRequest.call(this, 'GET', path, qs, undefined, opts)) || {};
    for (const item of (page.items as Obj[]) || []) if (out.length < max) out.push(shaped(normalizeApiItem(item, form)));
    cursor = typeof page.next_cursor === 'string' ? page.next_cursor : undefined;
  } while (cursor && out.length < max);
  return out;
}
