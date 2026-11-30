const request = require('supertest');
const { expect } = require('chai');
// eslint-disable-next-line import/no-extraneous-dependencies
const nock = require('nock');
const { setupPersistentNocks } = require('../../../tasks/nock');

const ACCOUNT_WITH_USERS = 'b2d23f66-487d-493f-8acb-9c8adb400def';
const ACCOUNT_WITH_STRIPE = 'be2b9666-5c72-451e-98f4-efca76ffef54';

function adminRequest(method, url) {
  const req = request(TEST_BACKEND_APP);
  return req[method](url)
    .set('Accept', 'application/json')
    .set('X-Admin-Api-Key', process.env.ADMIN_API_AUTHORIZATION_TOKEN);
}

describe('GET /admin/api/accounts', () => {
  it('should list all accounts with their user count', async () => {
    const response = await adminRequest('get', '/admin/api/accounts').expect('Content-Type', /json/).expect(200);
    expect(response.body).to.deep.include({ total: 2, limit: 50, offset: 0 });
    expect(response.body.accounts).to.have.lengthOf(2);
    const account = response.body.accounts.find((a) => a.id === ACCOUNT_WITH_USERS);
    expect(account).to.include({
      name: 'email-confirmed-two-factor-enabled@gladysprojet.com',
      plan: 'plus',
      status: 'active',
      user_count: 4,
    });
    expect(account).to.not.have.property('total_count');
    expect(account).to.not.have.property('stripe_portal_key');
  });

  it('should say whether each account holds a payment method, and since when', async () => {
    const addedAt = new Date('2026-11-20T10:00:00.000Z');
    await TEST_DATABASE_INSTANCE.t_account.update(
      { id: ACCOUNT_WITH_STRIPE },
      { has_payment_method: true, payment_method_added_at: addedAt },
    );
    const response = await adminRequest('get', '/admin/api/accounts').expect(200);
    expect(response.body.accounts.find((a) => a.id === ACCOUNT_WITH_STRIPE)).to.include({
      has_payment_method: true,
      payment_method_added_at: addedAt.toISOString(),
    });
    expect(response.body.accounts.find((a) => a.id === ACCOUNT_WITH_USERS)).to.include({
      has_payment_method: false,
      payment_method_added_at: null,
    });
    const details = await adminRequest('get', `/admin/api/accounts/${ACCOUNT_WITH_STRIPE}`).expect(200);
    expect(details.body.account).to.include({
      has_payment_method: true,
      payment_method_added_at: addedAt.toISOString(),
    });
  });

  it('should not count revoked users', async () => {
    await TEST_DATABASE_INSTANCE.t_user.update({ id: '29770e0d-26a9-444e-91a1-f175c99a5218' }, { is_deleted: true });
    const response = await adminRequest('get', '/admin/api/accounts').expect(200);
    const account = response.body.accounts.find((a) => a.id === ACCOUNT_WITH_USERS);
    expect(account).to.have.property('user_count', 3);
  });

  it('should search by user email (partial, case insensitive)', async () => {
    const response = await adminRequest('get', '/admin/api/accounts?search=TONY.STARK').expect(200);
    expect(response.body.total).to.equal(1);
    expect(response.body.accounts[0].id).to.equal(ACCOUNT_WITH_USERS);
  });

  it('should search by account email', async () => {
    const response = await adminRequest('get', '/admin/api/accounts?search=new-account-lost').expect(200);
    expect(response.body.total).to.equal(1);
    expect(response.body.accounts[0].id).to.equal(ACCOUNT_WITH_STRIPE);
  });

  it('should search by user id', async () => {
    const response = await adminRequest(
      'get',
      '/admin/api/accounts?search=29770e0d-26a9-444e-91a1-f175c99a5218',
    ).expect(200);
    expect(response.body.total).to.equal(1);
    expect(response.body.accounts[0].id).to.equal(ACCOUNT_WITH_USERS);
  });

  it('should search by account id', async () => {
    const response = await adminRequest('get', `/admin/api/accounts?search=${ACCOUNT_WITH_STRIPE}`).expect(200);
    expect(response.body.total).to.equal(1);
    expect(response.body.accounts[0].id).to.equal(ACCOUNT_WITH_STRIPE);
  });

  it('should not treat like wildcards in search as wildcards', async () => {
    const response = await adminRequest('get', '/admin/api/accounts?search=%25').expect(200);
    expect(response.body.total).to.equal(0);
    expect(response.body.accounts).to.have.lengthOf(0);
  });

  it('should paginate', async () => {
    const firstPage = await adminRequest('get', '/admin/api/accounts?limit=1&offset=0').expect(200);
    expect(firstPage.body).to.deep.include({ total: 2, limit: 1, offset: 0 });
    expect(firstPage.body.accounts).to.have.lengthOf(1);
    const secondPage = await adminRequest('get', '/admin/api/accounts?limit=1&offset=1').expect(200);
    expect(secondPage.body.accounts).to.have.lengthOf(1);
    expect(secondPage.body.accounts[0].id).to.not.equal(firstPage.body.accounts[0].id);
  });

  it('should return 422 with an invalid limit', async () => {
    await adminRequest('get', '/admin/api/accounts?limit=1000').expect(422);
    await adminRequest('get', '/admin/api/accounts?limit=abc').expect(422);
  });
});

