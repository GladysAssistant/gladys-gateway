const crypto = require('crypto');
const speakeasy = require('speakeasy');
const request = require('supertest');
const nock = require('nock');
const { expect } = require('chai');
const configTest = require('../../../tasks/config');
const { setupPersistentNocks } = require('../../../tasks/nock');

describe('GET /accounts/users', () => {
  it('should return all users in same account as me', () =>
    request(TEST_BACKEND_APP)
      .get('/accounts/users')
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .expect('Content-Type', /json/)
      .expect(200)
      .then((response) => {
        expect(response.body).to.be.instanceOf(Array);
        response.body.forEach((user) => {
          expect(user).to.have.property('email');
          expect(user).to.have.property('is_invitation');
          // the Gladys user each user or invitation is linked to
          expect(user).to.have.property('gladys_4_user_id');
          // an invitation never exposes its token hash
          expect(user).to.not.have.property('token_hash');
        });
        const invitation = response.body.find((user) => user.id === 'c5d3a6e0-7b1f-4c2e-9a8d-2f4b6e8a1c3d');
        expect(invitation).to.include({
          is_invitation: true,
          gladys_4_user_id: '5a1f2b3c-4d5e-4f60-8a7b-9c0d1e2f3a4b',
        });
      }));
});

describe('POST /accounts/subscribe', () => {
  it('should subscribe to monthly plan and return next expiration', () =>
    request(TEST_BACKEND_APP)
      .post('/accounts/subscribe')
      .send({
        stripe_source_id: 'stripe-source-id-sample',
      })
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .expect('Content-Type', /json/)
      .expect(200)
      .then((response) => {
        expect(response.body).to.have.property('current_period_end');
      }));
});

describe('PATCH /accounts/users/:id', () => {
  it('should link a user of the account to a Gladys user', async () => {
    const response = await request(TEST_BACKEND_APP)
      .patch('/accounts/users/3b69f1c5-d36c-419d-884c-50b9dd6e33e4')
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .send({ gladys_4_user_id: 'df033006-ee42-4b94-a324-3f558171c493' })
      .expect('Content-Type', /json/)
      .expect(200);
    expect(response.body).to.deep.equal({
      id: '3b69f1c5-d36c-419d-884c-50b9dd6e33e4',
      gladys_4_user_id: 'df033006-ee42-4b94-a324-3f558171c493',
    });
    const users = await request(TEST_BACKEND_APP)
      .get('/accounts/users')
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .expect(200);
    const linkedUser = users.body.find((user) => user.id === '3b69f1c5-d36c-419d-884c-50b9dd6e33e4');
    expect(linkedUser.gladys_4_user_id).to.equal('df033006-ee42-4b94-a324-3f558171c493');
  });

  it('should unlink a user of the account', async () => {
    const response = await request(TEST_BACKEND_APP)
      .patch('/accounts/users/3b69f1c5-d36c-419d-884c-50b9dd6e33e4')
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .send({ gladys_4_user_id: null })
      .expect('Content-Type', /json/)
      .expect(200);
    expect(response.body.gladys_4_user_id).to.equal(null);
  });

  it('should keep the link when the same Gladys user is set again on the same user', async () => {
    await request(TEST_BACKEND_APP)
      .patch('/accounts/users/3b69f1c5-d36c-419d-884c-50b9dd6e33e4')
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .send({ gladys_4_user_id: 'df033006-ee42-4b94-a324-3f558171c493' })
      .expect(200);
    await request(TEST_BACKEND_APP)
      .patch('/accounts/users/3b69f1c5-d36c-419d-884c-50b9dd6e33e4')
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .send({ gladys_4_user_id: 'df033006-ee42-4b94-a324-3f558171c493' })
      .expect(200);
  });

  it('should not link a user to a Gladys user already linked to another user', async () => {
    await request(TEST_BACKEND_APP)
      .patch('/accounts/users/3b69f1c5-d36c-419d-884c-50b9dd6e33e4')
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .send({ gladys_4_user_id: 'df033006-ee42-4b94-a324-3f558171c493' })
      .expect(200);
    await request(TEST_BACKEND_APP)
      .patch('/accounts/users/bdb1a902-a65e-46f9-8c2a-5c09840e2e10')
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .send({ gladys_4_user_id: 'df033006-ee42-4b94-a324-3f558171c493' })
      .expect('Content-Type', /json/)
      .expect(409);
  });

  it('should not link a user to a Gladys user a pending invitation is for', () =>
    request(TEST_BACKEND_APP)
      .patch('/accounts/users/3b69f1c5-d36c-419d-884c-50b9dd6e33e4')
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      // the fixture invitation is pending for this Gladys user
      .send({ gladys_4_user_id: '5a1f2b3c-4d5e-4f60-8a7b-9c0d1e2f3a4b' })
      .expect('Content-Type', /json/)
      .expect(409));

  it('should return 422 when gladys_4_user_id is not a uuid', () =>
    request(TEST_BACKEND_APP)
      .patch('/accounts/users/3b69f1c5-d36c-419d-884c-50b9dd6e33e4')
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .send({ gladys_4_user_id: 'not-a-uuid' })
      .expect('Content-Type', /json/)
      .expect(422));

  it('should return 422 when gladys_4_user_id is missing', () =>
    request(TEST_BACKEND_APP)
      .patch('/accounts/users/3b69f1c5-d36c-419d-884c-50b9dd6e33e4')
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .send({})
      .expect('Content-Type', /json/)
      .expect(422));

  it('should return 404 for a user who is not in the account', () =>
    request(TEST_BACKEND_APP)
      .patch('/accounts/users/00000000-0000-4000-8000-000000000000')
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .send({ gladys_4_user_id: 'df033006-ee42-4b94-a324-3f558171c493' })
      .expect('Content-Type', /json/)
      .expect(404));

  it('should return 403 when the user is not admin', async () => {
    await TEST_DATABASE_INSTANCE.t_user.update({ id: 'a139e4a6-ec6c-442d-9730-0499155d38d4' }, { role: 'user' });
    await request(TEST_BACKEND_APP)
      .patch('/accounts/users/3b69f1c5-d36c-419d-884c-50b9dd6e33e4')
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .send({ gladys_4_user_id: 'df033006-ee42-4b94-a324-3f558171c493' })
      .expect('Content-Type', /json/)
      .expect(403);
  });
});

