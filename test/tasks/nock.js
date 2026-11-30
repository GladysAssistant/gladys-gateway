// eslint-disable-next-line import/no-extraneous-dependencies
const nock = require('nock');

// nock.recorder.rec();

function setupPersistentNocks() {
  nock('https://api.stripe.com:443', { encodedQueryParams: true })
    .post('/v1/customers', () => true)
    .reply(200, {
      id: 'cus',
    })
    .persist();

  nock('https://api.stripe.com:443', { encodedQueryParams: true })
    .post('/v1/subscriptions', () => true)
    .reply(200, {
      id: 'sub',
      current_period_end: new Date().getTime() + 24 * 60 * 60 * 1000,
    })
    .persist();

  nock('https://api.stripe.com:443', { encodedQueryParams: true })
    .get('/v1/customers/cus')
    .reply(200, {
      id: 'cus',
      email: 'cus@cus.fr',
    })
    .persist();
  // the fixture customer has no payment method, nor any legacy source
  nock('https://api.stripe.com:443', { encodedQueryParams: true })
    .get('/v1/customers/cus/payment_methods')
    .query(true)
    .reply(200, { object: 'list', data: [], has_more: false })
    .persist();
  nock('https://api.stripe.com:443', { encodedQueryParams: true })
    .get('/v1/customers/cus')
    .query(true)
    .reply(200, { id: 'cus', email: 'cus@cus.fr', sources: { object: 'list', data: [], has_more: false } })
    .persist();
  nock('https://api.stripe.com:443', { encodedQueryParams: true })
    .get('/v1/subscriptions/sub')
    .reply(200, {
      id: 'sub',
      status: 'canceled',
      cancel_at_period_end: false,
      current_period_end: 1289482682, // in 2010 (Stripe timestamps are in seconds)
    })
    .persist();

  nock('https://api.stripe.com:443', { encodedQueryParams: true })
    .get('/v1/subscriptions')
    .query({ customer: 'cus', status: 'all', limit: '100' })
    .reply(200, {
      object: 'list',
      data: [
        {
          id: 'sub',
          status: 'canceled',
          cancel_at_period_end: false,
          current_period_end: 1289482682,
        },
      ],
    })
    .persist();

  nock('https://api.stripe.com:443', { encodedQueryParams: true })
    .post('/v1/billing_portal/sessions')
    .reply(200, {
      id: 'pts_1G8ZkbClCIKljWvsk5O2fhg6',
      object: 'billing_portal.session',
      created: 1580854809,
      customer: 'cus_IQ3EZdskEYMlCQ',
      livemode: false,
      return_url: 'https://example.com/account',
      url: 'https://billing.stripe.com/session/SESSION_SECRET',
    })
    .persist();

  nock('https://test.test-endpoint.com')
    .delete('/un-backup.enc', () => true)
    .reply(200, '<xml></xml>')
    .persist();
}

setupPersistentNocks();

module.exports = { setupPersistentNocks };