describe('GET /admin/api/accounts/:id', () => {
  it('should return the account with its users, instances, backups and usage points', async () => {
    await TEST_DATABASE_INSTANCE.t_enedis_usage_point.insert({
      usage_point_id: '1111111111',
      account_id: ACCOUNT_WITH_USERS,
    });
    const response = await adminRequest('get', `/admin/api/accounts/${ACCOUNT_WITH_USERS}`)
      .expect('Content-Type', /json/)
      .expect(200);
    expect(response.body.account).to.include({
      id: ACCOUNT_WITH_USERS,
      name: 'email-confirmed-two-factor-enabled@gladysprojet.com',
      plan: 'plus',
      status: 'active',
    });
    expect(response.body.account).to.not.have.property('stripe_portal_key');
    expect(response.body.users).to.have.lengthOf(4);
    const userWithTwoFactor = response.body.users.find((u) => u.id === 'a139e4a6-ec6c-442d-9730-0499155d38d4');
    expect(userWithTwoFactor).to.include({
      email: 'email-confirmed-two-factor-enabled@gladysprojet.com',
      two_factor_enabled: true,
      role: 'admin',
    });
    expect(userWithTwoFactor.devices).to.have.property('active_count', 1);
    expect(userWithTwoFactor.devices).to.have.property('last_seen', '2018-10-16T02:21:25.901Z');
    const userWithoutDevice = response.body.users.find((u) => u.id === '29770e0d-26a9-444e-91a1-f175c99a5218');
    expect(userWithoutDevice.devices).to.deep.equal({ active_count: 0, last_seen: null });
    // sensitive fields are never exposed
    response.body.users.forEach((user) => {
      expect(user).to.not.have.property('two_factor_secret');
      expect(user).to.not.have.property('two_factor_recovery_codes');
      expect(user).to.not.have.property('srp_verifier');
      expect(user).to.not.have.property('srp_salt');
      expect(user).to.not.have.property('rsa_encrypted_private_key');
      expect(user).to.not.have.property('ecdsa_encrypted_private_key');
      expect(user).to.not.have.property('email_confirmation_token_hash');
    });
    expect(response.body.instances).to.have.lengthOf(1);
    expect(response.body.instances[0]).to.include({
      id: '0bc53f3c-1e11-40d3-99a4-bd392a666eaf',
      name: 'Raspberry Pi 1',
      is_deleted: false,
    });
    expect(response.body.instances[0]).to.not.have.property('refresh_token_hash');
    expect(response.body.backups.length).to.be.at.least(2);
    expect(response.body.backups.length).to.be.at.most(5);
    expect(response.body.backups[0]).to.have.all.keys('id', 'size', 'status', 'created_at', 'updated_at');
    expect(response.body.enedis_usage_points).to.deep.include({
      usage_point_id: '1111111111',
      created_at: response.body.enedis_usage_points[0].created_at,
    });
    // no stripe subscription on this account
    expect(response.body.stripe).to.equal(null);
  });

  it('should return revoked users flagged as deleted', async () => {
    await TEST_DATABASE_INSTANCE.t_user.update({ id: '29770e0d-26a9-444e-91a1-f175c99a5218' }, { is_deleted: true });
    const response = await adminRequest('get', `/admin/api/accounts/${ACCOUNT_WITH_USERS}`).expect(200);
    expect(response.body.users).to.have.lengthOf(4);
    const revokedUser = response.body.users.find((u) => u.id === '29770e0d-26a9-444e-91a1-f175c99a5218');
    expect(revokedUser).to.have.property('is_deleted', true);
    expect(response.body.users.filter((u) => u.is_deleted === false)).to.have.lengthOf(3);
  });

  it('should return the stripe subscription summary', async () => {
    const response = await adminRequest('get', `/admin/api/accounts/${ACCOUNT_WITH_STRIPE}`).expect(200);
    expect(response.body.stripe).to.deep.equal({
      subscription_id: 'sub',
      status: 'canceled',
      cancel_at_period_end: false,
      current_period_end: '2010-11-11T13:38:02.000Z',
    });
    expect(response.body.users).to.have.lengthOf(0);
  });

  it('should return null stripe summary when stripe fails', async () => {
    await TEST_DATABASE_INSTANCE.t_account.update(
      { id: ACCOUNT_WITH_STRIPE },
      { stripe_subscription_id: 'sub_stripe_down' },
    );
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/subscriptions/sub_stripe_down')
      .reply(500);
    const response = await adminRequest('get', `/admin/api/accounts/${ACCOUNT_WITH_STRIPE}`).expect(200);
    expect(response.body.stripe).to.equal(null);
  });

  it('should return 404 for an unknown account', async () => {
    await adminRequest('get', '/admin/api/accounts/6b0e4a2e-6fd1-4bc5-9b73-8bd6a1a4f4d1').expect(404);
  });

  it('should return 404 for an invalid id', async () => {
    await adminRequest('get', '/admin/api/accounts/not-an-uuid').expect(404);
  });
});