describe('POST /accounts/users/:id/reset-two-factor', () => {
  // the admin of jwtAccessTokenDashboard has two factor enabled with this secret
  const adminTwoFactorSecret = 'N5VTSUKVNBUDKZZFKQZUU2BEJ4SHMYZGNBAE652TO5HWQZ2VPV2Q';
  const userToResetId = '3b69f1c5-d36c-419d-884c-50b9dd6e33e4';

  const enableTwoFactorOnUserToReset = () =>
    TEST_DATABASE_INSTANCE.t_user.update(
      { id: userToResetId },
      { two_factor_enabled: true, two_factor_recovery_codes: ['hash-1', 'hash-2'] },
    );

  it('should reset the two factor of a user of the account', async () => {
    await enableTwoFactorOnUserToReset();
    const response = await request(TEST_BACKEND_APP)
      .post(`/accounts/users/${userToResetId}/reset-two-factor`)
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .send({ two_factor_code: speakeasy.totp({ secret: adminTwoFactorSecret }) })
      .expect('Content-Type', /json/)
      .expect(200);
    expect(response.body).to.deep.equal({ id: userToResetId, two_factor_enabled: false });
    const user = await TEST_DATABASE_INSTANCE.t_user.findOne({ id: userToResetId });
    expect(user.two_factor_enabled).to.equal(false);
    expect(user.two_factor_secret).to.equal(null);
    expect(user.two_factor_recovery_codes).to.equal(null);
  });

  it('should return 403 with a wrong two factor code of the admin, and keep the user untouched', async () => {
    await enableTwoFactorOnUserToReset();
    await request(TEST_BACKEND_APP)
      .post(`/accounts/users/${userToResetId}/reset-two-factor`)
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .send({ two_factor_code: '000000' })
      .expect('Content-Type', /json/)
      .expect(403);
    const user = await TEST_DATABASE_INSTANCE.t_user.findOne({ id: userToResetId });
    expect(user.two_factor_enabled).to.equal(true);
    expect(user.two_factor_secret).to.equal(adminTwoFactorSecret);
  });

  it('should return 422 without the two factor code of the admin', () =>
    request(TEST_BACKEND_APP)
      .post(`/accounts/users/${userToResetId}/reset-two-factor`)
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .send({})
      .expect('Content-Type', /json/)
      .expect(422));

  it('should return 403 when the admin resets their own two factor', () =>
    request(TEST_BACKEND_APP)
      .post('/accounts/users/a139e4a6-ec6c-442d-9730-0499155d38d4/reset-two-factor')
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .send({ two_factor_code: speakeasy.totp({ secret: adminTwoFactorSecret }) })
      .expect('Content-Type', /json/)
      .expect(403));

  it('should return 403 when the user is not admin', async () => {
    await TEST_DATABASE_INSTANCE.t_user.update({ id: 'a139e4a6-ec6c-442d-9730-0499155d38d4' }, { role: 'user' });
    await request(TEST_BACKEND_APP)
      .post(`/accounts/users/${userToResetId}/reset-two-factor`)
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .send({ two_factor_code: speakeasy.totp({ secret: adminTwoFactorSecret }) })
      .expect('Content-Type', /json/)
      .expect(403);
  });

  it('should return 404 for a user who is not in the account', () =>
    request(TEST_BACKEND_APP)
      .post('/accounts/users/00000000-0000-4000-8000-000000000000/reset-two-factor')
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .send({ two_factor_code: speakeasy.totp({ secret: adminTwoFactorSecret }) })
      .expect('Content-Type', /json/)
      .expect(404));
});

