const request = require('supertest');
const nock = require('nock');
const { expect } = require('chai');
const Stripe = require('stripe');
const { setupPersistentNocks } = require('../../../tasks/nock');

describe('stripeWebhook', () => {
  const stripe = Stripe(process.env.STRIPE_SECRET_KEY);
  beforeEach(async () => {});
  it('should create new account with plus plan', async () => {
    const event = {
      id: 'evt_test_webhook',
      object: 'event',
      type: 'checkout.session.completed',
      data: {
        object: {
          customer: 'cusnew',
          subscription: 'subnew',
        },
      },
    };
    const stringEvent = JSON.stringify(event);
    const signatureHeader = stripe.webhooks.generateTestHeaderString({
      payload: stringEvent,
      secret: process.env.STRIPE_ENDPOINT_SECRET,
    });
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/subscriptions/subnew')
      .reply(200, {
        id: 'subnew',
        current_period_end: 1289482682000, // in 2010
        items: {
          data: [
            {
              price: {
                product: 'plus-plan-id',
              },
            },
          ],
        },
      });
    nock('https://api.stripe.com:443', { encodedQueryParams: true }).get('/v1/customers/cusnew').reply(200, {
      id: 'cusnew',
      email: 'toto@test.fr',
    });
    const response = await request(TEST_BACKEND_APP)
      .post('/stripe/webhook')
      .set('Accept', 'application/json')
      .set('stripe-signature', signatureHeader)
      .set('Content-type', 'application/json')
      .send(stringEvent)
      .expect(200);

    expect(response.body).to.deep.equal({ success: true });
    const accountUpdated = await TEST_DATABASE_INSTANCE.t_account.findOne({
      stripe_customer_id: 'cusnew',
    });
    expect(accountUpdated).to.have.property('status', 'active');
    expect(accountUpdated).to.have.property('plan', 'plus');
    // no locale on the checkout session: the emails default to English
    expect(accountUpdated).to.have.property('language', 'en');
  });

  it('should store Stripe customer email in lowercase on account and invitation', async () => {
    const event = {
      id: 'evt_test_webhook_mixed_case_email',
      object: 'event',
      type: 'checkout.session.completed',
      data: {
        object: {
          customer: 'cus_mixed_case',
          subscription: 'sub_mixed_case',
        },
      },
    };
    const stringEvent = JSON.stringify(event);
    const signatureHeader = stripe.webhooks.generateTestHeaderString({
      payload: stringEvent,
      secret: process.env.STRIPE_ENDPOINT_SECRET,
    });
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/subscriptions/sub_mixed_case')
      .reply(200, {
        id: 'sub_mixed_case',
        current_period_end: 1289482682000,
        items: {
          data: [
            {
              price: {
                product: 'plus-plan-id',
              },
            },
          ],
        },
      });
    nock('https://api.stripe.com:443', { encodedQueryParams: true }).get('/v1/customers/cus_mixed_case').reply(200, {
      id: 'cus_mixed_case',
      email: 'Mixed.Case.User@Example.com',
    });

    await request(TEST_BACKEND_APP)
      .post('/stripe/webhook')
      .set('Accept', 'application/json')
      .set('stripe-signature', signatureHeader)
      .set('Content-type', 'application/json')
      .send(stringEvent)
      .expect(200);

    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({
      stripe_customer_id: 'cus_mixed_case',
    });
    expect(account).to.have.property('name', 'mixed.case.user@example.com');

    const invitation = await TEST_DATABASE_INSTANCE.t_invitation.findOne({
      account_id: account.id,
      accepted: false,
    });
    expect(invitation).to.have.property('email', 'mixed.case.user@example.com');
  });

  it('should return 422 when checkout.session.completed has no customer or subscription', async () => {
    const event = {
      id: 'evt_test_webhook',
      object: 'event',
      type: 'checkout.session.completed',
      data: {
        object: {
          // no customer, no subscription
        },
      },
    };
    const stringEvent = JSON.stringify(event);
    const signatureHeader = stripe.webhooks.generateTestHeaderString({
      payload: stringEvent,
      secret: process.env.STRIPE_ENDPOINT_SECRET,
    });
    await request(TEST_BACKEND_APP)
      .post('/stripe/webhook')
      .set('Accept', 'application/json')
      .set('stripe-signature', signatureHeader)
      .set('Content-type', 'application/json')
      .send(stringEvent)
      .expect(422);
  });

  it('should NOT touch an existing active account when a duplicate checkout fires (potential abuse)', async () => {
    // Seed: create an active account.
    const event = {
      id: 'evt_test_webhook',
      object: 'event',
      type: 'checkout.session.completed',
      data: {
        object: {
          customer: 'cusnew',
          subscription: 'subnew',
        },
      },
    };
    const stringEvent = JSON.stringify(event);
    const signatureHeader = stripe.webhooks.generateTestHeaderString({
      payload: stringEvent,
      secret: process.env.STRIPE_ENDPOINT_SECRET,
    });
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/subscriptions/subnew')
      .reply(200, {
        id: 'subnew',
        current_period_end: 1289482682000,
        items: { data: [{ price: { product: 'plus-plan-id' } }] },
      });
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/customers/cusnew')
      .reply(200, { id: 'cusnew', email: 'toto@test.fr' });
    await request(TEST_BACKEND_APP)
      .post('/stripe/webhook')
      .set('Accept', 'application/json')
      .set('stripe-signature', signatureHeader)
      .set('Content-type', 'application/json')
      .send(stringEvent)
      .expect(200);

    const firstAccount = await TEST_DATABASE_INSTANCE.t_account.findOne({ stripe_customer_id: 'cusnew' });
    expect(firstAccount).to.have.property('status', 'active');

    // Second checkout for the same email (different Stripe customer & subscription).
    const event2 = {
      id: 'evt_test_webhook_2',
      object: 'event',
      type: 'checkout.session.completed',
      data: {
        object: {
          customer: 'cus_resub',
          subscription: 'sub_resub',
        },
      },
    };
    const stringEvent2 = JSON.stringify(event2);
    const signatureHeader2 = stripe.webhooks.generateTestHeaderString({
      payload: stringEvent2,
      secret: process.env.STRIPE_ENDPOINT_SECRET,
    });
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/subscriptions/sub_resub')
      .reply(200, {
        id: 'sub_resub',
        current_period_end: 1289482682000,
        items: { data: [{ price: { product: 'plus-plan-id' } }] },
      });
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/customers/cus_resub')
      .reply(200, { id: 'cus_resub', email: 'toto@test.fr' });

    await request(TEST_BACKEND_APP)
      .post('/stripe/webhook')
      .set('Accept', 'application/json')
      .set('stripe-signature', signatureHeader2)
      .set('Content-type', 'application/json')
      .send(stringEvent2)
      .expect(200);

    // The existing account row was NOT modified.
    const allAccounts = await TEST_DATABASE_INSTANCE.t_account.find({ name: 'toto@test.fr' });
    expect(allAccounts).to.have.lengthOf(1);
    expect(allAccounts[0]).to.have.property('id', firstAccount.id);
    expect(allAccounts[0]).to.have.property('stripe_customer_id', 'cusnew');
    expect(allAccounts[0]).to.have.property('stripe_subscription_id', 'subnew');
    expect(allAccounts[0]).to.have.property('status', 'active');
  });

  it('should re-link a new Stripe subscription to an existing canceled account and send welcome_back', async () => {
    // Seed: create an account, then mark it canceled.
    const event = {
      id: 'evt_test_webhook',
      object: 'event',
      type: 'checkout.session.completed',
      data: {
        object: {
          customer: 'cusnew',
          subscription: 'subnew',
        },
      },
    };
    const stringEvent = JSON.stringify(event);
    const signatureHeader = stripe.webhooks.generateTestHeaderString({
      payload: stringEvent,
      secret: process.env.STRIPE_ENDPOINT_SECRET,
    });
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/subscriptions/subnew')
      .reply(200, {
        id: 'subnew',
        current_period_end: 1289482682000,
        items: { data: [{ price: { product: 'plus-plan-id' } }] },
      });
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/customers/cusnew')
      .reply(200, { id: 'cusnew', email: 'toto@test.fr' });
    await request(TEST_BACKEND_APP)
      .post('/stripe/webhook')
      .set('Accept', 'application/json')
      .set('stripe-signature', signatureHeader)
      .set('Content-type', 'application/json')
      .send(stringEvent)
      .expect(200);

    const firstAccount = await TEST_DATABASE_INSTANCE.t_account.findOne({ stripe_customer_id: 'cusnew' });
    await TEST_DATABASE_INSTANCE.t_account.update(firstAccount.id, { status: 'canceled' });

    // Same email re-subscribes via Stripe Checkout, with brand new customer/subscription IDs.
    const { mailService } = TEST_SERVICES;
    const originalSend = mailService.send;
    const sentEmails = [];
    mailService.send = async (user, template, scope) => {
      sentEmails.push({ email: user.email, template, scope });
    };
    const event2 = {
      id: 'evt_test_webhook_2',
      object: 'event',
      type: 'checkout.session.completed',
      data: {
        object: {
          customer: 'cus_resub',
          subscription: 'sub_resub',
        },
      },
    };
    const stringEvent2 = JSON.stringify(event2);
    const signatureHeader2 = stripe.webhooks.generateTestHeaderString({
      payload: stringEvent2,
      secret: process.env.STRIPE_ENDPOINT_SECRET,
    });
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/subscriptions/sub_resub')
      .reply(200, {
        id: 'sub_resub',
        current_period_end: 1289482682000,
        items: { data: [{ price: { product: 'plus-plan-id' } }] },
      });
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/customers/cus_resub')
      .reply(200, { id: 'cus_resub', email: 'toto@test.fr' });

    try {
      await request(TEST_BACKEND_APP)
        .post('/stripe/webhook')
        .set('Accept', 'application/json')
        .set('stripe-signature', signatureHeader2)
        .set('Content-type', 'application/json')
        .send(stringEvent2)
        .expect(200);
    } finally {
      mailService.send = originalSend;
    }

    // The returning customer is told how to get a new password: they rarely remember the old one
    const welcomeBack = sentEmails.find((sentEmail) => sentEmail.template === 'welcome_back');
    expect(welcomeBack).to.have.property('email', 'toto@test.fr');
    expect(welcomeBack.scope).to.deep.equal({
      loginUrl: process.env.GLADYS_PLUS_FRONTEND_URL,
      forgotPasswordUrl: `${process.env.GLADYS_PLUS_FRONTEND_URL}/forgot-password`,
    });

    // The existing account row has been re-linked, no new row was created.
    const allAccounts = await TEST_DATABASE_INSTANCE.t_account.find({ name: 'toto@test.fr' });
    expect(allAccounts).to.have.lengthOf(1);
    expect(allAccounts[0]).to.have.property('id', firstAccount.id);
    expect(allAccounts[0]).to.have.property('stripe_customer_id', 'cus_resub');
    expect(allAccounts[0]).to.have.property('stripe_subscription_id', 'sub_resub');
    expect(allAccounts[0]).to.have.property('status', 'active');
  });
  it('should create new account as trialing when the Stripe subscription is in trial', async () => {
    const event = {
      id: 'evt_test_webhook',
      object: 'event',
      type: 'checkout.session.completed',
      data: {
        object: {
          customer: 'cus_trial',
          subscription: 'sub_trial',
        },
      },
    };
    const stringEvent = JSON.stringify(event);
    const signatureHeader = stripe.webhooks.generateTestHeaderString({
      payload: stringEvent,
      secret: process.env.STRIPE_ENDPOINT_SECRET,
    });
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/subscriptions/sub_trial')
      .reply(200, {
        id: 'sub_trial',
        status: 'trialing',
        current_period_end: 1289482682000,
        items: { data: [{ price: { product: 'plus-plan-id' } }] },
      });
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/customers/cus_trial')
      .reply(200, { id: 'cus_trial', email: 'trial@test.fr' });

    await request(TEST_BACKEND_APP)
      .post('/stripe/webhook')
      .set('Accept', 'application/json')
      .set('stripe-signature', signatureHeader)
      .set('Content-type', 'application/json')
      .send(stringEvent)
      .expect(200);

    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ stripe_customer_id: 'cus_trial' });
    expect(account).to.have.property('status', 'trialing');
    expect(account).to.have.property('plan', 'plus');
  });
  it('should re-link an existing canceled account as trialing when the new subscription is in trial', async () => {
    await TEST_DATABASE_INSTANCE.t_account.update('be2b9666-5c72-451e-98f4-efca76ffef54', { status: 'canceled' });

    const event = {
      id: 'evt_test_webhook',
      object: 'event',
      type: 'checkout.session.completed',
      data: {
        object: {
          customer: 'cus_resub_trial',
          subscription: 'sub_resub_trial',
        },
      },
    };
    const stringEvent = JSON.stringify(event);
    const signatureHeader = stripe.webhooks.generateTestHeaderString({
      payload: stringEvent,
      secret: process.env.STRIPE_ENDPOINT_SECRET,
    });
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/subscriptions/sub_resub_trial')
      .reply(200, {
        id: 'sub_resub_trial',
        status: 'trialing',
        current_period_end: 1289482682000,
        items: { data: [{ price: { product: 'plus-plan-id' } }] },
      });
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/customers/cus_resub_trial')
      .reply(200, { id: 'cus_resub_trial', email: 'new-account-lost@gladysassistant.com' });

    await request(TEST_BACKEND_APP)
      .post('/stripe/webhook')
      .set('Accept', 'application/json')
      .set('stripe-signature', signatureHeader)
      .set('Content-type', 'application/json')
      .send(stringEvent)
      .expect(200);

    const allAccounts = await TEST_DATABASE_INSTANCE.t_account.find({ name: 'new-account-lost@gladysassistant.com' });
    expect(allAccounts).to.have.lengthOf(1);
    expect(allAccounts[0]).to.have.property('id', 'be2b9666-5c72-451e-98f4-efca76ffef54');
    expect(allAccounts[0]).to.have.property('stripe_subscription_id', 'sub_resub_trial');
    expect(allAccounts[0]).to.have.property('status', 'trialing');
  });
  it('should create new account with lite plan', async () => {
    const event = {
      id: 'evt_test_webhook',
      object: 'event',
      type: 'checkout.session.completed',
      data: {
        object: {
          customer: 'cusnew',
          subscription: 'subnew',
        },
      },
    };
    const stringEvent = JSON.stringify(event);
    const signatureHeader = stripe.webhooks.generateTestHeaderString({
      payload: stringEvent,
      secret: process.env.STRIPE_ENDPOINT_SECRET,
    });
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/subscriptions/subnew')
      .reply(200, {
        id: 'subnew',
        current_period_end: 1289482682000, // in 2010
        items: {
          data: [
            {
              price: {
                product: process.env.STRIPE_LITE_PLAN_PRODUCT_ID,
              },
            },
          ],
        },
      });
    nock('https://api.stripe.com:443', { encodedQueryParams: true }).get('/v1/customers/cusnew').reply(200, {
      id: 'cusnew',
      email: 'toto@test.fr',
    });
    const response = await request(TEST_BACKEND_APP)
      .post('/stripe/webhook')
      .set('Accept', 'application/json')
      .set('stripe-signature', signatureHeader)
      .set('Content-type', 'application/json')
      .send(stringEvent)
      .expect(200);

    expect(response.body).to.deep.equal({ success: true });
    const accountUpdated = await TEST_DATABASE_INSTANCE.t_account.findOne({
      stripe_customer_id: 'cusnew',
    });
    expect(accountUpdated).to.have.property('status', 'active');
    expect(accountUpdated).to.have.property('plan', 'lite');
  });
  it('should let user switch from one subscription to another', async () => {
    // First, subscribe to "lite"
    const event = {
      id: 'evt_test_webhook',
      object: 'event',
      type: 'checkout.session.completed',
      data: {
        object: {
          customer: 'cusnew',
          subscription: 'subnew',
        },
      },
    };
    const stringEvent = JSON.stringify(event);
    const signatureHeader = stripe.webhooks.generateTestHeaderString({
      payload: stringEvent,
      secret: process.env.STRIPE_ENDPOINT_SECRET,
    });
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/subscriptions/subnew')
      .reply(200, {
        id: 'subnew',
        current_period_end: 1289482682000, // in 2010
        items: {
          data: [
            {
              price: {
                product: process.env.STRIPE_LITE_PLAN_PRODUCT_ID,
              },
            },
          ],
        },
      });
    nock('https://api.stripe.com:443', { encodedQueryParams: true }).get('/v1/customers/cusnew').reply(200, {
      id: 'cusnew',
      email: 'toto@test.fr',
    });
    const response = await request(TEST_BACKEND_APP)
      .post('/stripe/webhook')
      .set('Accept', 'application/json')
      .set('stripe-signature', signatureHeader)
      .set('Content-type', 'application/json')
      .send(stringEvent)
      .expect(200);

    expect(response.body).to.deep.equal({ success: true });
    const accountUpdated = await TEST_DATABASE_INSTANCE.t_account.findOne({
      stripe_customer_id: 'cusnew',
    });
    expect(accountUpdated).to.have.property('status', 'active');
    expect(accountUpdated).to.have.property('plan', 'lite');
    // Then, upgrade to "plus"
    const updateEvent = {
      id: 'evt_test_webhook',
      object: 'event',
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'subnew',
          customer: 'cusnew',
          status: 'active',
          current_period_end: (new Date().getTime() + 10 * 60 * 1000) / 1000,
          items: {
            data: [
              {
                price: {
                  product: 'plus-plan-id',
                },
              },
            ],
          },
        },
      },
    };
    const stringUpdateEvent = JSON.stringify(updateEvent);
    const signatureUpdateHeader = stripe.webhooks.generateTestHeaderString({
      payload: stringUpdateEvent,
      secret: process.env.STRIPE_ENDPOINT_SECRET,
    });
    // the webhook reads the subscription again from Stripe
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/subscriptions/subnew')
      .reply(200, updateEvent.data.object);
    await request(TEST_BACKEND_APP)
      .post('/stripe/webhook')
      .set('Accept', 'application/json')
      .set('stripe-signature', signatureUpdateHeader)
      .set('Content-type', 'application/json')
      .send(stringUpdateEvent)
      .expect(200);
    const accountUpdatedToPlus = await TEST_DATABASE_INSTANCE.t_account.findOne({
      stripe_customer_id: 'cusnew',
    });
    expect(accountUpdatedToPlus).to.have.property('status', 'active');
    expect(accountUpdatedToPlus).to.have.property('plan', 'plus');
  });
  it('should ignore charge.succeeded without customer (one-shot payment, Payment Link, guest charge)', async () => {
    // Stripe sends charge.succeeded for every charge on the Stripe account,
    // including charges that have no customer and are not linked to any Gladys Plus account.
    const event = {
      id: 'evt_test_webhook_charge_without_customer',
      object: 'event',
      type: 'charge.succeeded',
      data: {
        object: {
          id: 'ch_one_shot',
          object: 'charge',
          customer: null,
          amount: 19900,
          currency: 'eur',
          status: 'succeeded',
        },
      },
    };
    const stringEvent = JSON.stringify(event);
    const signatureHeader = stripe.webhooks.generateTestHeaderString({
      payload: stringEvent,
      secret: process.env.STRIPE_ENDPOINT_SECRET,
    });
    const response = await request(TEST_BACKEND_APP)
      .post('/stripe/webhook')
      .set('Accept', 'application/json')
      .set('stripe-signature', signatureHeader)
      .set('Content-type', 'application/json')
      .send(stringEvent)
      .expect(200);

    expect(response.body).to.deep.equal({ success: true });
  });

  it('should delete subscription', async () => {
    // First create subscription
    const event = {
      id: 'evt_test_webhook',
      object: 'event',
      type: 'checkout.session.completed',
      data: {
        object: {
          customer: 'cusnew',
          subscription: 'subnew',
        },
      },
    };
    const stringEvent = JSON.stringify(event);
    const signatureHeader = stripe.webhooks.generateTestHeaderString({
      payload: stringEvent,
      secret: process.env.STRIPE_ENDPOINT_SECRET,
    });
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/subscriptions/subnew')
      .reply(200, {
        id: 'subnew',
        current_period_end: 1289482682000, // in 2010
        items: {
          data: [
            {
              price: {
                product: 'plus-plan-id',
              },
            },
          ],
        },
      });
    nock('https://api.stripe.com:443', { encodedQueryParams: true }).get('/v1/customers/cusnew').reply(200, {
      id: 'cusnew',
      email: 'toto@test.fr',
    });
    await request(TEST_BACKEND_APP)
      .post('/stripe/webhook')
      .set('Accept', 'application/json')
      .set('stripe-signature', signatureHeader)
      .set('Content-type', 'application/json')
      .send(stringEvent)
      .expect(200);

    const accountBeforeDeletion = await TEST_DATABASE_INSTANCE.t_account.findOne({ stripe_customer_id: 'cusnew' });
    expect(accountBeforeDeletion).to.have.property('status', 'active');
    expect(new Date(accountBeforeDeletion.current_period_end).getTime()).to.be.greaterThan(Date.now());
    const deleteEVent = {
      id: 'evt_test_webhook',
      object: 'event',
      type: 'customer.subscription.deleted',
      data: {
        object: {
          id: 'subnew',
          customer: 'cusnew',
          status: 'canceled',
          // Stripe canceled the subscription at the end of the dunning: the period the customer
          // never paid for is still in the future on Stripe side
          current_period_end: Math.floor(Date.now() / 1000) + 20 * 24 * 3600,
        },
      },
    };
    const stringDeleteEvent = JSON.stringify(deleteEVent);
    const signatureDeleteHeader = stripe.webhooks.generateTestHeaderString({
      payload: stringDeleteEvent,
      secret: process.env.STRIPE_ENDPOINT_SECRET,
    });
    await request(TEST_BACKEND_APP)
      .post('/stripe/webhook')
      .set('Accept', 'application/json')
      .set('stripe-signature', signatureDeleteHeader)
      .set('Content-type', 'application/json')
      .send(stringDeleteEvent)
      .expect(200);
    // the account is canceled and its access stops now, not at the end of the unpaid period
    const accountAfterDeletion = await TEST_DATABASE_INSTANCE.t_account.findOne({ stripe_customer_id: 'cusnew' });
    expect(accountAfterDeletion).to.have.property('status', 'canceled');
    expect(new Date(accountAfterDeletion.current_period_end).getTime()).to.be.closeTo(Date.now(), 10000);
  });

  it('should not re-link an account claimed by a deletion, but create a new one', async () => {
    // the account of this email is being deleted (claimed by adminModel.deleteAccount)
    await TEST_DATABASE_INSTANCE.t_account.update(
      { id: 'be2b9666-5c72-451e-98f4-efca76ffef54' },
      { name: 'claimed@test.fr', status: 'canceled', is_deleted: true },
    );
    const event = {
      id: 'evt_test_webhook_claimed',
      object: 'event',
      type: 'checkout.session.completed',
      data: {
        object: {
          customer: 'cusclaimed',
          subscription: 'subclaimed',
        },
      },
    };
    const stringEvent = JSON.stringify(event);
    const signatureHeader = stripe.webhooks.generateTestHeaderString({
      payload: stringEvent,
      secret: process.env.STRIPE_ENDPOINT_SECRET,
    });
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/subscriptions/subclaimed')
      .reply(200, {
        id: 'subclaimed',
        status: 'active',
        current_period_end: Math.floor(Date.now() / 1000) + 30 * 24 * 3600,
        items: { data: [{ price: { product: 'plus-plan-id' } }] },
      });
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/customers/cusclaimed')
      .reply(200, { id: 'cusclaimed', email: 'claimed@test.fr' });
    await request(TEST_BACKEND_APP)
      .post('/stripe/webhook')
      .set('Accept', 'application/json')
      .set('stripe-signature', signatureHeader)
      .set('Content-type', 'application/json')
      .send(stringEvent)
      .expect(200);
    const claimedAccount = await TEST_DATABASE_INSTANCE.t_account.findOne({
      id: 'be2b9666-5c72-451e-98f4-efca76ffef54',
    });
    expect(claimedAccount).to.include({ status: 'canceled', is_deleted: true, stripe_customer_id: 'cus' });
    const newAccount = await TEST_DATABASE_INSTANCE.t_account.findOne({ stripe_customer_id: 'cusclaimed' });
    expect(newAccount).to.include({ name: 'claimed@test.fr', status: 'active', is_deleted: false });
  });

  it('should ignore the deletion of a subscription the account is no longer linked to', async () => {
    const deleteEvent = {
      id: 'evt_test_webhook_deleted_old_subscription',
      object: 'event',
      type: 'customer.subscription.deleted',
      data: {
        object: {
          id: 'sub_old',
          customer: 'cus',
          status: 'canceled',
        },
      },
    };
    const stringDeleteEvent = JSON.stringify(deleteEvent);
    const signatureDeleteHeader = stripe.webhooks.generateTestHeaderString({
      payload: stringDeleteEvent,
      secret: process.env.STRIPE_ENDPOINT_SECRET,
    });
    await request(TEST_BACKEND_APP)
      .post('/stripe/webhook')
      .set('Accept', 'application/json')
      .set('stripe-signature', signatureDeleteHeader)
      .set('Content-type', 'application/json')
      .send(stringDeleteEvent)
      .expect(200);
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ id: 'be2b9666-5c72-451e-98f4-efca76ffef54' });
    expect(account).to.have.property('status', 'active');
  });

  it('should keep the end of access of a past_due account when the subscription is deleted', async () => {
    const accessEndedAt = new Date('2025-06-02T08:10:00.000Z');
    await TEST_DATABASE_INSTANCE.t_account.update(
      { id: 'be2b9666-5c72-451e-98f4-efca76ffef54' },
      { status: 'past_due', current_period_end: accessEndedAt },
    );
    const deleteEvent = {
      id: 'evt_test_webhook_deleted_past_due',
      object: 'event',
      type: 'customer.subscription.deleted',
      data: {
        object: {
          id: 'sub',
          customer: 'cus',
          status: 'canceled',
        },
      },
    };
    const stringDeleteEvent = JSON.stringify(deleteEvent);
    const signatureDeleteHeader = stripe.webhooks.generateTestHeaderString({
      payload: stringDeleteEvent,
      secret: process.env.STRIPE_ENDPOINT_SECRET,
    });
    await request(TEST_BACKEND_APP)
      .post('/stripe/webhook')
      .set('Accept', 'application/json')
      .set('stripe-signature', signatureDeleteHeader)
      .set('Content-type', 'application/json')
      .send(stringDeleteEvent)
      .expect(200);
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ id: 'be2b9666-5c72-451e-98f4-efca76ffef54' });
    expect(account).to.have.property('status', 'canceled');
    expect(new Date(account.current_period_end).getTime()).to.equal(accessEndedAt.getTime());
  });

  describe('email list trial subscription', () => {
    const EMAIL_LIST_HOST = 'https://email-list.test.example.com';
    const EMAIL_LIST_SUBSCRIBE_PATH = '/api/v1/lists/gladys-plus-trial/subscribe';
    const EMAIL_LIST_UNSUBSCRIBE_PATH = '/api/v1/lists/gladys-plus-trial/unsubscribe';
    let originalEmailListUrl;
    let originalEmailListToken;

    beforeEach(() => {
      originalEmailListUrl = process.env.EMAIL_LIST_API_URL;
      originalEmailListToken = process.env.EMAIL_LIST_API_TOKEN;
      process.env.EMAIL_LIST_API_URL = EMAIL_LIST_HOST;
      process.env.EMAIL_LIST_API_TOKEN = 'test-email-list-token';
    });

    afterEach(() => {
      if (originalEmailListUrl === undefined) {
        delete process.env.EMAIL_LIST_API_URL;
      } else {
        process.env.EMAIL_LIST_API_URL = originalEmailListUrl;
      }
      if (originalEmailListToken === undefined) {
        delete process.env.EMAIL_LIST_API_TOKEN;
      } else {
        process.env.EMAIL_LIST_API_TOKEN = originalEmailListToken;
      }
      // cleanAll() also wipes the persistent global nocks (e.g. backup DELETE) defined in
      // test/tasks/nock.js, so we restore them right after.
      nock.cleanAll();
      setupPersistentNocks();
    });

    function buildCheckoutSessionEvent({ trialStart, trialEnd, customerName, locale }) {
      const event = {
        id: 'evt_test_webhook',
        object: 'event',
        type: 'checkout.session.completed',
        data: {
          object: {
            customer: 'cusnew',
            subscription: 'subnew',
            locale,
          },
        },
      };
      const stringEvent = JSON.stringify(event);
      const signatureHeader = stripe.webhooks.generateTestHeaderString({
        payload: stringEvent,
        secret: process.env.STRIPE_ENDPOINT_SECRET,
      });
      nock('https://api.stripe.com:443', { encodedQueryParams: true })
        .get('/v1/subscriptions/subnew')
        .reply(200, {
          id: 'subnew',
          current_period_end: 1289482682000,
          trial_start: trialStart,
          trial_end: trialEnd,
          items: {
            data: [
              {
                price: {
                  product: 'plus-plan-id',
                },
              },
            ],
          },
        });
      nock('https://api.stripe.com:443', { encodedQueryParams: true }).get('/v1/customers/cusnew').reply(200, {
        id: 'cusnew',
        email: 'newtrial@test.fr',
        name: customerName,
      });
      return { stringEvent, signatureHeader };
    }

    it('should subscribe a new 30-day trial customer to the gladysPlusTrial email list', async () => {
      const trialStart = Math.floor(Date.now() / 1000);
      const trialEnd = trialStart + 30 * 24 * 60 * 60;
      const { stringEvent, signatureHeader } = buildCheckoutSessionEvent({
        trialStart,
        trialEnd,
        customerName: 'Jane Doe',
        locale: 'fr-FR',
      });

      let receivedBody = null;
      const emailListScope = nock(EMAIL_LIST_HOST)
        .post(EMAIL_LIST_SUBSCRIBE_PATH, (body) => {
          receivedBody = body;
          return true;
        })
        .reply(200, { ok: true });

      await request(TEST_BACKEND_APP)
        .post('/stripe/webhook')
        .set('Accept', 'application/json')
        .set('stripe-signature', signatureHeader)
        .set('Content-type', 'application/json')
        .send(stringEvent)
        .expect(200);

      expect(emailListScope.isDone()).to.equal(true);
      expect(receivedBody).to.deep.equal({
        email: 'newtrial@test.fr',
        firstname: 'Jane',
        language: 'fr',
      });
      // the language of the checkout is kept for the emails sent before the account is activated
      const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ stripe_customer_id: 'cusnew' });
      expect(account).to.have.property('language', 'fr');
    });

    it('should NOT subscribe a 6-month trial customer (starter kit) to the email list', async () => {
      const trialStart = Math.floor(Date.now() / 1000);
      const trialEnd = trialStart + 180 * 24 * 60 * 60;
      const { stringEvent, signatureHeader } = buildCheckoutSessionEvent({
        trialStart,
        trialEnd,
        customerName: 'Jane Doe',
        locale: 'fr-FR',
      });

      const emailListScope = nock(EMAIL_LIST_HOST).post(EMAIL_LIST_SUBSCRIBE_PATH).reply(200, { ok: true });

      await request(TEST_BACKEND_APP)
        .post('/stripe/webhook')
        .set('Accept', 'application/json')
        .set('stripe-signature', signatureHeader)
        .set('Content-type', 'application/json')
        .send(stringEvent)
        .expect(200);

      // The interceptor should NOT have been consumed.
      expect(emailListScope.isDone()).to.equal(false);
    });

    it('should NOT subscribe to the email list when there is no trial at all', async () => {
      const { stringEvent, signatureHeader } = buildCheckoutSessionEvent({
        trialStart: null,
        trialEnd: null,
        customerName: 'Jane Doe',
        locale: 'fr-FR',
      });

      const emailListScope = nock(EMAIL_LIST_HOST).post(EMAIL_LIST_SUBSCRIBE_PATH).reply(200, { ok: true });

      await request(TEST_BACKEND_APP)
        .post('/stripe/webhook')
        .set('Accept', 'application/json')
        .set('stripe-signature', signatureHeader)
        .set('Content-type', 'application/json')
        .send(stringEvent)
        .expect(200);

      expect(emailListScope.isDone()).to.equal(false);
    });

    it('should subscribe a re-subscribing customer (existing canceled account) to the trial email list', async () => {
      // Seed: create the account first via a normal checkout, then mark it canceled.
      const trialStart = Math.floor(Date.now() / 1000);
      const trialEnd = trialStart + 30 * 24 * 60 * 60;
      const seed = buildCheckoutSessionEvent({
        trialStart,
        trialEnd,
        customerName: 'Jane Doe',
        locale: 'fr-FR',
      });

      // First call: ignore the email-list call (consume it with a mock).
      nock(EMAIL_LIST_HOST).post(EMAIL_LIST_SUBSCRIBE_PATH).reply(200, { ok: true });

      await request(TEST_BACKEND_APP)
        .post('/stripe/webhook')
        .set('Accept', 'application/json')
        .set('stripe-signature', seed.signatureHeader)
        .set('Content-type', 'application/json')
        .send(seed.stringEvent)
        .expect(200);

      const seededAccount = await TEST_DATABASE_INSTANCE.t_account.findOne({ name: 'newtrial@test.fr' });
      await TEST_DATABASE_INSTANCE.t_account.update(seededAccount.id, { status: 'canceled' });

      // Re-subscribe: same email, brand new Stripe customer/subscription with a fresh 30-day trial.
      const trialStart2 = Math.floor(Date.now() / 1000);
      const trialEnd2 = trialStart2 + 30 * 24 * 60 * 60;
      const event = {
        id: 'evt_test_webhook_resub',
        object: 'event',
        type: 'checkout.session.completed',
        data: {
          object: {
            customer: 'cus_resub',
            subscription: 'sub_resub',
            locale: 'fr-FR',
          },
        },
      };
      const stringEvent = JSON.stringify(event);
      const signatureHeader = stripe.webhooks.generateTestHeaderString({
        payload: stringEvent,
        secret: process.env.STRIPE_ENDPOINT_SECRET,
      });
      nock('https://api.stripe.com:443', { encodedQueryParams: true })
        .get('/v1/subscriptions/sub_resub')
        .reply(200, {
          id: 'sub_resub',
          current_period_end: 1289482682000,
          trial_start: trialStart2,
          trial_end: trialEnd2,
          items: { data: [{ price: { product: 'plus-plan-id' } }] },
        });
      nock('https://api.stripe.com:443', { encodedQueryParams: true })
        .get('/v1/customers/cus_resub')
        .reply(200, { id: 'cus_resub', email: 'newtrial@test.fr', name: 'Jane Doe' });

      let receivedBody = null;
      const emailListScope = nock(EMAIL_LIST_HOST)
        .post(EMAIL_LIST_SUBSCRIBE_PATH, (body) => {
          receivedBody = body;
          return true;
        })
        .reply(200, { ok: true });

      await request(TEST_BACKEND_APP)
        .post('/stripe/webhook')
        .set('Accept', 'application/json')
        .set('stripe-signature', signatureHeader)
        .set('Content-type', 'application/json')
        .send(stringEvent)
        .expect(200);

      expect(emailListScope.isDone()).to.equal(true);
      expect(receivedBody).to.deep.equal({
        email: 'newtrial@test.fr',
        firstname: 'Jane',
        language: 'fr',
      });
    });

    it('should NOT unsubscribe from the trial list on subscription transition trialing -> active alone', async () => {
      // Use the existing fixture account whose stripe_customer_id is 'cus'.
      const updateEvent = {
        id: 'evt_test_webhook',
        object: 'event',
        type: 'customer.subscription.updated',
        data: {
          object: {
            id: 'sub',
            customer: 'cus',
            status: 'active',
            current_period_end: (new Date().getTime() + 10 * 60 * 1000) / 1000,
            items: {
              data: [
                {
                  price: {
                    product: 'plus-plan-id',
                  },
                },
              ],
            },
          },
          previous_attributes: {
            status: 'trialing',
          },
        },
      };
      const stringUpdateEvent = JSON.stringify(updateEvent);
      const signatureUpdateHeader = stripe.webhooks.generateTestHeaderString({
        payload: stringUpdateEvent,
        secret: process.env.STRIPE_ENDPOINT_SECRET,
      });

      const emailListScope = nock(EMAIL_LIST_HOST).post(EMAIL_LIST_UNSUBSCRIBE_PATH).reply(200, { ok: true });

      await request(TEST_BACKEND_APP)
        .post('/stripe/webhook')
        .set('Accept', 'application/json')
        .set('stripe-signature', signatureUpdateHeader)
        .set('Content-type', 'application/json')
        .send(stringUpdateEvent)
        .expect(200);

      expect(emailListScope.isDone()).to.equal(false);
    });

    it('should unsubscribe from the trial list on first paid invoice after trial end', async () => {
      const trialEnd = Math.floor(Date.now() / 1000) - 60;
      const subscriptionId = 'sub_trial_paid';

      // Avoid the persistent /v1/subscriptions/sub mock (no trial_end) from test/tasks/nock.js.
      await TEST_DATABASE_INSTANCE.t_account.update(
        { stripe_customer_id: 'cus' },
        { stripe_subscription_id: subscriptionId },
      );

      const stripeSubscriptionScope = nock('https://api.stripe.com:443', { encodedQueryParams: true })
        .get(`/v1/subscriptions/${subscriptionId}`)
        .reply(200, {
          id: subscriptionId,
          trial_end: trialEnd,
        });

      const paymentEvent = {
        id: 'evt_test_webhook',
        object: 'event',
        type: 'invoice.payment_succeeded',
        data: {
          object: {
            customer: 'cus',
            subscription: subscriptionId,
            amount_paid: 999,
            hosted_invoice_url: 'https://invoice.test',
            invoice_pdf: 'https://invoice.test/pdf',
            closed: true,
            currency: 'eur',
            lines: {
              data: [
                {
                  period: {
                    start: trialEnd,
                    end: trialEnd + 30 * 24 * 60 * 60,
                  },
                },
              ],
            },
          },
        },
      };
      const stringPaymentEvent = JSON.stringify(paymentEvent);
      const signaturePaymentHeader = stripe.webhooks.generateTestHeaderString({
        payload: stringPaymentEvent,
        secret: process.env.STRIPE_ENDPOINT_SECRET,
      });

      let receivedBody = null;
      const emailListScope = nock(EMAIL_LIST_HOST)
        .post(EMAIL_LIST_UNSUBSCRIBE_PATH, (body) => {
          receivedBody = body;
          return true;
        })
        .reply(200, { ok: true });

      await request(TEST_BACKEND_APP)
        .post('/stripe/webhook')
        .set('Accept', 'application/json')
        .set('stripe-signature', signaturePaymentHeader)
        .set('Content-type', 'application/json')
        .send(stringPaymentEvent)
        .expect(200);

      expect(stripeSubscriptionScope.isDone()).to.equal(true);
      expect(emailListScope.isDone()).to.equal(true);
      expect(receivedBody).to.deep.equal({
        email: 'new-account-lost@gladysassistant.com',
      });
    });

    it('should NOT unsubscribe from the trial list when the post-trial invoice was not paid', async () => {
      const paymentEvent = {
        id: 'evt_test_webhook',
        object: 'event',
        type: 'invoice.payment_succeeded',
        data: {
          object: {
            customer: 'cus',
            subscription: 'sub',
            amount_paid: 0,
            hosted_invoice_url: 'https://invoice.test',
            invoice_pdf: 'https://invoice.test/pdf',
            closed: true,
            currency: 'eur',
            lines: {
              data: [
                {
                  period: {
                    start: Math.floor(Date.now() / 1000),
                    end: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
                  },
                },
              ],
            },
          },
        },
      };
      const stringPaymentEvent = JSON.stringify(paymentEvent);
      const signaturePaymentHeader = stripe.webhooks.generateTestHeaderString({
        payload: stringPaymentEvent,
        secret: process.env.STRIPE_ENDPOINT_SECRET,
      });

      const emailListScope = nock(EMAIL_LIST_HOST).post(EMAIL_LIST_UNSUBSCRIBE_PATH).reply(200, { ok: true });

      await request(TEST_BACKEND_APP)
        .post('/stripe/webhook')
        .set('Accept', 'application/json')
        .set('stripe-signature', signaturePaymentHeader)
        .set('Content-type', 'application/json')
        .send(stringPaymentEvent)
        .expect(200);

      expect(emailListScope.isDone()).to.equal(false);
    });

    it('should NOT unsubscribe on subscription update that is not a trialing -> active transition', async () => {
      const updateEvent = {
        id: 'evt_test_webhook',
        object: 'event',
        type: 'customer.subscription.updated',
        data: {
          object: {
            id: 'sub',
            customer: 'cus',
            status: 'active',
            current_period_end: (new Date().getTime() + 10 * 60 * 1000) / 1000,
            items: {
              data: [
                {
                  price: {
                    product: 'plus-plan-id',
                  },
                },
              ],
            },
          },
          previous_attributes: {
            // already active, just a normal renewal-type update
            current_period_end: 12345,
          },
        },
      };
      const stringUpdateEvent = JSON.stringify(updateEvent);
      const signatureUpdateHeader = stripe.webhooks.generateTestHeaderString({
        payload: stringUpdateEvent,
        secret: process.env.STRIPE_ENDPOINT_SECRET,
      });

      const emailListScope = nock(EMAIL_LIST_HOST).post(EMAIL_LIST_UNSUBSCRIBE_PATH).reply(200, { ok: true });

      await request(TEST_BACKEND_APP)
        .post('/stripe/webhook')
        .set('Accept', 'application/json')
        .set('stripe-signature', signatureUpdateHeader)
        .set('Content-type', 'application/json')
        .send(stringUpdateEvent)
        .expect(200);

      expect(emailListScope.isDone()).to.equal(false);
    });
  });

  describe('billing emails', () => {
    const accountId = 'be2b9666-5c72-451e-98f4-efca76ffef54';

    function sendStripeWebhook(event) {
      const stringEvent = JSON.stringify(event);
      const signatureHeader = stripe.webhooks.generateTestHeaderString({
        payload: stringEvent,
        secret: process.env.STRIPE_ENDPOINT_SECRET,
      });

      return request(TEST_BACKEND_APP)
        .post('/stripe/webhook')
        .set('Accept', 'application/json')
        .set('stripe-signature', signatureHeader)
        .set('Content-type', 'application/json')
        .send(stringEvent)
        .expect(200);
    }

    it('should send trial_will_end email scope on customer.subscription.trial_will_end', async () => {
      const trialEnd = Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60;
      await sendStripeWebhook({
        id: 'evt_trial_will_end',
        object: 'event',
        type: 'customer.subscription.trial_will_end',
        data: {
          object: {
            customer: 'cus',
            trial_end: trialEnd,
            items: {
              data: [
                {
                  price: {
                    unit_amount: 999,
                    currency: 'eur',
                    recurring: { interval: 'month' },
                    product: 'plus-plan-id',
                  },
                },
              ],
            },
          },
        },
      });
    });

    function buildUpcomingInvoiceEvent({ id, interval, daysUntilRenewal = 45, subscription = 'sub' }) {
      const lines = interval
        ? {
            data: [
              {
                price: {
                  unit_amount: 9999,
                  currency: 'eur',
                  recurring: { interval },
                  product: 'plus-plan-id',
                },
              },
            ],
          }
        : { data: [{}] };

      return {
        id,
        object: 'event',
        type: 'invoice.upcoming',
        data: {
          object: {
            customer: 'cus',
            subscription,
            amount_due: 9999,
            amount_paid: 0,
            currency: 'eur',
            closed: false,
            next_payment_attempt: Math.floor(Date.now() / 1000) + daysUntilRenewal * 24 * 60 * 60,
            lines,
          },
        },
      };
    }

    function findRenewalReminders() {
      return TEST_DATABASE_INSTANCE.t_account_payment_activity.find({
        account_id: accountId,
        stripe_event: 'invoice.upcoming',
      });
    }

    describe('renewal reminder', () => {
      // Other cases in this file also write renewal reminders, and the handler
      // deduplicates on the last 90 days: each case starts from a clean slate.
      beforeEach(async () => {
        await TEST_DATABASE_INSTANCE.t_account_payment_activity.destroy({
          account_id: accountId,
          stripe_event: 'invoice.upcoming',
        });
      });

      it('should ignore invoice.upcoming for a monthly subscription', async () => {
        await sendStripeWebhook(buildUpcomingInvoiceEvent({ id: 'evt_upcoming_monthly', interval: 'month' }));

        expect(await findRenewalReminders()).to.have.lengthOf(0);
      });

      it('should send a renewal reminder for a yearly subscription', async () => {
        await sendStripeWebhook(buildUpcomingInvoiceEvent({ id: 'evt_upcoming_yearly', interval: 'year' }));

        // The row is written only after mailService.send resolved, so its
        // presence is what proves the reminder actually went out.
        const reminders = await findRenewalReminders();
        expect(reminders).to.have.lengthOf(1);
        expect(reminders[0]).to.have.property('currency', 'eur');
      });

      it('should not send a second reminder when Stripe retries the webhook', async () => {
        const event = buildUpcomingInvoiceEvent({ id: 'evt_upcoming_retry', interval: 'year' });

        await sendStripeWebhook(event);
        await sendStripeWebhook(event);

        expect(await findRenewalReminders()).to.have.lengthOf(1);
      });

      it('should not send a reminder when the renewal is too close to be the legal notice', async () => {
        await sendStripeWebhook(
          buildUpcomingInvoiceEvent({ id: 'evt_upcoming_too_close', interval: 'year', daysUntilRenewal: 5 }),
        );

        expect(await findRenewalReminders()).to.have.lengthOf(0);
      });

      it('should not send a renewal reminder while the subscription is still in trial', async () => {
        nock('https://api.stripe.com:443', { encodedQueryParams: true })
          .get('/v1/subscriptions/sub_trialing')
          .reply(200, {
            id: 'sub_trialing',
            status: 'trialing',
            trial_end: Math.floor(Date.now() / 1000) + 20 * 24 * 60 * 60,
            items: {
              data: [{ price: { recurring: { interval: 'year' }, product: 'plus-plan-id' } }],
            },
          });

        await sendStripeWebhook(
          buildUpcomingInvoiceEvent({ id: 'evt_upcoming_trialing', interval: 'year', subscription: 'sub_trialing' }),
        );

        expect(await findRenewalReminders()).to.have.lengthOf(0);
      });

      it('should read the interval from the subscription when the invoice does not carry it', async () => {
        nock('https://api.stripe.com:443', { encodedQueryParams: true })
          .get('/v1/subscriptions/sub_yearly')
          .reply(200, {
            id: 'sub_yearly',
            items: {
              data: [{ price: { recurring: { interval: 'year' }, product: 'plus-plan-id' } }],
            },
          });

        await sendStripeWebhook(
          buildUpcomingInvoiceEvent({ id: 'evt_upcoming_no_interval', interval: null, subscription: 'sub_yearly' }),
        );

        expect(await findRenewalReminders()).to.have.lengthOf(1);
      });
    });

    it('should record payment_failed activity and deduplicate emails within 24 hours', async () => {
      const paymentFailedEvent = {
        id: 'evt_payment_failed',
        object: 'event',
        type: 'invoice.payment_failed',
        data: {
          object: {
            customer: 'cus',
            amount_due: 999,
            currency: 'eur',
            created: Math.floor(Date.now() / 1000),
            next_payment_attempt: Math.floor(Date.now() / 1000) + 3 * 24 * 60 * 60,
            hosted_invoice_url: 'https://invoice.stripe.com/example',
            invoice_pdf: 'https://invoice.stripe.com/example/pdf',
            amount_paid: 0,
            closed: false,
          },
        },
      };

      await sendStripeWebhook(paymentFailedEvent);
      await sendStripeWebhook({
        ...paymentFailedEvent,
        id: 'evt_payment_failed_2',
      });

      const activities = await TEST_DATABASE_INSTANCE.t_account_payment_activity.find({
        account_id: accountId,
        stripe_event: 'invoice.payment_failed',
      });

      expect(activities).to.have.lengthOf(2);
    });
  });

  describe('openpanel revenue tracking', () => {
    const TEST_OPENPANEL_API_URL = 'https://openpanel.test.example.com';
    let originalClientId;
    let originalClientSecret;
    let originalApiUrl;
    let restoreFetch;

    function installOpenPanelFetchMock(handler) {
      const originalFetch = global.fetch;
      global.fetch = async (url, options) => {
        if (String(url).startsWith(`${TEST_OPENPANEL_API_URL}/track`)) {
          return handler(url, options);
        }
        return originalFetch(url, options);
      };

      return () => {
        global.fetch = originalFetch;
      };
    }

    beforeEach(() => {
      originalClientId = process.env.OPENPANEL_CLIENT_ID;
      originalClientSecret = process.env.OPENPANEL_CLIENT_SECRET;
      originalApiUrl = process.env.OPENPANEL_API_URL;
      process.env.OPENPANEL_CLIENT_ID = 'test-client-id';
      process.env.OPENPANEL_CLIENT_SECRET = 'test-client-secret';
      process.env.OPENPANEL_API_URL = TEST_OPENPANEL_API_URL;
    });

    afterEach(() => {
      if (restoreFetch) {
        restoreFetch();
        restoreFetch = null;
      }
      if (originalClientId === undefined) {
        delete process.env.OPENPANEL_CLIENT_ID;
      } else {
        process.env.OPENPANEL_CLIENT_ID = originalClientId;
      }
      if (originalClientSecret === undefined) {
        delete process.env.OPENPANEL_CLIENT_SECRET;
      } else {
        process.env.OPENPANEL_CLIENT_SECRET = originalClientSecret;
      }
      if (originalApiUrl === undefined) {
        delete process.env.OPENPANEL_API_URL;
      } else {
        process.env.OPENPANEL_API_URL = originalApiUrl;
      }
      nock.cleanAll();
      setupPersistentNocks();
    });

    it('should send revenue to OpenPanel on checkout.session.completed when device_id is present', async () => {
      const event = {
        id: 'evt_test_webhook',
        object: 'event',
        type: 'checkout.session.completed',
        data: {
          object: {
            customer: 'cus_openpanel',
            subscription: 'sub_openpanel',
            amount_total: 1999,
            currency: 'eur',
            metadata: {
              device_id: 'openpanel-device-123',
              plan: 'plus',
            },
          },
        },
      };
      const stringEvent = JSON.stringify(event);
      const signatureHeader = stripe.webhooks.generateTestHeaderString({
        payload: stringEvent,
        secret: process.env.STRIPE_ENDPOINT_SECRET,
      });
      nock('https://api.stripe.com:443', { encodedQueryParams: true })
        .get('/v1/subscriptions/sub_openpanel')
        .reply(200, {
          id: 'sub_openpanel',
          current_period_end: 1289482682000,
          items: {
            data: [
              {
                price: {
                  product: 'plus-plan-id',
                },
              },
            ],
          },
        });
      nock('https://api.stripe.com:443', { encodedQueryParams: true })
        .get('/v1/customers/cus_openpanel')
        .reply(200, { id: 'cus_openpanel', email: 'openpanel@test.fr' });

      let receivedBody = null;
      restoreFetch = installOpenPanelFetchMock(async (url, options) => {
        receivedBody = JSON.parse(options.body);
        return {
          status: 200,
          text: async () => JSON.stringify({ deviceId: 'openpanel-device-123', sessionId: 'session-abc' }),
        };
      });

      await request(TEST_BACKEND_APP)
        .post('/stripe/webhook')
        .set('Accept', 'application/json')
        .set('stripe-signature', signatureHeader)
        .set('Content-type', 'application/json')
        .send(stringEvent)
        .expect(200);

      expect(receivedBody).to.deep.equal({
        type: 'track',
        payload: {
          name: 'revenue',
          properties: {
            currency: 'eur',
            plan: 'plus',
            __deviceId: 'openpanel-device-123',
            __revenue: 19.99,
          },
        },
      });
    });

    it('should NOT send revenue to OpenPanel when device_id is missing', async () => {
      const event = {
        id: 'evt_test_webhook',
        object: 'event',
        type: 'checkout.session.completed',
        data: {
          object: {
            customer: 'cus_no_device',
            subscription: 'sub_no_device',
            amount_total: 1999,
            currency: 'eur',
            metadata: {},
          },
        },
      };
      const stringEvent = JSON.stringify(event);
      const signatureHeader = stripe.webhooks.generateTestHeaderString({
        payload: stringEvent,
        secret: process.env.STRIPE_ENDPOINT_SECRET,
      });
      nock('https://api.stripe.com:443', { encodedQueryParams: true })
        .get('/v1/subscriptions/sub_no_device')
        .reply(200, {
          id: 'sub_no_device',
          current_period_end: 1289482682000,
          items: {
            data: [
              {
                price: {
                  product: 'plus-plan-id',
                },
              },
            ],
          },
        });
      nock('https://api.stripe.com:443', { encodedQueryParams: true })
        .get('/v1/customers/cus_no_device')
        .reply(200, { id: 'cus_no_device', email: 'nodevice@test.fr' });

      let fetchCalled = false;
      restoreFetch = installOpenPanelFetchMock(async () => {
        fetchCalled = true;
        return {
          status: 200,
          text: async () => '{}',
        };
      });

      await request(TEST_BACKEND_APP)
        .post('/stripe/webhook')
        .set('Accept', 'application/json')
        .set('stripe-signature', signatureHeader)
        .set('Content-type', 'application/json')
        .send(stringEvent)
        .expect(200);

      expect(fetchCalled).to.equal(false);
    });
  });
});

