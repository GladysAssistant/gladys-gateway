const request = require('supertest');
const nock = require('nock');
const { expect } = require('chai');
const Stripe = require('stripe');
const { setupPersistentNocks } = require('../../../tasks/nock');

// The fixture account of the Stripe customer "cus" (see test/tasks/fixtures/t_account.js), moved
// to its own customer so that the persistent nocks of "cus" never answer in its place
const ACCOUNT_ID = 'be2b9666-5c72-451e-98f4-efca76ffef54';
const ACCOUNT_EMAIL = 'new-account-lost@gladysassistant.com';
const CUSTOMER_ID = 'cus_pm';
const SUBSCRIPTION_ID = 'sub_payment_method';
const RESUME_API_VERSION = '2026-11-18.endive';
const stripeApi = () => nock('https://api.stripe.com:443', { encodedQueryParams: true });
const inThirtyDays = () => Math.round(Date.now() / 1000) + 30 * 24 * 60 * 60;
const secondsAgo = (seconds) => Math.round(Date.now() / 1000) - seconds;

describe('stripeWebhook payment methods', () => {
  const stripe = Stripe(process.env.STRIPE_SECRET_KEY);

  const sendEvent = (event) => {
    const stringEvent = JSON.stringify({ object: 'event', ...event });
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

  const paymentMethod = (id, created = secondsAgo(60)) => ({ id, object: 'payment_method', type: 'card', created });

  const sendPaymentMethodAttached = (eventId, paymentMethodId, created, eventCreated = secondsAgo(1)) =>
    sendEvent({
      id: eventId,
      created: eventCreated,
      type: 'payment_method.attached',
      data: { object: { ...paymentMethod(paymentMethodId, created), customer: CUSTOMER_ID } },
    });

  const sendPaymentMethodDetached = (eventId, paymentMethodId, customer = CUSTOMER_ID) =>
    sendEvent({
      id: eventId,
      type: 'payment_method.detached',
      data: {
        object: { ...paymentMethod(paymentMethodId), customer: null },
        previous_attributes: { customer },
      },
    });

  // What Stripe holds for the customer: its PaymentMethods, and its legacy sources
  const nockPaymentMethods = (paymentMethods, sources = [], customer = CUSTOMER_ID) => {
    stripeApi()
      .get(`/v1/customers/${customer}/payment_methods`)
      .query(true)
      .reply(200, { object: 'list', data: paymentMethods, has_more: false });
    stripeApi()
      .get(`/v1/customers/${customer}`)
      .query(true)
      .reply(200, { id: customer, sources: { object: 'list', data: sources, has_more: false } });
  };

  const nockSubscription = (status, latestInvoice = { id: 'in_trial', status: 'paid' }) =>
    stripeApi()
      .get(`/v1/subscriptions/${SUBSCRIPTION_ID}`)
      .query(true)
      .reply(200, {
        id: SUBSCRIPTION_ID,
        customer: CUSTOMER_ID,
        status,
        latest_invoice: latestInvoice,
        items: { data: [{ price: { product: 'plus-plan-id' } }] },
      });

  const nockCustomerSubscriptions = (subscriptions = [{ id: SUBSCRIPTION_ID, status: 'paused' }]) =>
    stripeApi()
      .get('/v1/subscriptions')
      .query({ customer: CUSTOMER_ID, status: 'all', limit: '100' })
      .reply(200, { object: 'list', data: subscriptions, has_more: false });

  const nockSetDefaultPaymentMethod = (eventId, paymentMethodId) =>
    stripeApi()
      .matchHeader('idempotency-key', `${eventId}-default-payment-method`)
      .post(`/v1/subscriptions/${SUBSCRIPTION_ID}`, (body) => body.default_payment_method === paymentMethodId)
      .reply(200, { id: SUBSCRIPTION_ID, status: 'paused' });

  const resumeBody = (body) =>
    (body['billing_cycle_anchor[type]'] || (body.billing_cycle_anchor && body.billing_cycle_anchor.type)) === 'now' &&
    body.payment_behavior === 'resume_on_payment_success';

  const nockResume = (eventId) =>
    stripeApi()
      .matchHeader('stripe-version', RESUME_API_VERSION)
      .matchHeader('idempotency-key', `${eventId}-resume`)
      .post(`/v1/subscriptions/${SUBSCRIPTION_ID}/resume`, resumeBody);

  const resumedSubscription = (status, currentPeriodEnd = inThirtyDays()) => ({
    id: SUBSCRIPTION_ID,
    customer: CUSTOMER_ID,
    status,
    items: { data: [{ current_period_end: currentPeriodEnd, price: { product: 'plus-plan-id' } }] },
  });

  const getAccount = () => TEST_DATABASE_INSTANCE.t_account.findOne({ id: ACCOUNT_ID });

  beforeEach(async () => {
    await TEST_DATABASE_INSTANCE.t_account.update(
      { id: ACCOUNT_ID },
      { stripe_customer_id: CUSTOMER_ID, stripe_subscription_id: SUBSCRIPTION_ID },
    );
  });

  // an interceptor left unused must not leak into the next tests; cleanAll() also wipes the
  // persistent nocks, so they are restored
  afterEach(() => {
    nock.cleanAll();
    setupPersistentNocks();
  });

  describe('payment_method.attached', () => {
    it('should record the payment method of a trial, dated when attached, without touching the subscription', async () => {
      await TEST_DATABASE_INSTANCE.t_account.update({ id: ACCOUNT_ID }, { status: 'trialing' });
      // a payment method created two days before it is attached to the customer
      const created = secondsAgo(2 * 24 * 3600);
      const attachedAt = secondsAgo(60);
      nockPaymentMethods([paymentMethod('pm_trial', created)]);
      const subscriptionRead = nockSubscription('trialing');
      const resume = nockResume('evt_trial').reply(200, resumedSubscription('active'));

      await sendPaymentMethodAttached('evt_trial', 'pm_trial', created, attachedAt);

      expect(subscriptionRead.isDone()).to.equal(true);
      expect(resume.isDone()).to.equal(false);
      const account = await getAccount();
      expect(account).to.include({ has_payment_method: true, status: 'trialing' });
      expect(new Date(account.payment_method_added_at).getTime()).to.equal(attachedAt * 1000);
    });

    it('should keep the date of the first payment method when another one is added', async () => {
      const firstAddedAt = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
      await TEST_DATABASE_INSTANCE.t_account.update(
        { id: ACCOUNT_ID },
        { has_payment_method: true, payment_method_added_at: firstAddedAt },
      );
      nockPaymentMethods([paymentMethod('pm_second'), paymentMethod('pm_first', secondsAgo(864000))]);
      nockSubscription('active');

      await sendPaymentMethodAttached('evt_second', 'pm_second', secondsAgo(60));

      const account = await getAccount();
      expect(account.has_payment_method).to.equal(true);
      expect(new Date(account.payment_method_added_at).getTime()).to.equal(firstAddedAt.getTime());
    });

    it('should resume the subscription paused at the end of the trial, charging the card, and give the access back', async () => {
      await TEST_DATABASE_INSTANCE.t_account.update(
        { id: ACCOUNT_ID },
        { status: 'paused', current_period_end: new Date(Date.now() - 60 * 60 * 1000) },
      );
      const periodEnd = inThirtyDays();
      nockPaymentMethods([paymentMethod('pm_after_trial')]);
      nockSubscription('paused');
      nockCustomerSubscriptions();
      const setDefault = nockSetDefaultPaymentMethod('evt_resume', 'pm_after_trial');
      // the pinned API version, the payment attempted during the request, the idempotency key of the event
      const resume = nockResume('evt_resume').reply(200, resumedSubscription('active', periodEnd));

      await sendPaymentMethodAttached('evt_resume', 'pm_after_trial', secondsAgo(10));

      expect(setDefault.isDone()).to.equal(true);
      expect(resume.isDone()).to.equal(true);
      const account = await getAccount();
      expect(account).to.include({ has_payment_method: true, status: 'active' });
      expect(new Date(account.current_period_end).getTime()).to.equal(periodEnd * 1000);
    });

    it('should pay the invoice left open by a declined card with the new card, instead of resuming again', async () => {
      await TEST_DATABASE_INSTANCE.t_account.update({ id: ACCOUNT_ID }, { status: 'paused' });
      const periodEnd = inThirtyDays();
      nockPaymentMethods([paymentMethod('pm_valid'), paymentMethod('pm_declined')]);
      nockSubscription('paused', { id: 'in_resume', status: 'open' });
      nockCustomerSubscriptions();
      nockSetDefaultPaymentMethod('evt_valid', 'pm_valid');
      const pay = stripeApi()
        .matchHeader('idempotency-key', 'evt_valid-pay-invoice')
        .post('/v1/invoices/in_resume/pay', (body) => body.payment_method === 'pm_valid')
        .reply(200, { id: 'in_resume', status: 'paid' });
      const resume = nockResume('evt_valid').reply(200, resumedSubscription('active'));
      stripeApi().get(`/v1/subscriptions/${SUBSCRIPTION_ID}`).reply(200, resumedSubscription('active', periodEnd));

      await sendPaymentMethodAttached('evt_valid', 'pm_valid', secondsAgo(10));

      expect(pay.isDone()).to.equal(true);
      expect(resume.isDone()).to.equal(false);
      const account = await getAccount();
      expect(account).to.include({ has_payment_method: true, status: 'active' });
      expect(new Date(account.current_period_end).getTime()).to.equal(periodEnd * 1000);
    });

    it('should leave the account paused when the payment of the resume does not go through', async () => {
      await TEST_DATABASE_INSTANCE.t_account.update({ id: ACCOUNT_ID }, { status: 'paused' });
      nockPaymentMethods([paymentMethod('pm_declined')]);
      nockSubscription('paused');
      nockCustomerSubscriptions();
      nockSetDefaultPaymentMethod('evt_declined', 'pm_declined');
      // resume_on_payment_success: a failed payment leaves the subscription paused, its invoice open
      const resume = nockResume('evt_declined').reply(200, resumedSubscription('paused'));

      await sendPaymentMethodAttached('evt_declined', 'pm_declined', secondsAgo(10));

      expect(resume.isDone()).to.equal(true);
      const account = await getAccount();
      expect(account).to.include({ has_payment_method: true, status: 'paused' });
    });

    it('should answer 200 when the card is declined with an error, so that Stripe does not replay the event', async () => {
      await TEST_DATABASE_INSTANCE.t_account.update({ id: ACCOUNT_ID }, { status: 'paused' });
      nockPaymentMethods([paymentMethod('pm_card_error')]);
      nockSubscription('paused');
      nockCustomerSubscriptions();
      nockSetDefaultPaymentMethod('evt_card_error', 'pm_card_error');
      const resume = nockResume('evt_card_error').reply(402, {
        error: { type: 'card_error', code: 'card_declined', message: 'Your card was declined.' },
      });

      await sendPaymentMethodAttached('evt_card_error', 'pm_card_error', secondsAgo(10));

      expect(resume.isDone()).to.equal(true);
      const account = await getAccount();
      expect(account).to.include({ has_payment_method: true, status: 'paused' });
    });

    it('should answer 200 when Stripe refuses to resume, so that Stripe does not replay the event', async () => {
      await TEST_DATABASE_INSTANCE.t_account.update({ id: ACCOUNT_ID }, { status: 'paused' });
      nockPaymentMethods([paymentMethod('pm_refused')]);
      nockSubscription('paused');
      nockCustomerSubscriptions();
      nockSetDefaultPaymentMethod('evt_refused', 'pm_refused');
      const resume = nockResume('evt_refused').reply(400, {
        error: { type: 'invalid_request_error', message: 'This subscription cannot be resumed.' },
      });

      await sendPaymentMethodAttached('evt_refused', 'pm_refused', secondsAgo(10));

      expect(resume.isDone()).to.equal(true);
      const account = await getAccount();
      expect(account).to.include({ has_payment_method: true, status: 'paused' });
    });

    it('should not resume when another subscription of the customer is running (subscribed again)', async () => {
      await TEST_DATABASE_INSTANCE.t_account.update({ id: ACCOUNT_ID }, { status: 'paused' });
      nockPaymentMethods([paymentMethod('pm_resubscribed')]);
      nockSubscription('paused');
      nockCustomerSubscriptions([
        { id: SUBSCRIPTION_ID, status: 'paused' },
        { id: 'sub_new', status: 'active' },
      ]);
      const setDefault = nockSetDefaultPaymentMethod('evt_resubscribed', 'pm_resubscribed');
      const resume = nockResume('evt_resubscribed').reply(200, resumedSubscription('active'));

      await sendPaymentMethodAttached('evt_resubscribed', 'pm_resubscribed', secondsAgo(10));

      expect(setDefault.isDone()).to.equal(false);
      expect(resume.isDone()).to.equal(false);
      const account = await getAccount();
      expect(account).to.include({ has_payment_method: true, status: 'paused' });
    });

    it('should not resume a subscription that was canceled', async () => {
      await TEST_DATABASE_INSTANCE.t_account.update({ id: ACCOUNT_ID }, { status: 'canceled' });
      nockPaymentMethods([paymentMethod('pm_canceled')]);
      nockSubscription('canceled');
      const resume = nockResume('evt_canceled').reply(200, resumedSubscription('active'));

      await sendPaymentMethodAttached('evt_canceled', 'pm_canceled', secondsAgo(10));

      expect(resume.isDone()).to.equal(false);
      const account = await getAccount();
      expect(account).to.include({ has_payment_method: true, status: 'canceled' });
    });

    it('should record the payment method of an account that has no subscription, without reading any', async () => {
      await TEST_DATABASE_INSTANCE.t_account.update({ id: ACCOUNT_ID }, { stripe_subscription_id: null });
      nockPaymentMethods([paymentMethod('pm_no_subscription')]);
      const subscriptionRead = nockSubscription('paused');

      await sendPaymentMethodAttached('evt_no_subscription', 'pm_no_subscription', secondsAgo(10));

      expect(subscriptionRead.isDone()).to.equal(false);
      const account = await getAccount();
      expect(account.has_payment_method).to.equal(true);
    });

    it('should neither record nor charge a payment method already detached when the event is handled', async () => {
      await TEST_DATABASE_INSTANCE.t_account.update({ id: ACCOUNT_ID }, { status: 'paused' });
      nockPaymentMethods([]);
      const subscriptionRead = nockSubscription('paused');

      await sendPaymentMethodAttached('evt_gone', 'pm_gone', secondsAgo(10));

      expect(subscriptionRead.isDone()).to.equal(false);
      const account = await getAccount();
      expect(account).to.include({ has_payment_method: false, status: 'paused', payment_method_added_at: null });
    });
  });

  describe('payment_method.detached', () => {
    it('should record that the customer has no payment method left, and keep the date of the first one', async () => {
      const firstAddedAt = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
      await TEST_DATABASE_INSTANCE.t_account.update(
        { id: ACCOUNT_ID },
        { has_payment_method: true, payment_method_added_at: firstAddedAt },
      );
      nockPaymentMethods([]);

      await sendPaymentMethodDetached('evt_detached', 'pm_removed');

      const account = await getAccount();
      expect(account.has_payment_method).to.equal(false);
      expect(new Date(account.payment_method_added_at).getTime()).to.equal(firstAddedAt.getTime());
    });

    it('should keep has_payment_method when the customer still holds another payment method', async () => {
      await TEST_DATABASE_INSTANCE.t_account.update({ id: ACCOUNT_ID }, { has_payment_method: true });
      nockPaymentMethods([paymentMethod('pm_other')]);

      await sendPaymentMethodDetached('evt_detached_other', 'pm_removed');

      const account = await getAccount();
      expect(account.has_payment_method).to.equal(true);
    });

    it('should count a legacy card source as a payment method', async () => {
      await TEST_DATABASE_INSTANCE.t_account.update({ id: ACCOUNT_ID }, { has_payment_method: true });
      nockPaymentMethods([], [{ id: 'card_legacy', object: 'card', brand: 'Visa', last4: '4242' }]);

      await sendPaymentMethodDetached('evt_detached_legacy', 'pm_removed');

      const account = await getAccount();
      expect(account.has_payment_method).to.equal(true);
    });

    it('should record no payment method for a customer deleted on Stripe', async () => {
      await TEST_DATABASE_INSTANCE.t_account.update({ id: ACCOUNT_ID }, { has_payment_method: true });
      stripeApi()
        .get(`/v1/customers/${CUSTOMER_ID}/payment_methods`)
        .query(true)
        .reply(404, { error: { type: 'invalid_request_error', code: 'resource_missing' } });
      stripeApi().get(`/v1/customers/${CUSTOMER_ID}`).query(true).reply(200, { id: CUSTOMER_ID, deleted: true });

      await sendPaymentMethodDetached('evt_detached_deleted', 'pm_removed');

      const account = await getAccount();
      expect(account.has_payment_method).to.equal(false);
    });

    it('should record no payment method for a customer Stripe answers as deleted', async () => {
      await TEST_DATABASE_INSTANCE.t_account.update({ id: ACCOUNT_ID }, { has_payment_method: true });
      stripeApi()
        .get(`/v1/customers/${CUSTOMER_ID}/payment_methods`)
        .query(true)
        .reply(200, { object: 'list', data: [paymentMethod('pm_left_behind')], has_more: false });
      stripeApi().get(`/v1/customers/${CUSTOMER_ID}`).query(true).reply(200, { id: CUSTOMER_ID, deleted: true });

      await sendPaymentMethodDetached('evt_detached_answered_deleted', 'pm_removed');

      const account = await getAccount();
      expect(account.has_payment_method).to.equal(false);
    });

    it('should ignore a payment method detached from an unknown customer', async () => {
      await TEST_DATABASE_INSTANCE.t_account.update({ id: ACCOUNT_ID }, { has_payment_method: true });

      await sendPaymentMethodDetached('evt_detached_unknown', 'pm_elsewhere', 'cus_unknown');

      const account = await getAccount();
      expect(account.has_payment_method).to.equal(true);
    });
  });

  describe('checkout.session.completed', () => {
    const sendCheckoutCompleted = (customer, subscription, defaultPaymentMethod, email = `${customer}@test.fr`) => {
      stripeApi()
        .get(`/v1/subscriptions/${subscription}`)
        .reply(200, {
          id: subscription,
          status: 'trialing',
          current_period_end: inThirtyDays(),
          default_payment_method: defaultPaymentMethod,
          items: { data: [{ price: { product: 'plus-plan-id' } }] },
        });
      stripeApi().get(`/v1/customers/${customer}`).reply(200, { id: customer, email });
      return sendEvent({
        id: `evt_checkout_${customer}`,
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

    it('should start the date over when the account subscribes again', async () => {
      await TEST_DATABASE_INSTANCE.t_account.update(
        { id: ACCOUNT_ID },
        { status: 'canceled', has_payment_method: true, payment_method_added_at: new Date('2025-01-15T10:00:00Z') },
      );

      await sendCheckoutCompleted('cus_back', 'sub_back', 'pm_back', ACCOUNT_EMAIL);

      const account = await getAccount();
      expect(account).to.include({ stripe_customer_id: 'cus_back', has_payment_method: true });
      expect(new Date(account.payment_method_added_at).getTime()).to.be.closeTo(Date.now(), 10000);
    });

    it('should clear the payment method of the previous subscription when the account subscribes again without a card', async () => {
      await TEST_DATABASE_INSTANCE.t_account.update(
        { id: ACCOUNT_ID },
        { status: 'canceled', has_payment_method: true, payment_method_added_at: new Date('2025-01-15T10:00:00Z') },
      );

      await sendCheckoutCompleted('cus_back_trial', 'sub_back_trial', null, ACCOUNT_EMAIL);

      const account = await getAccount();
      expect(account).to.include({ stripe_customer_id: 'cus_back_trial', has_payment_method: false });
      expect(account.payment_method_added_at).to.equal(null);
    });
  });
});