describe('POST /accounts/users/:id/revoke', () => {
  it('should revoke a user', () =>
    request(TEST_BACKEND_APP)
      .post('/accounts/users/3b69f1c5-d36c-419d-884c-50b9dd6e33e4/revoke')
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .expect('Content-Type', /json/)
      .expect(200)
      .then((response) => {
        expect(response.body).to.have.property('success', true);
      }));

  it('should revoke the Open API keys of the revoked user', async () => {
    const revokedUserId = '3b69f1c5-d36c-419d-884c-50b9dd6e33e4';
    const openApiKey = 'open-api-key-of-the-revoked-user';
    await TEST_DATABASE_INSTANCE.t_open_api_key.insert({
      name: 'Home Assistant',
      user_id: revokedUserId,
      api_key_hash: crypto.createHash('sha256').update(openApiKey).digest('hex'),
    });

    await request(TEST_BACKEND_APP)
      .post(`/accounts/users/${revokedUserId}/revoke`)
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .expect(200);

    const keys = await TEST_DATABASE_INSTANCE.t_open_api_key.find({ user_id: revokedUserId });
    expect(keys).to.have.lengthOf(1);
    expect(keys[0]).to.have.property('revoked', true);
    await request(TEST_BACKEND_APP).post(`/v1/api/event/${openApiKey}`).send({}).expect(401);
    // the keys of the other users of the account are untouched
    const otherKeys = await TEST_DATABASE_INSTANCE.t_open_api_key.find({
      user_id: 'a139e4a6-ec6c-442d-9730-0499155d38d4',
    });
    expect(otherKeys.map((key) => key.revoked)).to.deep.equal([false]);
  });

  it('should generate a new stripe portal key, the revoked user may know the previous one', async () => {
    await request(TEST_BACKEND_APP)
      .post('/accounts/users/3b69f1c5-d36c-419d-884c-50b9dd6e33e4/revoke')
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .expect(200);

    const account = await TEST_DATABASE_INSTANCE.t_account.findOne('b2d23f66-487d-493f-8acb-9c8adb400def');
    expect(account.stripe_portal_key).to.be.a('string');
    expect(account.stripe_portal_key).to.not.equal('fee71731-5928-4f2f-a74b-c7858d39372f');
    await request(TEST_BACKEND_APP)
      .get('/accounts/stripe_customer_portal/fee71731-5928-4f2f-a74b-c7858d39372f')
      .expect(404);
  });

  it('should refuse an admin removed from the account, with an access token issued before', async () => {
    await TEST_DATABASE_INSTANCE.t_user.update('a139e4a6-ec6c-442d-9730-0499155d38d4', { is_deleted: true });
    await request(TEST_BACKEND_APP)
      .post('/accounts/users/3b69f1c5-d36c-419d-884c-50b9dd6e33e4/revoke')
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .expect('Content-Type', /json/)
      .expect(403);
    const user = await TEST_DATABASE_INSTANCE.t_user.findOne('3b69f1c5-d36c-419d-884c-50b9dd6e33e4');
    expect(user).to.have.property('is_deleted', false);
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne('b2d23f66-487d-493f-8acb-9c8adb400def');
    expect(account).to.have.property('stripe_portal_key', 'fee71731-5928-4f2f-a74b-c7858d39372f');
  });

  it('should return 404 when the user is not in the account', () =>
    request(TEST_BACKEND_APP)
      .post('/accounts/users/8f3a2c1e-6b4d-4e7f-9a1b-2c3d4e5f6a7b/revoke')
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .expect(404));
});

