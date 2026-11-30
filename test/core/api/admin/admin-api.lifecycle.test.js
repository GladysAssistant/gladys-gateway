const request = require('supertest');
const { expect } = require('chai');
// eslint-disable-next-line import/no-extraneous-dependencies
const nock = require('nock');
const { setupPersistentNocks } = require('../../../tasks/nock');

const ACCOUNT_WITH_USERS = 'b2d23f66-487d-493f-8acb-9c8adb400def';
const ACCOUNT_WITH_STRIPE = 'be2b9666-5c72-451e-98f4-efca76ffef54';

const ONE_DAY_IN_MS = 24 * 60 * 60 * 1000;

function daysAgo(days) {
  return new Date(Date.now() - days * ONE_DAY_IN_MS);
}

function adminRequest(method, url) {
  const req = request(TEST_BACKEND_APP);
  return req[method](url)
    .set('Accept', 'application/json')
    .set('X-Admin-Api-Key', process.env.ADMIN_API_AUTHORIZATION_TOKEN);
}

function nockCustomerSubscriptions(customerId, subscriptions, times = 1) {
  nock('https://api.stripe.com:443', { encodedQueryParams: true })
    .get('/v1/subscriptions')
    .query({ customer: customerId, status: 'all', limit: '100' })
    .times(times)
    .reply(200, { object: 'list', data: subscriptions });
}

const RUNNING_SUBSCRIPTION = {
  id: 'sub_active',
  status: 'active',
  current_period_end: Math.floor(Date.now() / 1000) + 30 * 24 * 3600,
};

function nockSubscription(subscriptionId, subscription) {
  nock('https://api.stripe.com:443', { encodedQueryParams: true })
    .get(`/v1/subscriptions/${subscriptionId}`)
    .reply(200, { id: subscriptionId, ...subscription });
}

