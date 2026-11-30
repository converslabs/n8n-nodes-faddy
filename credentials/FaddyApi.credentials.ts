import type { IAuthenticateGeneric, Icon, ICredentialTestRequest, ICredentialType, INodeProperties } from 'n8n-workflow';

const B = '(String($credentials.baseUrl || "").trim().replace(/\\/+$/, "") || "https://console.faddy.app")';
const BASE = `(/^https:\\/\\/([a-z0-9-]+\\.)*faddy\\.app(:[0-9]+)?$/i.test(${B}) || /^https?:\\/\\/(localhost|127\\.0\\.0\\.1|\\[::1\\]|host\\.docker\\.internal)(:[0-9]+)?$/i.test(${B}))`;
const BASE_EXPR = B;

export class FaddyApi implements ICredentialType {
  name = 'faddyApi';

  displayName = 'Faddy API';

  icon: Icon = { light: 'file:../nodes/Faddy/faddy.svg', dark: 'file:../nodes/Faddy/faddy.dark.svg' };

  documentationUrl = 'https://faddy.app/integrations/n8n';

  properties: INodeProperties[] = [
    {
      displayName: 'API Key',
      name: 'apiKey',
      type: 'string',
      typeOptions: { password: true },
      default: '',
      required: true,
      description:
        'Create one in Faddy: Profile settings, API & AI, API keys. Give it the permissions Read form fields, Read responses, Create responses and Manage webhooks. You can limit it to some forms.',
    },
    {
      displayName: 'Base URL',
      name: 'baseUrl',
      type: 'string',
      default: 'https://console.faddy.app',
      description: 'Leave as is. Only https addresses on faddy.app (or a local test Faddy on localhost) are accepted, so the key never goes anywhere else.',
    },
  ];

  authenticate: IAuthenticateGeneric = {
    type: 'generic',
    properties: {
      headers: {
        Authorization: '=Bearer {{$credentials.apiKey}}',
      },
    },
  };

  // The same rule as the nodes (shared/fields.ts cleanBaseUrl): https on faddy.app, or a local
  // test Faddy; empty = the default. Any other address is never sent the key: the test goes to
  // a path on console.faddy.app that answers 404, so the credential shows as failing.
  test: ICredentialTestRequest = {
    request: {
      baseURL: `={{ ${BASE} ? ${BASE_EXPR} + "/api/v1" : "https://console.faddy.app/api/v1/invalid-base-url" }}`,
      url: '/workspaces',
    },
  };
}