describe('POST /accounts/resubscribe', () => {
  afterEach(() => {
    // cleanAll() below also wipes the persistent global nocks of test/tasks/nock.js
    nock.cleanAll();
    setupPersistentNocks();
  });

  it('should link the new subscription to the account, with its status', async () => {
    await TEST_DATABASE_INSTANCE.t_account.update('b2d23f66-487d-493f-8acb-9c8adb400def', {
      stripe_customer_id: 'cus_canceled',
      stripe_subscription_id: 'sub_canceled',
      status: 'canceled',
    });
    // the persistent mock of POST /v1/subscriptions has no status
    nock.cleanAll();
    nock('https://api.stripe.com:443')
      .post('/v1/subscriptions')
      .reply(200, {
        id: 'sub_again',
        status: 'incomplete',
        current_period_end: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
      });

    await request(TEST_BACKEND_APP)
      .post('/accounts/resubscribe')
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .expect('Content-Type', /json/)
      .expect(200);

    // its updates can reach the webhook before the subscription is linked: they are then
    // ignored, the status of the new subscription must not wait for the next one
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne('b2d23f66-487d-493f-8acb-9c8adb400def');
    expect(account).to.include({ stripe_subscription_id: 'sub_again', status: 'incomplete' });
  });

  describe('of an account paused at the end of a trial without a card', () => {
    const nockPausedSubscription = (status) => {
      nock('https://api.stripe.com:443', { encodedQueryParams: true })
        .get('/v1/subscriptions')
        .query({ customer: 'cus_paused', status: 'all', limit: '100' })
        .reply(200, { object: 'list', data: [{ id: 'sub_paused', status: 'paused' }] });
      nock('https://api.stripe.com:443', { encodedQueryParams: true })
        .get('/v1/subscriptions/sub_paused')
        .reply(200, { id: 'sub_paused', status, latest_invoice: 'in_trial' });
    };

    beforeEach(async () => {
      await TEST_DATABASE_INSTANCE.t_account.update('b2d23f66-487d-493f-8acb-9c8adb400def', {
        stripe_customer_id: 'cus_paused',
        stripe_subscription_id: 'sub_paused',
        status: 'paused',
      });
      // the persistent mock of POST /v1/subscriptions has no status
      nock.cleanAll();
    });

    it('should cancel the paused subscription before creating the new one', async () => {
      nockPausedSubscription('paused');
      const cancel = nock('https://api.stripe.com:443', { encodedQueryParams: true })
        .delete('/v1/subscriptions/sub_paused')
        .reply(200, { id: 'sub_paused', status: 'canceled', latest_invoice: 'in_trial' });
      nock('https://api.stripe.com:443')
        .post('/v1/subscriptions')
        .reply(200, {
          id: 'sub_again',
          status: 'active',
          current_period_end: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
        });

      await request(TEST_BACKEND_APP)
        .post('/accounts/resubscribe')
        .set('Accept', 'application/json')
        .set('Authorization', configTest.jwtAccessTokenDashboard)
        .expect(200);

      expect(cancel.isDone()).to.equal(true);
      const account = await TEST_DATABASE_INSTANCE.t_account.findOne('b2d23f66-487d-493f-8acb-9c8adb400def');
      expect(account).to.include({ stripe_subscription_id: 'sub_again', status: 'active' });
    });

    it('should not create a second subscription when the paused one was resumed in the meantime', async () => {
      nockPausedSubscription('active');
      const creation = nock('https://api.stripe.com:443').post('/v1/subscriptions').reply(200, { id: 'sub_again' });

      await request(TEST_BACKEND_APP)
        .post('/accounts/resubscribe')
        .set('Accept', 'application/json')
        .set('Authorization', configTest.jwtAccessTokenDashboard)
        .expect(403);

      expect(creation.isDone()).to.equal(false);
      const account = await TEST_DATABASE_INSTANCE.t_account.findOne('b2d23f66-487d-493f-8acb-9c8adb400def');
      expect(account).to.include({ stripe_subscription_id: 'sub_paused' });
    });
  });
});

describe('Billing actions of a user who is not admin', () => {
  beforeEach(async () => {
    await TEST_DATABASE_INSTANCE.t_user.update('a139e4a6-ec6c-442d-9730-0499155d38d4', { role: 'user' });
  });

  [
    ['post', '/accounts/subscribe', { stripe_source_id: 'stripe-source-id-sample' }],
    ['post', '/accounts/resubscribe', {}],
    ['post', '/accounts/upgrade-to-yearly', {}],
    ['patch', '/accounts/source', { stripe_source_id: 'stripe-source-id-sample' }],
    ['post', '/accounts/cancel', {}],
  ].forEach(([method, route, body]) => {
    it(`should refuse ${method.toUpperCase()} ${route}`, () => {
      const agent = request(TEST_BACKEND_APP);
      return agent[method](route)
        .send(body)
        .set('Accept', 'application/json')
        .set('Authorization', configTest.jwtAccessTokenDashboard)
        .expect('Content-Type', /json/)
        .expect(403);
    });
  });

  it('should refuse the billing actions of a user removed from the account', async () => {
    await TEST_DATABASE_INSTANCE.t_user.update('a139e4a6-ec6c-442d-9730-0499155d38d4', {
      role: 'admin',
      is_deleted: true,
    });
    await request(TEST_BACKEND_APP)
      .post('/accounts/cancel')
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .expect('Content-Type', /json/)
      .expect(403);
  });
});