describe('stripeWebhook customer.subscription.updated', () => {
  const stripe = Stripe(process.env.STRIPE_SECRET_KEY);
  const SUBSCRIPTION_ID = 'sub_updated';
  const inTenMinutes = () => (new Date().getTime() + 10 * 60 * 1000) / 1000;

  // The event carries `status`; the webhook reads the subscription again from Stripe, which
  // holds `stripeStatus` (the same status unless the event is stale)
  const sendSubscriptionUpdatedEvent = (subscriptionId, status, stripeStatus = status) => {
    const subscription = {
      id: subscriptionId,
      customer: 'cus',
      status,
      current_period_end: inTenMinutes(),
      items: { data: [{ price: { product: 'plus-plan-id' } }] },
    };
    const stripeCall = nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get(`/v1/subscriptions/${subscriptionId}`)
      .reply(200, { ...subscription, status: stripeStatus });
    const stringEvent = JSON.stringify({
      id: 'evt_test_webhook',
      object: 'event',
      type: 'customer.subscription.updated',
      data: { object: subscription },
    });
    return request(TEST_BACKEND_APP)
      .post('/stripe/webhook')
      .set('Accept', 'application/json')
      .set(
        'stripe-signature',
        stripe.webhooks.generateTestHeaderString({ payload: stringEvent, secret: process.env.STRIPE_ENDPOINT_SECRET }),
      )
      .set('Content-type', 'application/json')
      .send(stringEvent)
      .expect(200)
      .then(() => stripeCall);
  };

  beforeEach(async () => {
    await TEST_DATABASE_INSTANCE.t_account.update(
      { stripe_customer_id: 'cus' },
      { stripe_subscription_id: SUBSCRIPTION_ID },
    );
  });

  // an interceptor left unused (the subscription of another account is not read) must not
  // leak into the next tests; cleanAll() also wipes the persistent nocks, so they are restored
  afterEach(() => {
    nock.cleanAll();
    setupPersistentNocks();
  });

  it('should update the status of the account from its subscription', async () => {
    await TEST_DATABASE_INSTANCE.t_account.update({ stripe_customer_id: 'cus' }, { status: 'past_due' });
    await sendSubscriptionUpdatedEvent(SUBSCRIPTION_ID, 'active');
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ stripe_customer_id: 'cus' });
    expect(account).to.have.property('status', 'active');
  });

  it('should not apply the update of a subscription unlinked while the event is handled', async () => {
    // a re-subscription links the account to a new subscription between the lookup of the
    // account by the webhook and its update: the re-subscription must win
    const { findOne } = TEST_DATABASE_INSTANCE.t_account;
    TEST_DATABASE_INSTANCE.t_account.findOne = async (...args) => {
      const account = await findOne.apply(TEST_DATABASE_INSTANCE.t_account, args);
      await TEST_DATABASE_INSTANCE.t_account.update(
        { stripe_customer_id: 'cus' },
        { stripe_subscription_id: 'sub_again', status: 'incomplete' },
      );
      return account;
    };
    try {
      await sendSubscriptionUpdatedEvent(SUBSCRIPTION_ID, 'active');
    } finally {
      TEST_DATABASE_INSTANCE.t_account.findOne = findOne;
    }
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ stripe_customer_id: 'cus' });
    expect(account).to.include({ stripe_subscription_id: 'sub_again', status: 'incomplete' });
  });

  it('should ignore the update of another subscription of the customer', async () => {
    // the account follows its subscription: the end of another subscription of the customer is
    // ignored (customer.subscription.deleted), so its updates must be ignored too
    await TEST_DATABASE_INSTANCE.t_account.update({ stripe_customer_id: 'cus' }, { status: 'canceled' });
    const stripeCall = await sendSubscriptionUpdatedEvent('sub_older', 'active');
    // the other subscription is not even read
    expect(stripeCall.isDone()).to.equal(false);
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ stripe_customer_id: 'cus' });
    expect(account).to.have.property('status', 'canceled');
    expect(account).to.have.property('stripe_subscription_id', SUBSCRIPTION_ID);
  });

  it('should not give the access back to a paused account on a late update of the trial', async () => {
    // an update sent during the trial, replayed by Stripe after the trial ended without a card
    await TEST_DATABASE_INSTANCE.t_account.update(
      { stripe_customer_id: 'cus' },
      { status: 'paused', current_period_end: new Date(Date.now() - 60 * 60 * 1000) },
    );
    const stripeCall = await sendSubscriptionUpdatedEvent(SUBSCRIPTION_ID, 'trialing', 'paused');
    expect(stripeCall.isDone()).to.equal(true);
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ stripe_customer_id: 'cus' });
    expect(account).to.have.property('status', 'paused');
    expect(new Date(account.current_period_end).getTime()).to.be.below(Date.now());
  });

  it('should keep the end of access of an account that has no access any more', async () => {
    // paused for 190 days, its deletion warning is sent: an edit of the subscription in the
    // dashboard must not push the deletion back
    const accessEndedAt = new Date(Date.now() - 190 * 24 * 60 * 60 * 1000);
    await TEST_DATABASE_INSTANCE.t_account.update(
      { stripe_customer_id: 'cus' },
      { status: 'paused', current_period_end: accessEndedAt },
    );
    await sendSubscriptionUpdatedEvent(SUBSCRIPTION_ID, 'paused');
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ stripe_customer_id: 'cus' });
    expect(account).to.have.property('status', 'paused');
    expect(new Date(account.current_period_end).getTime()).to.equal(accessEndedAt.getTime());
  });
});

