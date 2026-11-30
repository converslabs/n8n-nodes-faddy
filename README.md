# n8n-nodes-faddy

n8n community nodes for [Faddy](https://faddy.app), the form builder for surveys, sign-ups and feedback. Design: [docs/product/automation-apps-spec.md](../../docs/product/automation-apps-spec.md) in the Faddy repository.

| Node | What it does |
|---|---|
| **Faddy Trigger** | Starts a workflow when a form gets a **New Response**, a **New Partial Response** (someone left without finishing, about 30 minutes after their last answer; needs Partial submissions on in the form's Settings), a **Response Deleted** (moved to the trash), or is **Form Published**. Instant: activating the workflow adds a webhook to the form, deactivating it removes it; a webhook left behind by an earlier address of your n8n is removed too. Only deliveries signed by Faddy (`Faddy-Signature`) start the workflow; anything else gets 401. |
| **Faddy** | **Response → Create** (one field per question, typed; choices by their labels; optional deduplication key), **Response → Find** (by ID, or by the answer to one question, among the newest 500; completed or in trash), **Response → Get Many** (newest first; since, until, in trash). **Form → Get**, **Form → Get Many** (title contains, draft or published). Responses come simplified by default (turn **Simplify** off for every question's label and text). Usable as an AI agent tool. |

## Installation

In n8n: **Settings → Community nodes → Install**, then `n8n-nodes-faddy`. See n8n's [community nodes guide](https://docs.n8n.io/integrations/community-nodes/installation/).

## Credentials

The **Faddy API** credential takes a Faddy API key.

1. In Faddy, open **Profile settings → API & AI → API keys** and create a key.
2. Give it the permissions for what you use:

   | You use | Permissions |
   |---|---|
   | Faddy Trigger | **Manage webhooks (for Zapier, Make, n8n)** |
   | Response → Create | **Create responses** and **Read form fields** |
   | Response → Find, Get Many | **Read responses** and **Read form fields** |
   | Form → Get, Get Many | **Read form fields** |

3. Optional: limit it to **some forms**. The nodes then only see those forms.
4. Paste the key into the credential. Leave **Base URL** as `https://console.faddy.app`: only https addresses on faddy.app (and, for testing, `localhost`, `127.0.0.1` or `host.docker.internal`) are accepted, so the key is never sent anywhere else.

The key acts as you, with your role, in every workspace you belong to (the Workspace field narrows the form lists). Webhooks need an owner or editor role. Revoking the key in Faddy stops it at once and removes the webhooks it made. If you switch a Faddy Trigger to another credential, the webhook the old key made can't be removed with the new one: n8n logs a warning naming it; remove it in Faddy (the form's Integrations tab) or revoke the old key.

**When n8n's address changes** (`WEBHOOK_URL`): n8n doesn't touch webhooks when it starts, so deactivate and activate each workflow with a Faddy Trigger. The trigger then removes the hook at the old address and adds one at the new address.

**Limits.** A key may have 10 active webhooks on one form (one per active workflow with a Faddy Trigger on it), and may make 60 requests a minute. The nodes read each form once per run and, when Faddy asks them to slow down, wait (up to 30 seconds) and try again; a longer wait fails with the time to wait. For big batches, run fewer items at a time and set a **Deduplication Key** on Response → Create, so a retried batch never adds a response twice.

## Usage

**Send new responses to a sheet:** Faddy Trigger (event New Response, your form) → Google Sheets (Append row), mapping `answers.<question>` fields. Every item looks like this:

```json
{
  "id": "01937b2e-…", "event": "submission.created",
  "form_id": "k3Jd9a", "form_title": "Customer feedback", "form_version": 4,
  "created_at": "2026-11-26T10:15:01Z", "url": "https://console.faddy.app/forms/k3Jd9a/submissions?r=…",
  "answers": { "g_email": "jane@example.com", "g_plan": "Pro", "g_channels": ["Email", "Phone"], "g_grid": { "Speed": "Good" } },
  "answer_text": { "g_email": "jane@example.com", "g_plan": "Pro", "g_channels": "Email, Phone", "g_grid": "Speed: Good" },
  "scores": { "score": 7 }, "hidden": { "utm_source": "newsletter" },
  "fields": [{ "key": "g_email", "label": "Your email", "type": "email", "value": "jane@example.com", "text": "jane@example.com" }]
}
```

`delivery_id` is the same on every retry of one delivery: use it to skip repeats. Answers are keyed by the question's stable key (it never changes when the question is edited or moved); `fields` carries the question labels. Choices come as their labels, multiple choices as lists, matrices as `{row: column}`, files as `{name, size, type, url}`, quiz scores and calculated fields in `scores`.

**Add a response from another tool:** Webhook or CRM trigger → Faddy (Response → Create): pick the form, map the questions. Set **Deduplication Key** to the source record's ID so a retry never adds a second response.

**Follow up on unfinished forms:** Faddy Trigger (event New Partial Response) → Gmail.

## Develop

Node 22 or later. Dependencies stay in this folder.

```bash
cd integrations/n8n
npm ci
npm run lint        # n8n's community-node lint rules
npm test            # build, then unit tests (node --test): mapping, request bodies, errors,
                    # signatures, the trigger's checkExists/create/delete, every operation
npm run dev         # n8n with these nodes (Docker, or `n8n-node dev --external-n8n`)
```

**Live test** against Faddy's Phase 1 API on its own port and database:

```bash
# from the Faddy repo root (a slim API build first; see integrations/zapier/README.md)
integrations/dev/automation-stack.sh up        # API :8810, DB formly_automation
cd integrations/n8n && npm run test:live
integrations/dev/automation-stack.sh down
```

It creates a key with the four permissions, runs the trigger's lifecycle with a real signed delivery (and a tampered one, refused), a change of n8n's address, and every operation of the Faddy node.

**In a real n8n** (Docker, n8n 2.49.6): `npm run test:e2e` starts n8n in a container with this package, sets up an owner, the credential (and its test), and a workflow with the trigger, then checks activation, a real delivery, a forged one (401), a restart, "Listen for test event", deactivation, and a change of `WEBHOOK_URL`. It needs the stack above and Docker; see `test/e2e/n8n.test.js` for the ports. It signs in to Faddy once and keeps that session in `.logs/n8n-e2e-session.json` for later runs (the stack limits sign-in codes per IP per hour), and revokes the API key it made at the end.

## Publish (the owner)

n8n verifies a community node only when it is published from GitHub Actions with provenance.

1. Decide the GitHub organisation, then create the public repository **`<GITHUB-ORG>/n8n-nodes-faddy`** (placeholder: nothing in the package names an org yet). Copy this folder to its root, including `.github/workflows/` (`publish.yml`, `ci.yml`), and add to `package.json`:
   `"repository": {"type": "git", "url": "https://github.com/<GITHUB-ORG>/n8n-nodes-faddy.git"}` and `"bugs": {"url": "https://github.com/<GITHUB-ORG>/n8n-nodes-faddy/issues"}` (npm provenance and n8n's review both check that the repository matches).
2. Publish `https://faddy.app/integrations/n8n` (the credential's and nodes' documentation link): what this README says under Credentials and Usage.
3. **First release** (npm Trusted Publishing needs the package to exist): on npmjs.com create a granular token that may publish new packages, expiring in 7 days, and save it as the repository's Actions secret `NPM_TOKEN`. Run `npm run release` (lint, build, version bump, tag, push); the Publish workflow publishes with provenance.
4. Then on npmjs.com → `n8n-nodes-faddy` → Settings → **Trusted Publisher**: GitHub Actions, that repository, workflow `publish.yml`. Delete the `NPM_TOKEN` secret and revoke the token: later releases use the workflow's OIDC token. A trusted-publisher setup that hasn't been used expires after 2 days, so add it shortly before the next release if it lapses.
5. Check it with `npx @n8n/scan-community-package n8n-nodes-faddy`, then submit it in n8n's Creator Portal (review takes up to four weeks).

`npm publish --dry-run` (with `RELEASE_MODE=true`, as `ci.yml` runs it) shows what would be published; it passed here. The GitHub Actions release itself can only run in that repository: unverified until then.

## Licence

MIT