describe('GET /accounts/invoices', () => {
  it('should return invoices', () =>
    request(TEST_BACKEND_APP)
      .get('/accounts/invoices')
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .expect('Content-Type', /json/)
      .expect(200)
      .then((response) => {
        expect(response.body).to.deep.equal([
          {
            id: '88b4b295-deae-4452-a5f0-e67f18cf6abe',
            hosted_invoice_url: 'test',
            invoice_pdf: 'test',
            amount_paid: 999,
            created_at: '2018-10-16T02:21:25.901Z',
          },
        ]);
      }));
});

describe('GET /accounts/stripe_customer_portal/:id', () => {
  it('should redirect to stripe customer portal', async () => {
    await request(TEST_BACKEND_APP)
      .get('/accounts/stripe_customer_portal/5959fcac-71b7-4a0e-8d67-5ab3f616f703')
      .expect(302)
      .then((response) => {
        expect(response.text).to.equal('Found. Redirecting to https://billing.stripe.com/session/SESSION_SECRET');
      });
  });
  it('should return 404 not found', async () => {
    await request(TEST_BACKEND_APP)
      .get('/accounts/stripe_customer_portal/a70ada04-3362-4e6f-b79f-c827d3604354')
      .expect(404);
  });
});

describe('GET /accounts/plan', () => {
  beforeEach(async () => {
    await TEST_DATABASE_INSTANCE.t_account.update(
      {
        id: 'b2d23f66-487d-493f-8acb-9c8adb400def',
      },
      { stripe_customer_id: 'cus2', stripe_subscription_id: 'sub2' },
    );
  });
  it('should return current monthly plan', async () => {
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/subscriptions/sub2')
      .reply(200, {
        current_period_end: 1289482682000, // in 2010
        items: {
          object: 'list',
          data: [
            {
              id: 'si_NBVYq3r2lK1gEk',
              object: 'subscription_item',
              billing_thresholds: null,
              created: 1673936436,
              metadata: {},
              price: {
                id: 'plan_De00Arwr1Or8zh',
                object: 'price',
                active: true,
                billing_scheme: 'per_unit',
                created: 1537510859,
                currency: 'eur',
                custom_unit_amount: null,
                livemode: false,
                lookup_key: null,
                metadata: {},
                nickname: 'Monthly',
                product: 'prod_De00NxBNNLv3Hg',
                recurring: {
                  aggregate_usage: null,
                  interval: 'month',
                  interval_count: 1,
                  usage_type: 'licensed',
                },
                tax_behavior: 'unspecified',
                tiers_mode: null,
                transform_quantity: null,
                type: 'recurring',
                unit_amount: 999,
                unit_amount_decimal: '999',
              },
              quantity: 1,
              subscription: 'sub_1MR8X9KgPjCBPRbMXHG27mhl',
              tax_rates: [],
            },
          ],
          has_more: false,
          url: '/v1/subscription_items?subscription=sub_1MR8X9KgPjCBPRbMXHG27mhl',
        },
      });
    const response = await request(TEST_BACKEND_APP)
      .get('/accounts/plan')
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .expect(200);
    expect(response.body).to.deep.equal({ plan: 'monthly', product: 'plus' });
  });
  it('should return current yearly plan', async () => {
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/subscriptions/sub2')
      .reply(200, {
        current_period_end: 1289482682000, // in 2010
        items: {
          object: 'list',
          data: [
            {
              id: 'si_NBVYq3r2lK1gEk',
              object: 'subscription_item',
              billing_thresholds: null,
              created: 1673936436,
              metadata: {},
              price: {
                id: 'price_1KsN4JKgPjCBPRbMF3Uxsja8',
                object: 'price',
                active: true,
                billing_scheme: 'per_unit',
                created: 1537510859,
                currency: 'eur',
                custom_unit_amount: null,
                livemode: false,
                lookup_key: null,
                metadata: {},
                nickname: 'Yearly',
                product: 'prod_De00NxBNNLv3Hg',
                recurring: {
                  aggregate_usage: null,
                  interval: 'year',
                  interval_count: 1,
                  usage_type: 'licensed',
                },
                tax_behavior: 'unspecified',
                tiers_mode: null,
                transform_quantity: null,
                type: 'recurring',
                unit_amount: 9999,
                unit_amount_decimal: '9999',
              },
              quantity: 1,
              subscription: 'sub_1MR8X9KgPjCBPRbMXHG27mhl',
              tax_rates: [],
            },
          ],
          has_more: false,
          url: '/v1/subscription_items?subscription=sub_1MR8X9KgPjCBPRbMXHG27mhl',
        },
      });
    const response = await request(TEST_BACKEND_APP)
      .get('/accounts/plan')
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .expect(200);
    expect(response.body).to.deep.equal({ plan: 'yearly', product: 'plus' });
  });
  it('should return current lite monthly plan', async () => {
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/subscriptions/sub2')
      .reply(200, {
        current_period_end: 1289482682000, // in 2010
        items: {
          object: 'list',
          data: [
            {
              id: 'si_lite_monthly',
              object: 'subscription_item',
              price: {
                id: 'price_lite_monthly',
                object: 'price',
                product: process.env.STRIPE_LITE_PLAN_PRODUCT_ID,
                recurring: {
                  interval: 'month',
                  interval_count: 1,
                },
                type: 'recurring',
              },
              quantity: 1,
            },
          ],
          has_more: false,
        },
      });
    const response = await request(TEST_BACKEND_APP)
      .get('/accounts/plan')
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .expect(200);
    expect(response.body).to.deep.equal({ plan: 'monthly', product: 'lite' });
  });
  it('should return current lite yearly plan', async () => {
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/subscriptions/sub2')
      .reply(200, {
        current_period_end: 1289482682000, // in 2010
        items: {
          object: 'list',
          data: [
            {
              id: 'si_lite_yearly',
              object: 'subscription_item',
              price: {
                id: 'price_lite_yearly',
                object: 'price',
                product: process.env.STRIPE_LITE_PLAN_PRODUCT_ID,
                recurring: {
                  interval: 'year',
                  interval_count: 1,
                },
                type: 'recurring',
              },
              quantity: 1,
            },
          ],
          has_more: false,
        },
      });
    const response = await request(TEST_BACKEND_APP)
      .get('/accounts/plan')
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .expect(200);
    expect(response.body).to.deep.equal({ plan: 'yearly', product: 'lite' });
  });
  it('should return legacy plus yearly price based on interval', async () => {
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/subscriptions/sub2')
      .reply(200, {
        current_period_end: 1289482682000, // in 2010
        items: {
          object: 'list',
          data: [
            {
              id: 'si_legacy',
              object: 'subscription_item',
              price: {
                id: 'price_legacy_plus_yearly',
                object: 'price',
                product: 'prod_De00NxBNNLv3Hg',
                recurring: {
                  interval: 'year',
                  interval_count: 1,
                },
                type: 'recurring',
              },
              quantity: 1,
            },
          ],
          has_more: false,
        },
      });
    const response = await request(TEST_BACKEND_APP)
      .get('/accounts/plan')
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .expect(200);
    expect(response.body).to.deep.equal({ plan: 'yearly', product: 'plus' });
  });
  it('should return unknown plan instead of an error when subscription has no item', async () => {
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/subscriptions/sub2')
      .reply(200, {
        current_period_end: 1289482682000, // in 2010
        items: {
          object: 'list',
          data: [],
          has_more: false,
          url: '/v1/subscription_items?subscription=sub_1MR8X9KgPjCBPRbMXHG27mhl',
        },
      });
    const response = await request(TEST_BACKEND_APP)
      .get('/accounts/plan')
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .expect(200);
    expect(response.body).to.deep.equal({ plan: 'unknown', product: 'unknown' });
  });
  it('should return unknown plan without calling Stripe when account has no subscription', async () => {
    await TEST_DATABASE_INSTANCE.t_account.update(
      {
        id: 'b2d23f66-487d-493f-8acb-9c8adb400def',
      },
      { stripe_subscription_id: null },
    );
    // No Stripe mock on purpose: the Stripe SDK throws on a null id, so a 200
    // here proves Stripe was never called.
    const response = await request(TEST_BACKEND_APP)
      .get('/accounts/plan')
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .expect(200);
    expect(response.body).to.deep.equal({ plan: 'unknown', product: 'unknown' });
  });
});