describe('stripeWebhook customer.subscription.paused and customer.subscription.resumed', () => {
  const stripe = Stripe(process.env.STRIPE_SECRET_KEY);
  const SUBSCRIPTION_ID = 'sub_trial_without_card';
  const inThirtyDays = () => Math.round(Date.now() / 1000) + 30 * 24 * 60 * 60;

  const sendSubscriptionEvent = (type, subscriptionId, status) => {
    const stringEvent = JSON.stringify({
      id: `evt_test_webhook_${type}`,
      object: 'event',
      type,
      data: {
        object: {
          id: subscriptionId,
          customer: 'cus',
          status,
          items: { data: [{ price: { product: 'plus-plan-id' } }] },
        },
      },
    });
    return request(TEST_BACKEND_APP)
      .post('/stripe/webhook')
      .set('Accept', 'application/json')
      .set(
        'stripe-signature',
        stripe.webhooks.generateTestHeaderString({ payload: stringEvent, secret: process.env.STRIPE_ENDPOINT_SECRET }),
      )
      .set('Content-type', 'application/json')
      .send(stringEvent)
      .expect(200);
  };

  // The subscription as Stripe holds it when the webhook reads it again
  const nockSubscription = (status, currentPeriodEnd) =>
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get(`/v1/subscriptions/${SUBSCRIPTION_ID}`)
      .reply(200, {
        id: SUBSCRIPTION_ID,
        customer: 'cus',
        status,
        current_period_end: currentPeriodEnd,
        items: { data: [{ price: { product: 'plus-plan-id' } }] },
      });

  beforeEach(async () => {
    await TEST_DATABASE_INSTANCE.t_account.update(
      { stripe_customer_id: 'cus' },
      {
        stripe_subscription_id: SUBSCRIPTION_ID,
        status: 'trialing',
        current_period_end: new Date(inThirtyDays() * 1000),
      },
    );
  });

  afterEach(() => {
    nock.cleanAll();
    setupPersistentNocks();
  });

  it('should cut the access when the trial ends without a card', async () => {
    const stripeCall = nockSubscription('paused', inThirtyDays());
    await sendSubscriptionEvent('customer.subscription.paused', SUBSCRIPTION_ID, 'paused');
    expect(stripeCall.isDone()).to.equal(true);
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ stripe_customer_id: 'cus' });
    expect(account).to.have.property('status', 'paused');
    expect(new Date(account.current_period_end).getTime()).to.be.at.most(Date.now());
  });

  it('should give the access back when the customer adds a card and resumes the subscription', async () => {
    await TEST_DATABASE_INSTANCE.t_account.update(
      { stripe_customer_id: 'cus' },
      { status: 'paused', current_period_end: new Date() },
    );
    const periodEnd = inThirtyDays();
    nockSubscription('active', periodEnd);
    await sendSubscriptionEvent('customer.subscription.resumed', SUBSCRIPTION_ID, 'active');
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ stripe_customer_id: 'cus' });
    expect(account).to.have.property('status', 'active');
    expect(new Date(account.current_period_end).getTime()).to.equal(periodEnd * 1000);
  });

  it('should read the end of the period on the subscription item with recent Stripe API versions', async () => {
    await TEST_DATABASE_INSTANCE.t_account.update({ stripe_customer_id: 'cus' }, { status: 'paused' });
    const periodEnd = inThirtyDays();
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get(`/v1/subscriptions/${SUBSCRIPTION_ID}`)
      .reply(200, {
        id: SUBSCRIPTION_ID,
        customer: 'cus',
        status: 'active',
        items: { data: [{ current_period_end: periodEnd, price: { product: 'plus-plan-id' } }] },
      });
    await sendSubscriptionEvent('customer.subscription.resumed', SUBSCRIPTION_ID, 'active');
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ stripe_customer_id: 'cus' });
    expect(account).to.have.property('status', 'active');
    expect(new Date(account.current_period_end).getTime()).to.equal(periodEnd * 1000);
  });

  it('should not lock out a customer who resumed the subscription before a late "paused" event', async () => {
    await TEST_DATABASE_INSTANCE.t_account.update({ stripe_customer_id: 'cus' }, { status: 'active' });
    // the event still carries the paused subscription, Stripe holds it active since
    nockSubscription('active', inThirtyDays());
    await sendSubscriptionEvent('customer.subscription.paused', SUBSCRIPTION_ID, 'paused');
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ stripe_customer_id: 'cus' });
    expect(account).to.have.property('status', 'active');
  });

  it('should not lock out a customer who resumed the subscription before a late update carrying the pause', async () => {
    await TEST_DATABASE_INSTANCE.t_account.update({ stripe_customer_id: 'cus' }, { status: 'active' });
    // customer.subscription.updated is sent with the pause too, and can arrive late as well
    const stripeCall = nockSubscription('active', inThirtyDays());
    await sendSubscriptionEvent('customer.subscription.updated', SUBSCRIPTION_ID, 'paused');
    expect(stripeCall.isDone()).to.equal(true);
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ stripe_customer_id: 'cus' });
    expect(account).to.have.property('status', 'active');
  });

  it('should read the end of the period on the subscription item on the charge that follows a resume', async () => {
    await TEST_DATABASE_INSTANCE.t_account.update({ stripe_customer_id: 'cus' }, { status: 'active' });
    const periodEnd = inThirtyDays();
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get(`/v1/subscriptions/${SUBSCRIPTION_ID}`)
      .reply(200, {
        id: SUBSCRIPTION_ID,
        status: 'active',
        items: { data: [{ current_period_end: periodEnd, price: { product: 'plus-plan-id' } }] },
      });
    await sendSubscriptionEvent('charge.succeeded', 'ch_after_resume');
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ stripe_customer_id: 'cus' });
    expect(new Date(account.current_period_end).getTime()).to.equal(periodEnd * 1000);
  });

  it('should ignore the pause of another subscription of the customer', async () => {
    const stripeCall = nockSubscription('paused', inThirtyDays());
    await sendSubscriptionEvent('customer.subscription.paused', 'sub_older', 'paused');
    // the subscription linked to the account is not even read
    expect(stripeCall.isDone()).to.equal(false);
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ stripe_customer_id: 'cus' });
    expect(account).to.include({ status: 'trialing', stripe_subscription_id: SUBSCRIPTION_ID });
  });

  describe('when the paused account subscribes again through Stripe Checkout', () => {
    // the fixture account linked to the customer "cus"
    const EMAIL = 'new-account-lost@gladysassistant.com';

    beforeEach(async () => {
      await TEST_DATABASE_INSTANCE.t_account.update(
        { stripe_customer_id: 'cus' },
        { stripe_customer_id: 'cus_previous', stripe_subscription_id: 'sub_previous', status: 'paused' },
      );
      nock('https://api.stripe.com:443', { encodedQueryParams: true })
        .get('/v1/subscriptions')
        .query({ customer: 'cus_previous', status: 'all', limit: '100' })
        .reply(200, { object: 'list', data: [{ id: 'sub_previous', status: 'paused' }] });
      nock('https://api.stripe.com:443', { encodedQueryParams: true })
        .get('/v1/subscriptions/sub_previous')
        .reply(200, { id: 'sub_previous', status: 'paused', latest_invoice: 'in_trial' });
    });

    // Checkout comes with a new customer and a new subscription
    const sendCheckoutCompleted = () => {
      nock('https://api.stripe.com:443', { encodedQueryParams: true })
        .get('/v1/subscriptions/sub_resub')
        .reply(200, {
          id: 'sub_resub',
          status: 'active',
          current_period_end: inThirtyDays(),
          items: { data: [{ price: { product: 'plus-plan-id' } }] },
        });
      nock('https://api.stripe.com:443', { encodedQueryParams: true })
        .get('/v1/customers/cus_resub')
        .reply(200, { id: 'cus_resub', email: EMAIL });
      const stringEvent = JSON.stringify({
        id: 'evt_test_webhook_resub',
        object: 'event',
        type: 'checkout.session.completed',
        data: { object: { customer: 'cus_resub', subscription: 'sub_resub' } },
      });
      return request(TEST_BACKEND_APP)
        .post('/stripe/webhook')
        .set('Accept', 'application/json')
        .set(
          'stripe-signature',
          stripe.webhooks.generateTestHeaderString({
            payload: stringEvent,
            secret: process.env.STRIPE_ENDPOINT_SECRET,
          }),
        )
        .set('Content-type', 'application/json')
        .send(stringEvent)
        .expect(200);
    };

    const expectAccountRelinked = async () => {
      const accounts = await TEST_DATABASE_INSTANCE.t_account.find({ name: EMAIL });
      expect(accounts).to.have.lengthOf(1);
      expect(accounts[0]).to.include({
        stripe_customer_id: 'cus_resub',
        stripe_subscription_id: 'sub_resub',
        status: 'active',
      });
    };

    it('should cancel the paused subscription of the previous customer', async () => {
      const cancel = nock('https://api.stripe.com:443', { encodedQueryParams: true })
        .delete('/v1/subscriptions/sub_previous')
        .reply(200, { id: 'sub_previous', status: 'canceled', latest_invoice: 'in_trial' });
      await sendCheckoutCompleted();
      expect(cancel.isDone()).to.equal(true);
      await expectAccountRelinked();
    });

    it('should still re-link the account when Stripe fails to cancel the paused subscription', async () => {
      const cancel = nock('https://api.stripe.com:443', { encodedQueryParams: true })
        .delete('/v1/subscriptions/sub_previous')
        .reply(500, { error: { type: 'api_error', message: 'Stripe is down' } });
      await sendCheckoutCompleted();
      expect(cancel.isDone()).to.equal(true);
      await expectAccountRelinked();
    });
  });

  it('should create the account when Stripe carries the end of the period on the subscription item', async () => {
    const periodEnd = inThirtyDays();
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/subscriptions/sub_item_period')
      .reply(200, {
        id: 'sub_item_period',
        status: 'active',
        items: { data: [{ current_period_end: periodEnd, price: { product: 'plus-plan-id' } }] },
      });
    nock('https://api.stripe.com:443', { encodedQueryParams: true })
      .get('/v1/customers/cus_item_period')
      .reply(200, { id: 'cus_item_period', email: 'item-period@test.fr' });
    const stringEvent = JSON.stringify({
      id: 'evt_test_webhook_item_period',
      object: 'event',
      type: 'checkout.session.completed',
      data: { object: { customer: 'cus_item_period', subscription: 'sub_item_period' } },
    });
    await request(TEST_BACKEND_APP)
      .post('/stripe/webhook')
      .set('Accept', 'application/json')
      .set(
        'stripe-signature',
        stripe.webhooks.generateTestHeaderString({ payload: stringEvent, secret: process.env.STRIPE_ENDPOINT_SECRET }),
      )
      .set('Content-type', 'application/json')
      .send(stringEvent)
      .expect(200);
    const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ stripe_customer_id: 'cus_item_period' });
    expect(new Date(account.current_period_end).getTime()).to.equal(periodEnd * 1000);
  });
});