describe('POST /admin/api/accounts/sync-stripe', () => {
  // The fixture account is "active" in database while its Stripe subscription ("sub", see
  // test/tasks/nock.js) is canceled: the typical account left behind by a missed webhook.
  it('should report the accounts that differ from Stripe without touching them', async () => {
    const response = await adminRequest('post', '/admin/api/accounts/sync-stripe')
      .send({})
      .expect('Content-Type', /json/)
      .expect(200);
    expect(response.body).to.deep.include({ execute: false, total: 1, checked: 1, changed: 1, errors: 0 });
    expect(response.body.accounts).to.have.lengthOf(1);
    const [result] = response.body.accounts;
    expect(result).to.include({ id: ACCOUNT_WITH_STRIPE, name: 'new-account-lost@gladysassistant.com', changed: true });
    expect(result.before).to.deep.equal({
      status: 'active',
      plan: 'plus',
      current_period_end: null,
      has_payment_method: false,
    });
    expect(result.after).to.include({ status: 'canceled', plan: 'plus' });
    // no end date known anywhere: access ends now
    expect(new Date(result.after.current_period_end).getTime()).to.be.closeTo(Date.now(), 10000);
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ id: ACCOUNT_WITH_STRIPE });
    expect(account).to.include({ status: 'active' });
    expect(account.current_period_end).to.equal(null);
  });

  it('should write the Stripe values when execute is true', async () => {
    const endedAt = Math.floor(daysAgo(300).getTime() / 1000);
    await TEST_DATABASE_INSTANCE.t_account.update(
      { id: ACCOUNT_WITH_STRIPE },
      { stripe_subscription_id: 'sub_ended', status: 'past_due', plan: 'lite' },
    );
    nockSubscription('sub_ended', {
      status: 'canceled',
      ended_at: endedAt,
      canceled_at: endedAt - 3600,
      current_period_end: endedAt + 30 * 24 * 3600,
      items: { data: [{ price: { product: 'plus-product-id' } }] },
    });
    const response = await adminRequest('post', '/admin/api/accounts/sync-stripe').send({ execute: true }).expect(200);
    expect(response.body).to.deep.include({ execute: true, total: 1, changed: 1, errors: 0 });
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ id: ACCOUNT_WITH_STRIPE });
    expect(account).to.include({ status: 'canceled', plan: 'plus' });
    // the subscription ended on Stripe side: this is when the access ended
    expect(new Date(account.current_period_end).getTime()).to.equal(endedAt * 1000);
  });

  it('should keep the end of access already in the past for a subscription that is over', async () => {
    const accessEndedAt = daysAgo(400);
    await TEST_DATABASE_INSTANCE.t_account.update(
      { id: ACCOUNT_WITH_STRIPE },
      { stripe_subscription_id: 'sub_ended', status: 'past_due', current_period_end: accessEndedAt },
    );
    nockSubscription('sub_ended', { status: 'canceled', ended_at: Math.floor(daysAgo(300).getTime() / 1000) });
    const response = await adminRequest('post', '/admin/api/accounts/sync-stripe').send({ execute: true }).expect(200);
    expect(response.body.changed).to.equal(1);
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ id: ACCOUNT_WITH_STRIPE });
    expect(account.status).to.equal('canceled');
    expect(new Date(account.current_period_end).getTime()).to.equal(accessEndedAt.getTime());
  });

  it('should take the period end and the plan of an active subscription', async () => {
    const periodEnd = Math.floor(Date.now() / 1000) + 20 * 24 * 3600;
    await TEST_DATABASE_INSTANCE.t_account.update(
      { id: ACCOUNT_WITH_STRIPE },
      { stripe_subscription_id: 'sub_active_lite', status: 'past_due', plan: 'plus' },
    );
    nockSubscription('sub_active_lite', {
      status: 'active',
      current_period_end: periodEnd,
      items: { data: [{ price: { product: process.env.STRIPE_LITE_PLAN_PRODUCT_ID } }] },
    });
    await adminRequest('post', '/admin/api/accounts/sync-stripe').send({ execute: true }).expect(200);
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ id: ACCOUNT_WITH_STRIPE });
    expect(account).to.include({ status: 'active', plan: 'lite' });
    expect(new Date(account.current_period_end).getTime()).to.equal(periodEnd * 1000);
  });

  it('should not report an account already in sync', async () => {
    const periodEnd = Math.floor(Date.now() / 1000) + 20 * 24 * 3600;
    await TEST_DATABASE_INSTANCE.t_account.update(
      { id: ACCOUNT_WITH_STRIPE },
      { stripe_subscription_id: 'sub_in_sync', status: 'active', current_period_end: new Date(periodEnd * 1000) },
    );
    nockSubscription('sub_in_sync', {
      status: 'active',
      current_period_end: periodEnd,
      items: { data: [{ price: { product: 'plus-product-id' } }] },
    });
    const response = await adminRequest('post', '/admin/api/accounts/sync-stripe').send({}).expect(200);
    expect(response.body).to.deep.include({ total: 1, checked: 1, changed: 0, errors: 0 });
    expect(response.body.accounts).to.have.lengthOf(0);
  });

  it('should report an account whose subscription cannot be fetched and continue', async () => {
    await TEST_DATABASE_INSTANCE.t_account.update(
      { id: ACCOUNT_WITH_STRIPE },
      { stripe_subscription_id: 'sub_stripe_down' },
    );
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/subscriptions/sub_stripe_down')
      .reply(500);
    const response = await adminRequest('post', '/admin/api/accounts/sync-stripe').send({ execute: true }).expect(200);
    expect(response.body).to.deep.include({ total: 1, checked: 0, changed: 0, errors: 1 });
    expect(response.body.accounts[0]).to.include({ id: ACCOUNT_WITH_STRIPE, changed: false });
    expect(response.body.accounts[0]).to.have.property('error');
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ id: ACCOUNT_WITH_STRIPE });
    expect(account.status).to.equal('active');
  });

  it('should mark canceled an account whose subscription no longer exists on Stripe', async () => {
    const accessEndedAt = daysAgo(400);
    await TEST_DATABASE_INSTANCE.t_account.update(
      { id: ACCOUNT_WITH_STRIPE },
      { stripe_subscription_id: 'sub_gone', status: 'past_due', plan: 'lite', current_period_end: accessEndedAt },
    );
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/subscriptions/sub_gone')
      .reply(404, { error: { type: 'invalid_request_error', code: 'resource_missing' } });
    const response = await adminRequest('post', '/admin/api/accounts/sync-stripe').send({ execute: true }).expect(200);
    expect(response.body).to.deep.include({ total: 1, checked: 1, changed: 1, errors: 0 });
    expect(response.body.accounts[0]).to.include({
      id: ACCOUNT_WITH_STRIPE,
      changed: true,
      stripe_subscription_missing: true,
    });
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ id: ACCOUNT_WITH_STRIPE });
    // the plan is unknown on Stripe side: kept, the end of access already known is kept too
    expect(account).to.include({ status: 'canceled', plan: 'lite' });
    expect(new Date(account.current_period_end).getTime()).to.equal(accessEndedAt.getTime());
  });

  function nockPaymentMethods(customerId, paymentMethods, sources = []) {
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get(`/v1/customers/${customerId}/payment_methods`)
      .query(true)
      .reply(200, { object: 'list', has_more: false, data: paymentMethods });
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get(`/v1/customers/${customerId}`)
      .query(true)
      .reply(200, { id: customerId, sources: { object: 'list', has_more: false, data: sources } });
  }

  it('should fill has_payment_method and date it with the first payment method of the customer', async () => {
    const periodEnd = Math.floor(Date.now() / 1000) + 20 * 24 * 3600;
    const firstCreated = Math.floor(daysAgo(40).getTime() / 1000);
    await TEST_DATABASE_INSTANCE.t_account.update(
      { id: ACCOUNT_WITH_STRIPE },
      {
        stripe_customer_id: 'cus_with_cards',
        stripe_subscription_id: 'sub_in_sync',
        status: 'active',
        current_period_end: new Date(periodEnd * 1000),
      },
    );
    nockSubscription('sub_in_sync', {
      status: 'active',
      current_period_end: periodEnd,
      items: { data: [{ price: { product: 'plus-product-id' } }] },
    });
    nockPaymentMethods('cus_with_cards', [
      { id: 'pm_recent', object: 'payment_method', created: firstCreated + 3600 },
      { id: 'pm_first', object: 'payment_method', created: firstCreated },
    ]);
    const response = await adminRequest('post', '/admin/api/accounts/sync-stripe').send({ execute: true }).expect(200);
    expect(response.body).to.deep.include({ total: 1, checked: 1, changed: 1, errors: 0 });
    expect(response.body.accounts[0].before).to.include({ has_payment_method: false });
    expect(response.body.accounts[0].after).to.include({ status: 'active', has_payment_method: true });
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ id: ACCOUNT_WITH_STRIPE });
    expect(account).to.include({ status: 'active', has_payment_method: true });
    expect(new Date(account.payment_method_added_at).getTime()).to.equal(firstCreated * 1000);
  });

  it('should count a legacy card source, which carries no date', async () => {
    nockPaymentMethods('cus_legacy', [], [{ id: 'card_legacy', object: 'card', last4: '4242' }]);
    await TEST_DATABASE_INSTANCE.t_account.update({ id: ACCOUNT_WITH_STRIPE }, { stripe_customer_id: 'cus_legacy' });
    await adminRequest('post', '/admin/api/accounts/sync-stripe').send({ execute: true }).expect(200);
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ id: ACCOUNT_WITH_STRIPE });
    expect(account).to.include({ has_payment_method: true, payment_method_added_at: null });
  });

  it('should still repair the status when the payment methods cannot be listed, keeping the flag', async () => {
    // the fixture subscription "sub" is canceled on Stripe while the account is past_due
    await TEST_DATABASE_INSTANCE.t_account.update(
      { id: ACCOUNT_WITH_STRIPE },
      { stripe_customer_id: 'cus_stripe_down', status: 'past_due', has_payment_method: true },
    );
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/customers/cus_stripe_down/payment_methods')
      .query(true)
      .reply(500);
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/customers/cus_stripe_down')
      .query(true)
      .reply(500);
    const response = await adminRequest('post', '/admin/api/accounts/sync-stripe').send({ execute: true }).expect(200);
    expect(response.body).to.deep.include({ total: 1, checked: 1, changed: 1, errors: 0, payment_methods_errors: 1 });
    expect(response.body.accounts[0]).to.have.property('payment_methods_error');
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ id: ACCOUNT_WITH_STRIPE });
    expect(account).to.include({ status: 'canceled', has_payment_method: true });
  });

  describe('paused trial whose customer added a card', () => {
    beforeEach(async () => {
      await TEST_DATABASE_INSTANCE.t_account.update(
        { id: ACCOUNT_WITH_STRIPE },
        { stripe_customer_id: 'cus_paused', stripe_subscription_id: 'sub_paused', status: 'paused' },
      );
      nockSubscription('sub_paused', { customer: 'cus_paused', status: 'paused' });
      nockPaymentMethods('cus_paused', [{ id: 'pm_added', object: 'payment_method', created: 1764000000 }]);
    });

    it('should list it without execute, without touching it', async () => {
      const response = await adminRequest('post', '/admin/api/accounts/sync-stripe').send({}).expect(200);
      expect(response.body).to.deep.include({ paused_with_payment_method: 1 });
      expect(response.body.accounts[0]).to.include({ id: ACCOUNT_WITH_STRIPE, resume: 'to_resume' });
      const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ id: ACCOUNT_WITH_STRIPE });
      expect(account).to.include({ status: 'paused', has_payment_method: false });
    });

    it('should report, without resuming, a paused trial whose customer only holds a legacy card', async () => {
      nock.cleanAll();
      setupPersistentNocks();
      nockSubscription('sub_paused', { customer: 'cus_paused', status: 'paused' });
      nockPaymentMethods('cus_paused', [], [{ id: 'card_legacy', object: 'card', last4: '4242' }]);
      const response = await adminRequest('post', '/admin/api/accounts/sync-stripe')
        .send({ execute: true })
        .expect(200);
      expect(response.body.accounts[0]).to.include({ resume: 'no_usable_payment_method' });
      const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ id: ACCOUNT_WITH_STRIPE });
      expect(account).to.include({ status: 'paused', has_payment_method: true });
    });

    it('should report a resume that Stripe refuses and still record the payment method', async () => {
      nock('https://api.stripe.com:443', { encodedQueryParams: true })
        .get('/v1/subscriptions/sub_paused')
        .query(true)
        .reply(200, { id: 'sub_paused', customer: 'cus_paused', status: 'paused', latest_invoice: null });
      nockCustomerSubscriptions('cus_paused', [{ id: 'sub_paused', status: 'paused' }]);
      nock('https://api.stripe.com:443', { encodedQueryParams: true })
        .post('/v1/subscriptions/sub_paused')
        .reply(500, { error: { type: 'api_error', message: 'Stripe is down' } });
      const response = await adminRequest('post', '/admin/api/accounts/sync-stripe')
        .send({ execute: true })
        .expect(200);
      expect(response.body.accounts[0].resume).to.match(/^error: /);
      const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ id: ACCOUNT_WITH_STRIPE });
      expect(account).to.include({ status: 'paused', has_payment_method: true });
    });

    it('should resume it with its payment method when execute is true', async () => {
      const periodEnd = Math.floor(Date.now() / 1000) + 30 * 24 * 3600;
      nock('https://api.stripe.com:443', { encodedQueryParams: true })
        .get('/v1/subscriptions/sub_paused')
        .query(true)
        .reply(200, { id: 'sub_paused', customer: 'cus_paused', status: 'paused', latest_invoice: null });
      nockCustomerSubscriptions('cus_paused', [{ id: 'sub_paused', status: 'paused' }]);
      nock('https://api.stripe.com:443', { encodedQueryParams: true })
        .matchHeader('idempotency-key', 'sync-sub_paused-pm_added-default-payment-method')
        .post('/v1/subscriptions/sub_paused', (body) => body.default_payment_method === 'pm_added')
        .reply(200, { id: 'sub_paused', status: 'paused' });
      const resume = nock('https://api.stripe.com:443', { encodedQueryParams: true })
        .matchHeader('stripe-version', '2026-11-18.endive')
        .post('/v1/subscriptions/sub_paused/resume')
        .reply(200, {
          id: 'sub_paused',
          status: 'active',
          items: { data: [{ current_period_end: periodEnd, price: { product: 'plus-product-id' } }] },
        });
      const response = await adminRequest('post', '/admin/api/accounts/sync-stripe')
        .send({ execute: true })
        .expect(200);
      expect(resume.isDone()).to.equal(true);
      expect(response.body.accounts[0]).to.include({ id: ACCOUNT_WITH_STRIPE, resume: 'resumed', changed: true });
      const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ id: ACCOUNT_WITH_STRIPE });
      expect(account).to.include({ status: 'active', has_payment_method: true });
      expect(new Date(account.current_period_end).getTime()).to.equal(periodEnd * 1000);
    });
  });

  it('should return 422 with an invalid body', async () => {
    await adminRequest('post', '/admin/api/accounts/sync-stripe').send({ execute: 'maybe' }).expect(422);
  });
});