describe('PATCH /admin/api/accounts/:id', () => {
  it('should flag an account as internal', async () => {
    const response = await adminRequest('patch', `/admin/api/accounts/${ACCOUNT_WITH_USERS}`)
      .send({ is_internal: true, status: 'canceled' })
      .expect('Content-Type', /json/)
      .expect(200);
    expect(response.body).to.include({ id: ACCOUNT_WITH_USERS, is_internal: true, status: 'active' });
    expect(response.body).to.not.have.property('stripe_portal_key');
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ id: ACCOUNT_WITH_USERS });
    // unknown fields are ignored
    expect(account).to.include({ is_internal: true, status: 'active' });
    const list = await adminRequest('get', '/admin/api/accounts').expect(200);
    expect(list.body.accounts.find((a) => a.id === ACCOUNT_WITH_USERS)).to.have.property('is_internal', true);
    const details = await adminRequest('get', `/admin/api/accounts/${ACCOUNT_WITH_USERS}`).expect(200);
    expect(details.body.account).to.have.property('is_internal', true);
  });

  it('should unflag an internal account', async () => {
    await TEST_DATABASE_INSTANCE.t_account.update({ id: ACCOUNT_WITH_USERS }, { is_internal: true });
    const response = await adminRequest('patch', `/admin/api/accounts/${ACCOUNT_WITH_USERS}`)
      .send({ is_internal: false })
      .expect(200);
    expect(response.body).to.have.property('is_internal', false);
  });

  it('should return 422 with an empty or invalid body', async () => {
    await adminRequest('patch', `/admin/api/accounts/${ACCOUNT_WITH_USERS}`).send({}).expect(422);
    await adminRequest('patch', `/admin/api/accounts/${ACCOUNT_WITH_USERS}`).send({ is_internal: 'yes' }).expect(422);
  });

  it('should return 404 for an unknown account', async () => {
    await adminRequest('patch', '/admin/api/accounts/6b0e4a2e-6fd1-4bc5-9b73-8bd6a1a4f4d1')
      .send({ is_internal: true })
      .expect(404);
  });
});

