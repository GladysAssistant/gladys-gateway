const request = require('supertest');
const nock = require('nock');
const { expect } = require('chai');
const Stripe = require('stripe');
const { setupPersistentNocks } = require('../../../tasks/nock');

// The fixture account of the Stripe customer "cus" (see test/tasks/fixtures/t_account.js)
const ACCOUNT_ID = 'be2b9666-5c72-451e-98f4-efca76ffef54';
const SUBSCRIPTION_ID = 'sub_payment_method';
const stripeApi = () => nock('https://api.stripe.com:443', { encodedQueryParams: true });
const inThirtyDays = () => Math.round(Date.now() / 1000) + 30 * 24 * 60 * 60;
const secondsAgo = (seconds) => Math.round(Date.now() / 1000) - seconds;

describe('stripeWebhook payment methods', () => {
  const stripe = Stripe(process.env.STRIPE_SECRET_KEY);

  const sendEvent = (event) => {
    const stringEvent = JSON.stringify({ id: 'evt_test_webhook', object: 'event', ...event });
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

  const sendPaymentMethodAttached = (paymentMethodId, created) =>
    sendEvent({
      type: 'payment_method.attached',
      data: { object: { id: paymentMethodId, object: 'payment_method', type: 'card', customer: 'cus', created } },
    });

  const sendPaymentMethodDetached = (paymentMethodId, customer = 'cus') =>
    sendEvent({
      type: 'payment_method.detached',
      data: {
        object: { id: paymentMethodId, object: 'payment_method', type: 'card', customer: null },
        previous_attributes: { customer },
      },
    });

  const nockSubscription = (status) =>
    stripeApi()
      .get(`/v1/subscriptions/${SUBSCRIPTION_ID}`)
      .reply(200, {
        id: SUBSCRIPTION_ID,
        customer: 'cus',
        status,
        current_period_end: inThirtyDays(),
        items: { data: [{ price: { product: 'plus-plan-id' } }] },
      });

  const nockResume = (paymentMethodId, resumedSubscription) => ({
    setDefault: stripeApi()
      .post(`/v1/subscriptions/${SUBSCRIPTION_ID}`, (body) => body.default_payment_method === paymentMethodId)
      .reply(200, { id: SUBSCRIPTION_ID, status: 'paused' }),
    resume: stripeApi()
      .post(`/v1/subscriptions/${SUBSCRIPTION_ID}/resume`, (body) => body.billing_cycle_anchor === 'now')
      .reply(200, {
        id: SUBSCRIPTION_ID,
        customer: 'cus',
        items: { data: [{ price: { product: 'plus-plan-id' } }] },
        ...resumedSubscription,
      }),
  });

  const getAccount = () => TEST_DATABASE_INSTANCE.t_account.findOne({ id: ACCOUNT_ID });

  beforeEach(async () => {
    await TEST_DATABASE_INSTANCE.t_account.update({ id: ACCOUNT_ID }, { stripe_subscription_id: SUBSCRIPTION_ID });
  });

  // an interceptor left unused must not leak into the next tests; cleanAll() also wipes the
  // persistent nocks, so they are restored
  afterEach(() => {
    nock.cleanAll();
    setupPersistentNocks();
  });

  describe('payment_method.attached', () => {
    it('should record the payment method of a trial and date it, without touching the subscription', async () => {
      await TEST_DATABASE_INSTANCE.t_account.update({ id: ACCOUNT_ID }, { status: 'trialing' });
      const created = secondsAgo(60);
      const subscriptionRead = nockSubscription('trialing');
      const { resume } = nockResume('pm_trial', { status: 'active' });

      await sendPaymentMethodAttached('pm_trial', created);

      expect(subscriptionRead.isDone()).to.equal(true);
      expect(resume.isDone()).to.equal(false);
      const account = await getAccount();
      expect(account).to.include({ has_payment_method: true, status: 'trialing' });
      expect(new Date(account.payment_method_added_at).getTime()).to.equal(created * 1000);
    });

    it('should keep the date of the first payment method when another one is added', async () => {
      const firstAddedAt = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
      await TEST_DATABASE_INSTANCE.t_account.update(
        { id: ACCOUNT_ID },
        { has_payment_method: true, payment_method_added_at: firstAddedAt },
      );
      nockSubscription('active');

      await sendPaymentMethodAttached('pm_second', secondsAgo(60));

      const account = await getAccount();
      expect(account.has_payment_method).to.equal(true);
      expect(new Date(account.payment_method_added_at).getTime()).to.equal(firstAddedAt.getTime());
    });

    it('should resume the subscription paused at the end of the trial and give the access back', async () => {
      await TEST_DATABASE_INSTANCE.t_account.update(
        { id: ACCOUNT_ID },
        { status: 'paused', current_period_end: new Date(Date.now() - 60 * 60 * 1000) },
      );
      const periodEnd = inThirtyDays();
      nockSubscription('paused');
      const { setDefault, resume } = nockResume('pm_after_trial', { status: 'active', current_period_end: periodEnd });

      await sendPaymentMethodAttached('pm_after_trial', secondsAgo(10));

      // the card just added is the one charged, then the subscription is resumed
      expect(setDefault.isDone()).to.equal(true);
      expect(resume.isDone()).to.equal(true);
      const account = await getAccount();
      expect(account).to.include({ has_payment_method: true, status: 'active' });
      expect(new Date(account.current_period_end).getTime()).to.equal(periodEnd * 1000);
    });

    it('should leave the account paused when the card added is declined', async () => {
      await TEST_DATABASE_INSTANCE.t_account.update({ id: ACCOUNT_ID }, { status: 'paused' });
      nockSubscription('paused');
      // Stripe keeps the subscription paused, with its first invoice open
      const { resume } = nockResume('pm_declined', { status: 'paused' });

      await sendPaymentMethodAttached('pm_declined', secondsAgo(10));

      expect(resume.isDone()).to.equal(true);
      const account = await getAccount();
      expect(account).to.include({ has_payment_method: true, status: 'paused' });
    });

    it('should not resume a subscription that was canceled', async () => {
      await TEST_DATABASE_INSTANCE.t_account.update({ id: ACCOUNT_ID }, { status: 'canceled' });
      nockSubscription('canceled');
      const { resume } = nockResume('pm_canceled', { status: 'active' });

      await sendPaymentMethodAttached('pm_canceled', secondsAgo(10));

      expect(resume.isDone()).to.equal(false);
      const account = await getAccount();
      expect(account).to.include({ has_payment_method: true, status: 'canceled' });
    });
  });

  describe('payment_method.detached', () => {
    const nockPaymentMethods = (customer, paymentMethods) =>
      stripeApi()
        .get(`/v1/customers/${customer}/payment_methods`)
        .query(true)
        .reply(200, { object: 'list', data: paymentMethods, has_more: false });

    it('should record that the customer has no payment method left, and keep the date of the first one', async () => {
      const firstAddedAt = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
      await TEST_DATABASE_INSTANCE.t_account.update(
        { id: ACCOUNT_ID },
        { has_payment_method: true, payment_method_added_at: firstAddedAt },
      );
      // the persistent nock of the fixture customer: no payment method
      await sendPaymentMethodDetached('pm_removed');

      const account = await getAccount();
      expect(account.has_payment_method).to.equal(false);
      expect(new Date(account.payment_method_added_at).getTime()).to.equal(firstAddedAt.getTime());
    });

    it('should keep has_payment_method when the customer still holds another payment method', async () => {
      nock.cleanAll();
      nockPaymentMethods('cus', [{ id: 'pm_other', object: 'payment_method', created: secondsAgo(3600) }]);
      await TEST_DATABASE_INSTANCE.t_account.update(
        { id: ACCOUNT_ID },
        { has_payment_method: true, payment_method_added_at: new Date() },
      );

      await sendPaymentMethodDetached('pm_removed');

      const account = await getAccount();
      expect(account.has_payment_method).to.equal(true);
    });

    it('should ignore a payment method detached from an unknown customer', async () => {
      await TEST_DATABASE_INSTANCE.t_account.update({ id: ACCOUNT_ID }, { has_payment_method: true });

      await sendPaymentMethodDetached('pm_elsewhere', 'cus_unknown');

      const account = await getAccount();
      expect(account.has_payment_method).to.equal(true);
    });
  });

  describe('checkout.session.completed', () => {
    const sendCheckoutCompleted = (customer, subscription, defaultPaymentMethod) => {
      stripeApi()
        .get(`/v1/subscriptions/${subscription}`)
        .reply(200, {
          id: subscription,
          status: 'trialing',
          current_period_end: inThirtyDays(),
          default_payment_method: defaultPaymentMethod,
          items: { data: [{ price: { product: 'plus-plan-id' } }] },
        });
      stripeApi()
        .get(`/v1/customers/${customer}`)
        .reply(200, { id: customer, email: `${customer}@test.fr` });
      return sendEvent({
        type: 'checkout.session.completed',
        data: { object: { customer, subscription } },
      });
    };

    it('should record no payment method for a trial started without a card', async () => {
      await sendCheckoutCompleted('cus_no_card', 'sub_no_card', null);
      const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ stripe_customer_id: 'cus_no_card' });
      expect(account).to.include({ has_payment_method: false, payment_method_added_at: null });
    });

    it('should record the card collected by Checkout', async () => {
      await sendCheckoutCompleted('cus_with_card', 'sub_with_card', 'pm_checkout');
      const account = await TEST_DATABASE_INSTANCE.t_account.findOne({ stripe_customer_id: 'cus_with_card' });
      expect(account.has_payment_method).to.equal(true);
      expect(new Date(account.payment_method_added_at).getTime()).to.be.closeTo(Date.now(), 10000);
    });
  });
});
