'use strict';

// Faddy's real shapes: GET /forms/{id} and a webhook delivery (services/api/src/webhooks/payload.rs).

const form = {
  id: 'k3Jd9a',
  title: 'Customer feedback',
  version: 4,
  fields: [
    { key: 'g_name', label: 'Your name', type: 'short_answer', required: true },
    { key: 'g_bio', label: 'About you', type: 'long_answer', required: false },
    { key: 'g_age', label: 'Age', type: 'number', required: false },
    { key: 'g_stars', label: 'Stars', type: 'rating', required: false },
    { key: 'g_day', label: 'Start date', type: 'date', required: false },
    {
      key: 'g_plan',
      label: 'Plan',
      type: 'multiple_choice',
      required: false,
      options: [
        { id: 'o1', label: 'Free' },
        { id: 'o2', label: 'Pro' },
      ],
    },
    {
      key: 'g_tags',
      label: 'Channels',
      type: 'checkboxes',
      required: false,
      options: [
        { id: 'c1', label: 'Email' },
        { id: 'c2', label: 'Phone' },
      ],
    },
    {
      key: 'g_grid',
      label: 'Rate us',
      type: 'matrix',
      required: false,
      rows: [
        { id: 'w1', label: 'Speed' },
        { id: 'w2', label: 'Price' },
      ],
      columns: [
        { id: 'k1', label: 'Fair' },
        { id: 'k2', label: 'Good' },
      ],
    },
  ],
  hidden: ['utm_source'],
};

const delivery = {
  event: 'submission.created',
  delivery_id: 'd1',
  test: false,
  created_at: '2026-11-26T10:00:01Z',
  form: { id: 'k3Jd9a', title: 'Customer feedback', version: 4 },
  submission: {
    id: 's1',
    created_at: '2026-11-26T10:00:00Z',
    url: 'https://console.faddy.app/forms/k3Jd9a/submissions?r=s1',
    fields: [
      {
        id: 'g_plan',
        label: 'Plan',
        type: 'multiple_choice',
        value: 'o2',
        display: ['Pro'],
        options: [
          { id: 'o1', text: 'Free' },
          { id: 'o2', text: 'Pro' },
        ],
      },
      {
        id: 'g_tags',
        label: 'Channels',
        type: 'checkboxes',
        value: ['c1', '__other__:Fax'],
        display: ['Email', 'Other: Fax'],
        options: [{ id: 'c1', text: 'Email' }],
      },
      { id: 'g_grid', label: 'Rate us', type: 'matrix', value: { w1: 'k2' }, display: ['Speed: Good'] },
      { id: 'g_cv', label: 'CV', type: 'file_upload', value: [{ name: 'cv.pdf', size: 10, type: 'application/pdf', url: null }] },
      { id: 'g_sig', label: 'Sign', type: 'signature', value: true, display: ['Signed'] },
      { id: 'g_stars', label: 'Stars', type: 'rating', value: '4' },
      {
        id: 'g_pay',
        label: 'Pay',
        type: 'payment',
        value: { paid: true, provider: 'stripe', ref: 'pi_1', status: 'succeeded', amount: 10, amountMinor: 1000, currency: 'USD' },
        display: ['10.00 USD, paid'],
      },
    ],
    hidden: { utm_source: 'ads' },
    calculated: { score: 7 },
  },
};

module.exports = { form, delivery };