describe('PATCH /admin/api/accounts/:id/email', () => {
  const NEW_EMAIL = 'new.billing@gladysassistant.com';

  // an interceptor left unused by a failing test must not leak into the next ones; cleanAll()
  // also wipes the persistent nocks of test/tasks/nock.js, so they are restored
  afterEach(() => {
    nock.cleanAll();
    setupPersistentNocks();
  });

  it('should change the email of the account and of its Stripe customer', async () => {
    const stripeCall = nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .post('/v1/customers/cus', (body) => body.email === NEW_EMAIL)
      .reply(200, { id: 'cus', email: NEW_EMAIL });
    const response = await adminRequest('patch', `/admin/api/accounts/${ACCOUNT_WITH_STRIPE}/email`)
      .send({ email: ' New.Billing@GladysAssistant.com' })
      .expect('Content-Type', /json/)
      .expect(200);
    expect(response.body).to.include({ id: ACCOUNT_WITH_STRIPE, name: NEW_EMAIL, status: 'active' });
    expect(response.body).to.not.have.property('stripe_portal_key');
    expect(stripeCall.isDone()).to.equal(true);
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ id: ACCOUNT_WITH_STRIPE });
    expect(account.name).to.equal(NEW_EMAIL);
  });

  it('should only change the database when the account has no Stripe customer', async () => {
    const response = await adminRequest('patch', `/admin/api/accounts/${ACCOUNT_WITH_USERS}/email`)
      .send({ email: NEW_EMAIL })
      .expect(200);
    expect(response.body).to.include({ id: ACCOUNT_WITH_USERS, name: NEW_EMAIL });
    // the users keep their own email
    const users = await TEST_DATABASE_INSTANCE.t_user.find({ account_id: ACCOUNT_WITH_USERS });
    expect(users.map((user) => user.email)).to.not.include(NEW_EMAIL);
  });

  it('should change nothing when Stripe fails', async () => {
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .post('/v1/customers/cus')
      .reply(400, { error: { type: 'invalid_request_error', message: 'Invalid email address' } });
    await adminRequest('patch', `/admin/api/accounts/${ACCOUNT_WITH_STRIPE}/email`)
      .send({ email: NEW_EMAIL })
      .expect(500);
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ id: ACCOUNT_WITH_STRIPE });
    expect(account.name).to.equal('new-account-lost@gladysassistant.com');
  });

  it('should accept the current email of the account', async () => {
    await adminRequest('patch', `/admin/api/accounts/${ACCOUNT_WITH_USERS}/email`)
      .send({ email: 'email-confirmed-two-factor-enabled@gladysprojet.com' })
      .expect(200);
  });

  it('should return 409 when another account has this email', async () => {
    const response = await adminRequest('patch', `/admin/api/accounts/${ACCOUNT_WITH_USERS}/email`)
      .send({ email: 'new-account-lost@gladysassistant.com' })
      .expect(409);
    expect(response.body).to.have.property('error_code', 'ALREADY_EXIST');
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ id: ACCOUNT_WITH_USERS });
    expect(account.name).to.equal('email-confirmed-two-factor-enabled@gladysprojet.com');
  });

  it('should return 422 with an invalid email', async () => {
    await adminRequest('patch', `/admin/api/accounts/${ACCOUNT_WITH_USERS}/email`).send({}).expect(422);
    await adminRequest('patch', `/admin/api/accounts/${ACCOUNT_WITH_USERS}/email`)
      .send({ email: 'not-an-email' })
      .expect(422);
  });

  it('should return 404 for an unknown account', async () => {
    await adminRequest('patch', '/admin/api/accounts/6b0e4a2e-6fd1-4bc5-9b73-8bd6a1a4f4d1/email')
      .send({ email: NEW_EMAIL })
      .expect(404);
  });
});