describe('POST /admin/api/accounts/retention', () => {
  it('should not list accounts whose access has not ended', async () => {
    // fixture accounts: active until 2050, and active created just now (no end of access)
    const response = await adminRequest('post', '/admin/api/accounts/retention')
      .send({})
      .expect('Content-Type', /json/)
      .expect(200);
    expect(response.body).to.deep.include({
      execute: false,
      grace_period_in_days: 180,
      warning_period_in_days: 30,
      total: 0,
      warned: 0,
      waiting: 0,
      deleted: 0,
      errors: 0,
    });
    expect(response.body.accounts).to.deep.equal([]);
  });

  it('should not list an account whose subscription ended less than the grace period ago', async () => {
    await TEST_DATABASE_INSTANCE.t_account.update(
      { id: ACCOUNT_WITH_USERS },
      { status: 'canceled', current_period_end: daysAgo(100) },
    );
    const response = await adminRequest('post', '/admin/api/accounts/retention').send({}).expect(200);
    expect(response.body.total).to.equal(0);
  });

  it('should never list an internal account', async () => {
    await TEST_DATABASE_INSTANCE.t_account.update(
      { id: ACCOUNT_WITH_USERS },
      { status: 'canceled', current_period_end: daysAgo(400), is_internal: true },
    );
    const response = await adminRequest('post', '/admin/api/accounts/retention').send({}).expect(200);
    expect(response.body.total).to.equal(0);
  });

  it('should plan a warning for an account past the grace period, without acting', async () => {
    const accessEndedAt = daysAgo(200);
    await TEST_DATABASE_INSTANCE.t_account.update(
      { id: ACCOUNT_WITH_USERS },
      { status: 'past_due', current_period_end: accessEndedAt },
    );
    const response = await adminRequest('post', '/admin/api/accounts/retention').send({}).expect(200);
    expect(response.body).to.deep.include({ execute: false, total: 1, warned: 1, waiting: 0, deleted: 0, errors: 0 });
    expect(response.body.accounts[0]).to.include({
      id: ACCOUNT_WITH_USERS,
      status: 'past_due',
      access_ended_at: accessEndedAt.toISOString(),
      deletion_warning_sent_at: null,
      action: 'warn',
    });
    expect(new Date(response.body.accounts[0].deletion_date).getTime()).to.be.closeTo(
      Date.now() + 30 * ONE_DAY_IN_MS,
      10000,
    );
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ id: ACCOUNT_WITH_USERS });
    expect(account.deletion_warning_sent_at).to.equal(null);
  });

  it('should warn the users of the account when execute is true', async () => {
    await TEST_DATABASE_INSTANCE.t_account.update(
      { id: ACCOUNT_WITH_USERS },
      { status: 'canceled', current_period_end: daysAgo(200) },
    );
    const response = await adminRequest('post', '/admin/api/accounts/retention').send({ execute: true }).expect(200);
    expect(response.body).to.deep.include({ execute: true, total: 1, warned: 1, deleted: 0, errors: 0 });
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ id: ACCOUNT_WITH_USERS });
    expect(new Date(account.deletion_warning_sent_at).getTime()).to.be.closeTo(Date.now(), 10000);
    // a second run waits for the end of the warning period
    const secondResponse = await adminRequest('post', '/admin/api/accounts/retention')
      .send({ execute: true })
      .expect(200);
    expect(secondResponse.body).to.deep.include({ total: 1, warned: 0, waiting: 1, deleted: 0 });
    expect(secondResponse.body.accounts[0]).to.include({ action: 'wait' });
  });

  it('should warn the billing email of an account that never had any user', async () => {
    // The fixture account with a Stripe subscription has no user. It was created now: its
    // creation date is moved back so that it is past the grace period.
    await TEST_DATABASE_INSTANCE.t_account.update(
      { id: ACCOUNT_WITH_STRIPE },
      { status: 'incomplete_expired', current_period_end: null, created_at: daysAgo(200) },
    );
    const response = await adminRequest('post', '/admin/api/accounts/retention').send({ execute: true }).expect(200);
    expect(response.body).to.deep.include({ total: 1, warned: 1, errors: 0 });
    expect(response.body.accounts[0]).to.include({ id: ACCOUNT_WITH_STRIPE, action: 'warn' });
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ id: ACCOUNT_WITH_STRIPE });
    expect(account.deletion_warning_sent_at).to.not.equal(null);
  });

  it('should warn again when the warning predates the end of access (the customer came back and left again)', async () => {
    await TEST_DATABASE_INSTANCE.t_account.update(
      { id: ACCOUNT_WITH_USERS },
      { status: 'canceled', current_period_end: daysAgo(200), deletion_warning_sent_at: daysAgo(500) },
    );
    const response = await adminRequest('post', '/admin/api/accounts/retention').send({}).expect(200);
    expect(response.body).to.deep.include({ total: 1, warned: 1, deleted: 0 });
    expect(response.body.accounts[0]).to.include({ action: 'warn', deletion_warning_sent_at: null });
  });

  it('should delete the account once the warning period has elapsed', async function Test() {
    this.timeout(10000);
    await TEST_DATABASE_INSTANCE.t_account.update(
      { id: ACCOUNT_WITH_USERS },
      { status: 'canceled', current_period_end: daysAgo(200), deletion_warning_sent_at: daysAgo(31) },
    );
    const dryRun = await adminRequest('post', '/admin/api/accounts/retention').send({}).expect(200);
    expect(dryRun.body).to.deep.include({ total: 1, deleted: 1 });
    expect(dryRun.body.accounts[0]).to.include({ action: 'delete' });
    expect(await TEST_DATABASE_INSTANCE.t_account.findOne({ id: ACCOUNT_WITH_USERS })).to.not.equal(null);

    const response = await adminRequest('post', '/admin/api/accounts/retention').send({ execute: true }).expect(200);
    expect(response.body).to.deep.include({ execute: true, total: 1, warned: 0, waiting: 0, deleted: 1, errors: 0 });
    expect(await TEST_DATABASE_INSTANCE.t_account.findOne({ id: ACCOUNT_WITH_USERS })).to.equal(null);
    expect(await TEST_DATABASE_INSTANCE.t_user.find({ account_id: ACCOUNT_WITH_USERS })).to.have.lengthOf(0);
    expect(await TEST_DATABASE_INSTANCE.t_instance.find({ account_id: ACCOUNT_WITH_USERS })).to.have.lengthOf(0);
    expect(await TEST_DATABASE_INSTANCE.t_backup.find({ account_id: ACCOUNT_WITH_USERS })).to.have.lengthOf(0);
  });

  it('should refuse to delete an account whose Stripe subscription is still running and report it', async () => {
    // database says the subscription is over, Stripe says otherwise: Stripe wins
    await TEST_DATABASE_INSTANCE.t_account.update(
      { id: ACCOUNT_WITH_STRIPE },
      {
        stripe_subscription_id: 'sub_active',
        stripe_customer_id: 'cus_active',
        status: 'canceled',
        current_period_end: daysAgo(200),
        deletion_warning_sent_at: daysAgo(31),
      },
    );
    nockCustomerSubscriptions('cus_active', [RUNNING_SUBSCRIPTION]);
    const response = await adminRequest('post', '/admin/api/accounts/retention').send({ execute: true }).expect(200);
    expect(response.body).to.deep.include({ total: 1, deleted: 0, errors: 1 });
    expect(response.body.accounts[0]).to.include({ id: ACCOUNT_WITH_STRIPE, action: 'error' });
    expect(response.body.accounts[0].error).to.match(/sync-stripe/);
    expect(await TEST_DATABASE_INSTANCE.t_account.findOne({ id: ACCOUNT_WITH_STRIPE })).to.not.equal(null);
  });

  it('should not warn an account whose Stripe subscription is still running (database lagging behind)', async () => {
    await TEST_DATABASE_INSTANCE.t_account.update(
      { id: ACCOUNT_WITH_STRIPE },
      {
        stripe_customer_id: 'cus_active',
        stripe_subscription_id: 'sub_active',
        status: 'past_due',
        current_period_end: daysAgo(200),
      },
    );
    nockCustomerSubscriptions('cus_active', [RUNNING_SUBSCRIPTION]);
    const response = await adminRequest('post', '/admin/api/accounts/retention').send({ execute: true }).expect(200);
    expect(response.body).to.deep.include({ total: 1, warned: 0, deleted: 0, errors: 1 });
    expect(response.body.accounts[0]).to.include({ id: ACCOUNT_WITH_STRIPE, action: 'error' });
    expect(response.body.accounts[0].error).to.match(/sync-stripe/);
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ id: ACCOUNT_WITH_STRIPE });
    expect(account.deletion_warning_sent_at).to.equal(null);
  });

  it('should not trust the stored subscription: a newer running subscription of the customer protects the account', async () => {
    // the customer re-subscribed but the account still points to the old canceled subscription
    await TEST_DATABASE_INSTANCE.t_account.update(
      { id: ACCOUNT_WITH_STRIPE },
      {
        stripe_customer_id: 'cus_resubscribed',
        stripe_subscription_id: 'sub_old',
        status: 'canceled',
        current_period_end: daysAgo(200),
        deletion_warning_sent_at: daysAgo(31),
      },
    );
    nockCustomerSubscriptions('cus_resubscribed', [
      { id: 'sub_old', status: 'canceled', current_period_end: Math.floor(daysAgo(200).getTime() / 1000) },
      { ...RUNNING_SUBSCRIPTION, id: 'sub_new' },
    ]);
    // dry run checks Stripe too, so the report is honest about what execute would do
    const response = await adminRequest('post', '/admin/api/accounts/retention').send({}).expect(200);
    expect(response.body).to.deep.include({ total: 1, deleted: 0, errors: 1 });
    expect(response.body.accounts[0].error).to.match(/sub_new is active/);
  });

  it('should not trust the stored status: an "active" account whose access ended long ago is a candidate', async () => {
    // missed cancellation webhook: the database still says active, Stripe says canceled
    await TEST_DATABASE_INSTANCE.t_account.update(
      { id: ACCOUNT_WITH_STRIPE },
      { status: 'active', current_period_end: daysAgo(200) },
    );
    const response = await adminRequest('post', '/admin/api/accounts/retention').send({}).expect(200);
    expect(response.body).to.deep.include({ total: 1, warned: 1, errors: 0 });
    expect(response.body.accounts[0]).to.include({ id: ACCOUNT_WITH_STRIPE, status: 'active', action: 'warn' });
  });

  it('should treat a customer that no longer exists on Stripe as having no subscription', async () => {
    await TEST_DATABASE_INSTANCE.t_account.update(
      { id: ACCOUNT_WITH_STRIPE },
      {
        stripe_customer_id: 'cus_gone',
        stripe_subscription_id: 'sub_gone',
        status: 'canceled',
        current_period_end: daysAgo(200),
      },
    );
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/subscriptions')
      .query({ customer: 'cus_gone', status: 'all', limit: '100' })
      .reply(404, { error: { type: 'invalid_request_error', code: 'resource_missing' } });
    const response = await adminRequest('post', '/admin/api/accounts/retention').send({}).expect(200);
    expect(response.body).to.deep.include({ total: 1, warned: 1, errors: 0 });
  });

  it('should return 422 with an invalid body', async () => {
    await adminRequest('post', '/admin/api/accounts/retention').send({ execute: 'yes' }).expect(422);
  });
});