describe('POST /accounts/upgrade-to-yearly', () => {
  beforeEach(async () => {
    await TEST_DATABASE_INSTANCE.t_account.update(
      {
        id: 'b2d23f66-487d-493f-8acb-9c8adb400def',
      },
      { stripe_customer_id: 'cus2', stripe_subscription_id: 'sub2' },
    );
  });
  it('should update account to yearly plan', async () => {
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/subscriptions/sub2')
      .twice()
      .reply(200, {
        id: 'sub2',
        current_period_end: 1289482682000, // in 2010
        items: {
          object: 'list',
          data: [
            {
              id: 'si_NBVYq3r2lK1gEk',
              object: 'subscription_item',
              billing_thresholds: null,
              created: 1673936436,
              metadata: {},
              price: {
                id: 'plan_De00Arwr1Or8zh',
                object: 'price',
                active: true,
                billing_scheme: 'per_unit',
                created: 1537510859,
                currency: 'eur',
                custom_unit_amount: null,
                livemode: false,
                lookup_key: null,
                metadata: {},
                nickname: 'Monthly',
                product: 'prod_De00NxBNNLv3Hg',
                recurring: {
                  aggregate_usage: null,
                  interval: 'month',
                  interval_count: 1,
                  usage_type: 'licensed',
                },
                tax_behavior: 'unspecified',
                tiers_mode: null,
                transform_quantity: null,
                type: 'recurring',
                unit_amount: 999,
                unit_amount_decimal: '999',
              },
              quantity: 1,
              subscription: 'sub_1MR8X9KgPjCBPRbMXHG27mhl',
              tax_rates: [],
            },
          ],
          has_more: false,
          url: '/v1/subscription_items?subscription=sub_1MR8X9KgPjCBPRbMXHG27mhl',
        },
      });
    nock('https://api.stripe.com:443', { encodedQueryParams: true }).post('/v1/subscriptions/sub2').reply(200, {
      current_period_end: 1289482682000, // in 2010
    });
    const response = await request(TEST_BACKEND_APP)
      .post('/accounts/upgrade-to-yearly')
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .expect(200);
    expect(response.body).to.deep.equal({ success: true });
  });
  it('should refuse to upgrade a Gladys Lite subscription to the Plus yearly price', async () => {
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/subscriptions/sub2')
      .reply(200, {
        id: 'sub2',
        current_period_end: 1289482682000, // in 2010
        items: {
          object: 'list',
          data: [
            {
              id: 'si_lite_monthly',
              object: 'subscription_item',
              price: {
                id: 'price_lite_monthly',
                object: 'price',
                product: process.env.STRIPE_LITE_PLAN_PRODUCT_ID,
                recurring: {
                  interval: 'month',
                  interval_count: 1,
                },
                type: 'recurring',
              },
              quantity: 1,
            },
          ],
          has_more: false,
        },
      });
    const stripeUpdate = nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .post('/v1/subscriptions/sub2')
      .reply(200, {});
    const response = await request(TEST_BACKEND_APP)
      .post('/accounts/upgrade-to-yearly')
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .expect(403);
    expect(response.body).to.have.property('error_code', 'FORBIDDEN');
    expect(stripeUpdate.isDone()).to.equal(false);
    nock.cleanAll();
  });
});

