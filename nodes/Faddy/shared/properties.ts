import type { INodeProperties } from 'n8n-workflow';

/** The form picker: a searchable list of the key's forms, or an ID. */
export const formLocator = (
  searchListMethod: 'searchForms' | 'searchPublishedForms',
  description: string,
  displayOptions?: INodeProperties['displayOptions'],
): INodeProperties => ({
  displayName: 'Form',
  name: 'formId',
  type: 'resourceLocator',
  default: { mode: 'list', value: '' },
  required: true,
  description,
  modes: [
    {
      displayName: 'From List',
      name: 'list',
      type: 'list',
      typeOptions: { searchListMethod, searchable: true },
    },
    {
      displayName: 'ID',
      name: 'id',
      type: 'string',
      placeholder: 'k3Jd9a',
      validation: [{ type: 'regex', properties: { regex: '^[A-Za-z0-9_-]{1,64}$', errorMessage: 'Not a valid Faddy form ID' } }],
    },
  ],
  ...(displayOptions ? { displayOptions } : {}),
});