describe('POST /admin/api/accounts/activation-reminders', () => {
  // The fixture account with a Stripe subscription has no user: a customer who subscribed
  // through Stripe Checkout and never clicked the welcome email. It was created now, and its
  // subscription ("sub" of customer "cus", see test/tasks/nock.js) is canceled on Stripe: the
  // tests expecting a reminder point it to a customer whose subscription is running.
  function givenNotActivatedAccount(customerId, values = {}) {
    return TEST_DATABASE_INSTANCE.t_account.update(
      { id: ACCOUNT_WITH_STRIPE },
      { created_at: daysAgo(8), stripe_customer_id: customerId, ...values },
    );
  }

  it('should not list an account created less than the delay ago', async () => {
    const response = await adminRequest('post', '/admin/api/accounts/activation-reminders')
      .send({})
      .expect('Content-Type', /json/)
      .expect(200);
    expect(response.body).to.deep.equal({
      execute: false,
      delay_in_days: 7,
      total: 0,
      reminded: 0,
      skipped: 0,
      errors: 0,
      accounts: [],
    });
  });

  it('should plan a reminder for an account not activated after the delay, without acting', async () => {
    const createdAt = daysAgo(8);
    await givenNotActivatedAccount('cus_pending', { created_at: createdAt, language: 'fr', status: 'trialing' });
    // dry run checks Stripe too, so the report is honest about what execute would do
    nockCustomerSubscriptions('cus_pending', [RUNNING_SUBSCRIPTION]);
    const response = await adminRequest('post', '/admin/api/accounts/activation-reminders').send({}).expect(200);
    expect(response.body).to.deep.include({ execute: false, total: 1, reminded: 1, skipped: 0, errors: 0 });
    expect(response.body.accounts).to.deep.equal([
      {
        id: ACCOUNT_WITH_STRIPE,
        name: 'new-account-lost@gladysassistant.com',
        status: 'trialing',
        language: 'fr',
        created_at: createdAt.toISOString(),
        action: 'remind',
      },
    ]);
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ id: ACCOUNT_WITH_STRIPE });
    expect(account.activation_reminder_sent_at).to.equal(null);
    expect(await TEST_DATABASE_INSTANCE.t_invitation.find({ account_id: ACCOUNT_WITH_STRIPE })).to.have.lengthOf(0);
  });

  it('should remind the billing email once with a fresh activation link when execute is true', async () => {
    await givenNotActivatedAccount('cus_pending');
    nockCustomerSubscriptions('cus_pending', [RUNNING_SUBSCRIPTION]);
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/customers/cus_pending')
      .reply(200, { id: 'cus_pending', email: 'new-account-lost@gladysassistant.com', name: 'Tony Stark' });
    const response = await adminRequest('post', '/admin/api/accounts/activation-reminders')
      .send({ execute: true })
      .expect(200);
    expect(response.body).to.deep.include({ execute: true, total: 1, reminded: 1, skipped: 0, errors: 0 });
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ id: ACCOUNT_WITH_STRIPE });
    expect(new Date(account.activation_reminder_sent_at).getTime()).to.be.closeTo(Date.now(), 10000);
    const invitations = await TEST_DATABASE_INSTANCE.t_invitation.find({ account_id: ACCOUNT_WITH_STRIPE });
    expect(invitations).to.have.lengthOf(1);
    expect(invitations[0]).to.include({
      email: 'new-account-lost@gladysassistant.com',
      role: 'admin',
      accepted: false,
    });
    expect(invitations[0].token_hash).to.have.lengthOf(64);
    // a second run does not remind the same account again (nor asks Stripe: no nock left)
    const secondResponse = await adminRequest('post', '/admin/api/accounts/activation-reminders')
      .send({ execute: true })
      .expect(200);
    expect(secondResponse.body).to.deep.include({ total: 0, reminded: 0 });
  });

  it('should still remind when the Stripe customer cannot be fetched', async () => {
    await givenNotActivatedAccount('cus_no_customer');
    nockCustomerSubscriptions('cus_no_customer', [RUNNING_SUBSCRIPTION]);
    nock('https://api.stripe.com:443', { encodedQueryParams: true }).get('/v1/customers/cus_no_customer').reply(500);
    const response = await adminRequest('post', '/admin/api/accounts/activation-reminders')
      .send({ execute: true })
      .expect(200);
    expect(response.body).to.deep.include({ total: 1, reminded: 1, errors: 0 });
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ id: ACCOUNT_WITH_STRIPE });
    expect(account.activation_reminder_sent_at).to.not.equal(null);
  });

  it('should skip an account whose subscription is over on Stripe (database lagging behind)', async () => {
    // "active" in database, canceled on Stripe: the customer left, a missed webhook kept the row
    await givenNotActivatedAccount('cus');
    const response = await adminRequest('post', '/admin/api/accounts/activation-reminders')
      .send({ execute: true })
      .expect(200);
    expect(response.body).to.deep.include({ total: 1, reminded: 0, skipped: 1, errors: 0 });
    expect(response.body.accounts[0]).to.include({
      id: ACCOUNT_WITH_STRIPE,
      action: 'skip',
      reason: 'subscription_not_running_on_stripe',
    });
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ id: ACCOUNT_WITH_STRIPE });
    expect(account.activation_reminder_sent_at).to.equal(null);
    expect(await TEST_DATABASE_INSTANCE.t_invitation.find({ account_id: ACCOUNT_WITH_STRIPE })).to.have.lengthOf(0);
  });

  it('should report an error and not remind when Stripe is unreachable', async () => {
    await givenNotActivatedAccount('cus_stripe_down');
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/subscriptions')
      .query({ customer: 'cus_stripe_down', status: 'all', limit: '100' })
      .reply(500);
    const response = await adminRequest('post', '/admin/api/accounts/activation-reminders')
      .send({ execute: true })
      .expect(200);
    expect(response.body).to.deep.include({ total: 1, reminded: 0, skipped: 0, errors: 1 });
    expect(response.body.accounts[0]).to.include({ id: ACCOUNT_WITH_STRIPE, action: 'error' });
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ id: ACCOUNT_WITH_STRIPE });
    expect(account.activation_reminder_sent_at).to.equal(null);
  });

  it('should not list an account that has a user', async () => {
    // the other fixture account has users and was created now: its creation date is moved back
    await TEST_DATABASE_INSTANCE.t_account.update(
      { id: ACCOUNT_WITH_USERS },
      { created_at: daysAgo(30), stripe_subscription_id: 'sub_activated' },
    );
    const response = await adminRequest('post', '/admin/api/accounts/activation-reminders').send({}).expect(200);
    expect(response.body.total).to.equal(0);
  });

  it('should not list an account whose subscription is not running in database either', async () => {
    await givenNotActivatedAccount('cus', { status: 'canceled' });
    const response = await adminRequest('post', '/admin/api/accounts/activation-reminders').send({}).expect(200);
    expect(response.body.total).to.equal(0);
  });

  it('should not list an account already reminded', async () => {
    await givenNotActivatedAccount('cus', { activation_reminder_sent_at: daysAgo(1) });
    const response = await adminRequest('post', '/admin/api/accounts/activation-reminders').send({}).expect(200);
    expect(response.body.total).to.equal(0);
  });

  it('should never list an internal account', async () => {
    await givenNotActivatedAccount('cus', { is_internal: true });
    const response = await adminRequest('post', '/admin/api/accounts/activation-reminders').send({}).expect(200);
    expect(response.body.total).to.equal(0);
  });

  it('should return 422 with an invalid body', async () => {
    await adminRequest('post', '/admin/api/accounts/activation-reminders').send({ execute: 'yes' }).expect(422);
  });
});