describe('DELETE /admin/api/accounts/:id', () => {
  it('should delete an account whose subscription is over', async function Test() {
    this.timeout(5000);
    await adminRequest('delete', `/admin/api/accounts/${ACCOUNT_WITH_STRIPE}`)
      .expect('Content-Type', /json/)
      .expect(200);
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ id: ACCOUNT_WITH_STRIPE });
    expect(account).to.equal(null);
  });

  it('should delete an account that never subscribed, with its AI usage', async function Test() {
    this.timeout(5000);
    await TEST_DATABASE_INSTANCE.t_ai_usage.insert({
      account_id: ACCOUNT_WITH_USERS,
      instance_id: '0bc53f3c-1e11-40d3-99a4-bd392a666eaf',
      request_type: 'text',
      total_tokens: 42,
    });
    const googleUsersCacheKey = 'google-users:0bc53f3c-1e11-40d3-99a4-bd392a666eaf';
    await TEST_REDIS_CLIENT.set(googleUsersCacheKey, JSON.stringify([{ id: 'a139e4a6-ec6c-442d-9730-0499155d38d4' }]));
    await adminRequest('delete', `/admin/api/accounts/${ACCOUNT_WITH_USERS}`).expect(200);
    // the instance stops reporting to Google Home
    expect(await TEST_REDIS_CLIENT.get(googleUsersCacheKey)).to.equal('invalidated');
    const aiUsage = await TEST_DATABASE_INSTANCE.t_ai_usage.find({ account_id: ACCOUNT_WITH_USERS });
    expect(aiUsage).to.have.lengthOf(0);
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ id: ACCOUNT_WITH_USERS });
    expect(account).to.equal(null);
    const users = await TEST_DATABASE_INSTANCE.t_user.find({ account_id: ACCOUNT_WITH_USERS });
    expect(users).to.have.lengthOf(0);
    const instances = await TEST_DATABASE_INSTANCE.t_instance.find({ account_id: ACCOUNT_WITH_USERS });
    expect(instances).to.have.lengthOf(0);
  });

  it('should refuse to delete an account with an active subscription', async () => {
    await TEST_DATABASE_INSTANCE.t_account.update(
      { id: ACCOUNT_WITH_STRIPE },
      { stripe_subscription_id: 'sub_active', stripe_customer_id: 'cus_active' },
    );
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/subscriptions')
      .query({ customer: 'cus_active', status: 'all', limit: '100' })
      .reply(200, {
        object: 'list',
        data: [
          {
            id: 'sub_active',
            status: 'active',
            current_period_end: Math.round(new Date().getTime() / 1000) + 30 * 24 * 60 * 60,
          },
        ],
      });
    const response = await adminRequest('delete', `/admin/api/accounts/${ACCOUNT_WITH_STRIPE}`).expect(403);
    expect(response.body).to.have.property('error_code', 'FORBIDDEN');
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ id: ACCOUNT_WITH_STRIPE });
    expect(account).to.not.equal(null);
    expect(account.is_deleted).to.equal(false);
  });

  it('should delete an account whose subscription is canceled even if Stripe still exposes a future period', async () => {
    // yearly subscription canceled for non payment: the unpaid period is still ahead on Stripe
    await TEST_DATABASE_INSTANCE.t_account.update(
      { id: ACCOUNT_WITH_STRIPE },
      { stripe_subscription_id: 'sub_canceled_yearly', stripe_customer_id: 'cus_canceled_yearly' },
    );
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/subscriptions')
      .query({ customer: 'cus_canceled_yearly', status: 'all', limit: '100' })
      .reply(200, {
        object: 'list',
        data: [
          {
            id: 'sub_canceled_yearly',
            status: 'canceled',
            current_period_end: Math.round(new Date().getTime() / 1000) + 200 * 24 * 60 * 60,
          },
        ],
      });
    await adminRequest('delete', `/admin/api/accounts/${ACCOUNT_WITH_STRIPE}`).expect(200);
    expect(await TEST_DATABASE_INSTANCE.t_account.findOne({ id: ACCOUNT_WITH_STRIPE })).to.equal(null);
  });

  it('should delete an account whose Stripe customer no longer exists', async () => {
    await TEST_DATABASE_INSTANCE.t_account.update(
      { id: ACCOUNT_WITH_STRIPE },
      { stripe_subscription_id: 'sub_gone', stripe_customer_id: 'cus_gone' },
    );
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/subscriptions')
      .query({ customer: 'cus_gone', status: 'all', limit: '100' })
      .reply(404, { error: { type: 'invalid_request_error', code: 'resource_missing' } });
    await adminRequest('delete', `/admin/api/accounts/${ACCOUNT_WITH_STRIPE}`).expect(200);
    expect(await TEST_DATABASE_INSTANCE.t_account.findOne({ id: ACCOUNT_WITH_STRIPE })).to.equal(null);
  });

  describe('with a subscription paused at the end of a trial without a card', () => {
    const nockCustomerSubscriptions = () =>
      nock('https://api.stripe.com:443', { encodedQueryParams: true })
        .get('/v1/subscriptions')
        .query({ customer: 'cus_paused', status: 'all', limit: '100' })
        .reply(200, {
          object: 'list',
          data: [
            { id: 'sub_paused', status: 'paused' },
            { id: 'sub_older', status: 'canceled' },
          ],
        });
    // the subscription read again right before canceling it
    const nockSubscription = (status) =>
      nock('https://api.stripe.com:443', { encodedQueryParams: true })
        .get('/v1/subscriptions/sub_paused')
        .reply(200, { id: 'sub_paused', status });
    const nockCancel = (statusCode, body) =>
      nock('https://api.stripe.com:443', { encodedQueryParams: true })
        .delete('/v1/subscriptions/sub_paused')
        .reply(statusCode, body);
    const expectAccountUntouched = async () => {
      const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ id: ACCOUNT_WITH_STRIPE });
      expect(account).to.have.property('is_deleted', false);
      expect(await TEST_DATABASE_INSTANCE.t_backup.find({ account_id: ACCOUNT_WITH_STRIPE })).to.not.have.lengthOf(0);
    };

    beforeEach(async () => {
      await TEST_DATABASE_INSTANCE.t_account.update(
        { id: ACCOUNT_WITH_STRIPE },
        { stripe_subscription_id: 'sub_paused', stripe_customer_id: 'cus_paused', status: 'paused' },
      );
    });

    // an interceptor left unused by a failing test must not leak into the next ones; cleanAll()
    // also wipes the persistent nocks of test/tasks/nock.js, so they are restored
    afterEach(() => {
      nock.cleanAll();
      setupPersistentNocks();
    });

    it('should delete the account and cancel its paused subscription only', async function Test() {
      this.timeout(5000);
      const list = nockCustomerSubscriptions();
      nockSubscription('paused');
      // no interceptor for the canceled subscription: canceling it again would fail the deletion
      const cancel = nockCancel(200, { id: 'sub_paused', status: 'canceled' });
      await adminRequest('delete', `/admin/api/accounts/${ACCOUNT_WITH_STRIPE}`).expect(200);
      expect(list.isDone()).to.equal(true);
      expect(cancel.isDone()).to.equal(true);
      expect(await TEST_DATABASE_INSTANCE.t_account.findOne({ id: ACCOUNT_WITH_STRIPE })).to.equal(null);
    });

    it('should cancel a paused subscription listed on a later page', async function Test() {
      this.timeout(5000);
      nock('https://api.stripe.com:443', { encodedQueryParams: true })
        .get('/v1/subscriptions')
        .query({ customer: 'cus_paused', status: 'all', limit: '100' })
        .reply(200, { object: 'list', has_more: true, data: [{ id: 'sub_older', status: 'canceled' }] });
      const secondPage = nock('https://api.stripe.com:443', { encodedQueryParams: true })
        .get('/v1/subscriptions')
        .query({ customer: 'cus_paused', status: 'all', limit: '100', starting_after: 'sub_older' })
        .reply(200, { object: 'list', has_more: false, data: [{ id: 'sub_paused', status: 'paused' }] });
      nockSubscription('paused');
      const cancel = nockCancel(200, { id: 'sub_paused', status: 'canceled' });
      await adminRequest('delete', `/admin/api/accounts/${ACCOUNT_WITH_STRIPE}`).expect(200);
      expect(secondPage.isDone()).to.equal(true);
      expect(cancel.isDone()).to.equal(true);
      expect(await TEST_DATABASE_INSTANCE.t_account.findOne({ id: ACCOUNT_WITH_STRIPE })).to.equal(null);
    });

    it('should leave the account untouched and cancel on the next attempt when Stripe fails', async function Test() {
      this.timeout(5000);
      nockCustomerSubscriptions();
      nockSubscription('paused');
      nockCancel(500, { error: { type: 'api_error', message: 'Stripe is down' } });
      await adminRequest('delete', `/admin/api/accounts/${ACCOUNT_WITH_STRIPE}`).expect(500);
      // canceled before the claim: the account is not claimed, nothing was removed
      await expectAccountUntouched();

      nockCustomerSubscriptions();
      nockSubscription('paused');
      const cancel = nockCancel(200, { id: 'sub_paused', status: 'canceled' });
      await adminRequest('delete', `/admin/api/accounts/${ACCOUNT_WITH_STRIPE}`).expect(200);
      expect(cancel.isDone()).to.equal(true);
      expect(await TEST_DATABASE_INSTANCE.t_account.findOne({ id: ACCOUNT_WITH_STRIPE })).to.equal(null);
    });

    it('should keep the account of a customer who resumed the subscription since the list', async () => {
      nockCustomerSubscriptions();
      nockSubscription('active');
      const cancel = nockCancel(200, { id: 'sub_paused', status: 'canceled' });
      const response = await adminRequest('delete', `/admin/api/accounts/${ACCOUNT_WITH_STRIPE}`).expect(403);
      expect(response.body).to.have.property('error_code', 'FORBIDDEN');
      // the subscription the customer just paid for is not canceled
      expect(cancel.isDone()).to.equal(false);
      await expectAccountUntouched();
    });

    it('should keep the account of a customer who paid between the last read and the cancellation', async () => {
      nockCustomerSubscriptions();
      nockSubscription('paused');
      // resuming invoiced the subscription: its latest invoice is not the one read before
      const cancel = nockCancel(200, { id: 'sub_paused', status: 'canceled', latest_invoice: 'in_resume' });
      const { telegramService } = TEST_SERVICES;
      const originalSendAlert = telegramService.sendAlert;
      const alerts = [];
      telegramService.sendAlert = async (text) => alerts.push(text);
      try {
        await adminRequest('delete', `/admin/api/accounts/${ACCOUNT_WITH_STRIPE}`).expect(403);
      } finally {
        telegramService.sendAlert = originalSendAlert;
      }
      expect(cancel.isDone()).to.equal(true);
      // the customer must be refunded: an alert says so, and the account is kept
      expect(alerts.some((alert) => alert.includes('sub_paused') && alert.includes('refund'))).to.equal(true);
      await expectAccountUntouched();
    });

    it('should keep the account of a customer who resumed the subscription after a failed attempt', async () => {
      nockCustomerSubscriptions();
      nockSubscription('paused');
      nockCancel(500, { error: { type: 'api_error', message: 'Stripe is down' } });
      await adminRequest('delete', `/admin/api/accounts/${ACCOUNT_WITH_STRIPE}`).expect(500);

      // the customer resumes the subscription before the next attempt
      nock('https://api.stripe.com:443', { encodedQueryParams: true })
        .get('/v1/subscriptions')
        .query({ customer: 'cus_paused', status: 'all', limit: '100' })
        .reply(200, { object: 'list', data: [{ id: 'sub_paused', status: 'active' }] });
      await adminRequest('delete', `/admin/api/accounts/${ACCOUNT_WITH_STRIPE}`).expect(403);
      await expectAccountUntouched();
    });
  });

  it('should return 404 for an unknown account', async () => {
    await adminRequest('delete', '/admin/api/accounts/6b0e4a2e-6fd1-4bc5-9b73-8bd6a1a4f4d1').expect(404);
  });
});