describe('GET /accounts/source', () => {
  beforeEach(async () => {
    await TEST_DATABASE_INSTANCE.t_account.update(
      {
        id: 'b2d23f66-487d-493f-8acb-9c8adb400def',
      },
      { stripe_customer_id: 'cus2', stripe_subscription_id: 'sub2' },
    );
  });
  const CURRENT_PERIOD_END = 1750000000; // seconds, as returned by Stripe
  // Matches only a query asking for exactly these Stripe expansions, whatever
  // key format the query parser produced (expand[] or expand[0]/expand[1]).
  const expectsExpansions =
    (...expansions) =>
    (actualQuery) => {
      const values = Object.entries(actualQuery)
        .filter(([key]) => key === 'expand' || key.startsWith('expand['))
        .flatMap(([, value]) => (Array.isArray(value) ? value : [value]));
      return values.length === expansions.length && expansions.every((expansion) => values.includes(expansion));
    };
  const nockSubscription = (subscription = {}) =>
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/subscriptions/sub2')
      .reply(200, {
        id: 'sub2',
        canceled_at: null,
        current_period_end: CURRENT_PERIOD_END,
        default_payment_method: null,
        ...subscription,
      });
  const nockCustomer = (customer) =>
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/customers/cus2')
      .query(expectsExpansions('sources', 'invoice_settings.default_payment_method'))
      .reply(200, customer);
  it('should return a legacy card source', async () => {
    nockCustomer({
      id: 'cus2',
      invoice_settings: { default_payment_method: null },
      sources: {
        data: [{ brand: 'Visa', country: 'FR', exp_month: 12, exp_year: 2030, last4: '4242' }],
      },
    });
    nockSubscription();
    const response = await request(TEST_BACKEND_APP)
      .get('/accounts/source')
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .expect(200);
    expect(response.body).to.deep.equal({
      type: 'card',
      brand: 'Visa',
      country: 'FR',
      exp_month: 12,
      exp_year: 2030,
      last4: '4242',
      canceled_at: null,
      current_period_end: new Date(CURRENT_PERIOD_END * 1000).toISOString(),
    });
  });
  it('should return the card set as default PaymentMethod on the customer', async () => {
    nockCustomer({
      id: 'cus2',
      invoice_settings: {
        default_payment_method: {
          id: 'pm_1',
          object: 'payment_method',
          type: 'card',
          card: { brand: 'mastercard', country: 'FR', exp_month: 4, exp_year: 2031, last4: '4444' },
        },
      },
      sources: { data: [] },
    });
    nockSubscription();
    const response = await request(TEST_BACKEND_APP)
      .get('/accounts/source')
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .expect(200);
    expect(response.body).to.deep.equal({
      type: 'card',
      brand: 'mastercard',
      country: 'FR',
      exp_month: 4,
      exp_year: 2031,
      last4: '4444',
      canceled_at: null,
      current_period_end: new Date(CURRENT_PERIOD_END * 1000).toISOString(),
    });
  });
  it('should return a PayPal default PaymentMethod', async () => {
    nockCustomer({
      id: 'cus2',
      invoice_settings: {
        default_payment_method: {
          id: 'pm_2',
          object: 'payment_method',
          type: 'paypal',
          paypal: { payer_email: 'user@example.com' },
        },
      },
      sources: { data: [] },
    });
    nockSubscription();
    const response = await request(TEST_BACKEND_APP)
      .get('/accounts/source')
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .expect(200);
    expect(response.body).to.deep.equal({
      type: 'paypal',
      brand: null,
      country: null,
      exp_month: null,
      exp_year: null,
      last4: null,
      canceled_at: null,
      current_period_end: new Date(CURRENT_PERIOD_END * 1000).toISOString(),
    });
  });
  it('should return the payment method kept as default on the subscription (Stripe Checkout)', async () => {
    nockCustomer({
      id: 'cus2',
      invoice_settings: { default_payment_method: null },
      sources: { data: [] },
    });
    nockSubscription({ default_payment_method: 'pm_3' });
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/payment_methods/pm_3')
      .reply(200, {
        id: 'pm_3',
        object: 'payment_method',
        type: 'card',
        card: { brand: 'visa', country: 'DE', exp_month: 7, exp_year: 2032, last4: '1234' },
      });
    const response = await request(TEST_BACKEND_APP)
      .get('/accounts/source')
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .expect(200);
    expect(response.body).to.deep.equal({
      type: 'card',
      brand: 'visa',
      country: 'DE',
      exp_month: 7,
      exp_year: 2032,
      last4: '1234',
      canceled_at: null,
      current_period_end: new Date(CURRENT_PERIOD_END * 1000).toISOString(),
    });
  });
  it('should prefer the subscription default over the customer default, like Stripe does', async () => {
    nockCustomer({
      id: 'cus2',
      invoice_settings: {
        default_payment_method: {
          id: 'pm_customer',
          object: 'payment_method',
          type: 'card',
          card: { brand: 'mastercard', country: 'FR', exp_month: 4, exp_year: 2031, last4: '4444' },
        },
      },
      sources: { data: [] },
    });
    nockSubscription({ default_payment_method: 'pm_sub' });
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/payment_methods/pm_sub')
      .reply(200, {
        id: 'pm_sub',
        object: 'payment_method',
        type: 'card',
        card: { brand: 'visa', country: 'DE', exp_month: 7, exp_year: 2032, last4: '1234' },
      });
    const response = await request(TEST_BACKEND_APP)
      .get('/accounts/source')
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .expect(200);
    expect(response.body).to.deep.equal({
      type: 'card',
      brand: 'visa',
      country: 'DE',
      exp_month: 7,
      exp_year: 2032,
      last4: '1234',
      canceled_at: null,
      current_period_end: new Date(CURRENT_PERIOD_END * 1000).toISOString(),
    });
  });
  it('should return null when the account has no payment method at all', async () => {
    nockCustomer({
      id: 'cus2',
      invoice_settings: { default_payment_method: null },
      sources: { data: [] },
    });
    nockSubscription();
    const response = await request(TEST_BACKEND_APP)
      .get('/accounts/source')
      .set('Accept', 'application/json')
      .set('Authorization', configTest.jwtAccessTokenDashboard)
      .expect(200);
    expect(response.body).to.equal(null);
  });
});
