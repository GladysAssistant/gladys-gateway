const Promise = require('bluebird');
const Stripe = require('stripe');

let stripe = null;

// Statuses under which Stripe still considers the subscription alive: the customer has access
// (active, trialing) or Stripe is still trying to collect (past_due). canceled, unpaid,
// incomplete_expired... are over, whatever period end the subscription object still exposes.
const RUNNING_SUBSCRIPTION_STATUSES = ['active', 'trialing', 'past_due'];

function isSubscriptionRunning(subscription) {
  return RUNNING_SUBSCRIPTION_STATUSES.includes(subscription.status);
}

// The end of the current period of a subscription, in seconds. Recent Stripe API versions carry
// it on the subscription items rather than on the subscription.
function getSubscriptionPeriodEnd(subscription) {
  return subscription.current_period_end || subscription.items?.data?.[0]?.current_period_end || null;
}

// The id behind an expandable field of a Stripe object, expanded or not
function getStripeId(field) {
  return field && typeof field === 'object' ? field.id : field;
}

// The resume endpoint (POST /v1/subscriptions/:id/resume) is more recent than the version of
// stripe-node in use: it is declared here the way the library declares its own methods.
// stripe-node 8 sends no API version, so the default of the Stripe account applies, and the
// parameters of this endpoint changed in 2026-09-30.endive (billing_cycle_anchor became an object,
// and the default payment_behavior only finalizes the invoice, without charging it): the version
// the request is written for is pinned on it.
const RESUME_API_VERSION = '2026-11-18.endive';
const SubscriptionResume = Stripe.StripeResource.extend({
  path: 'subscriptions',
  resume: Stripe.StripeResource.method({
    method: 'POST',
    path: '/{subscriptionExposedId}/resume',
  }),
});

module.exports = function StripeService(logger) {
  let subscriptionResume = null;
  if (process.env.STRIPE_SECRET_KEY) {
    stripe = Stripe(process.env.STRIPE_SECRET_KEY);
    subscriptionResume = new SubscriptionResume(stripe);
  }
  async function createCustomer(email) {
    if (stripe === null) {
      logger.info('Stripe not enabled on this instance, resolving.');
      return Promise.resolve({ id: null });
    }

    const customer = await stripe.customers.create({
      email,
    });

    return customer;
  }

  async function subscribeToMonthlyPlan(stripeCustomerId) {
    if (stripe === null) {
      logger.info('Stripe not enabled on this instance, resolving.');
      return Promise.resolve(null);
    }

    // subscribe customer to monthly plan
    const result = await stripe.subscriptions.create({
      customer: stripeCustomerId,
      // default_tax_rates: [process.env.STRIPE_DEFAULT_TAX_RATE_ID],
      items: [
        {
          plan: process.env.STRIPE_MONTHLY_PLAN_ID,
        },
      ],
      trial_from_plan: true,
    });

    return result;
  }

  async function updateCard(stripeCustomerId, sourceId) {
    if (stripe === null) {
      logger.info('Stripe not enabled on this instance, resolving.');
      return Promise.resolve(null);
    }

    const result = await stripe.customers.update(stripeCustomerId, {
      source: sourceId,
    });

    return result;
  }

  // The email of the customer is where Stripe sends the invoices and the receipts
  async function updateCustomerEmail(stripeCustomerId, email) {
    if (stripe === null) {
      logger.info('Stripe not enabled on this instance, resolving.');
      return Promise.resolve(null);
    }

    return stripe.customers.update(stripeCustomerId, { email });
  }

  // A PaymentMethod is not always a card: customers coming through Stripe
  // Checkout or the customer portal can pay with PayPal, SEPA debit, Link...
  // The type-specific details (card number, PayPal email) live under a key
  // named after the type; only cards carry brand/expiry fields, the others
  // fall back to null and are identified by their type alone.
  function formatPaymentMethod(paymentMethod) {
    const details = paymentMethod[paymentMethod.type] || {};
    return {
      type: paymentMethod.type,
      brand: details.brand || null,
      country: details.country || null,
      exp_month: details.exp_month || null,
      exp_year: details.exp_year || null,
      last4: details.last4 || null,
    };
  }

  async function getCard(stripeCustomerId) {
    if (stripe === null) {
      logger.info('Stripe not enabled on this instance, resolving.');
      return Promise.resolve(null);
    }

    // Both expansions matter: on recent Stripe API versions `sources` is no
    // longer included in the customer by default, and the default
    // PaymentMethod is otherwise returned as a bare id.
    const customer = await stripe.customers.retrieve(stripeCustomerId, {
      expand: ['sources', 'invoice_settings.default_payment_method'],
    });

    // Modern flow: a PaymentMethod set as the customer's default for invoices
    // (what the customer portal configures). Checked first because it is also
    // what Stripe charges first when both it and a legacy source exist.
    const defaultPaymentMethod =
      customer && customer.invoice_settings && customer.invoice_settings.default_payment_method;
    if (defaultPaymentMethod && typeof defaultPaymentMethod === 'object') {
      return formatPaymentMethod(defaultPaymentMethod);
    }

    // Legacy flow: a card saved as a customer source (Elements + Sources API)
    if (customer && customer.sources && customer.sources.data && customer.sources.data.length > 0) {
      const card = customer.sources.data[0];

      return {
        type: 'card',
        brand: card.brand,
        country: card.country,
        exp_month: card.exp_month,
        exp_year: card.exp_year,
        last4: card.last4,
      };
    }
    return null;
  }

  async function getPaymentMethod(stripePaymentMethodId) {
    if (stripe === null) {
      logger.info('Stripe not enabled on this instance, resolving.');
      return Promise.resolve(null);
    }

    const paymentMethod = await stripe.paymentMethods.retrieve(stripePaymentMethodId);
    return formatPaymentMethod(paymentMethod);
  }

  async function getSubscription(stripeSubscriptionId) {
    return stripe.subscriptions.retrieve(stripeSubscriptionId);
  }

  // Every page: a subscription missed on a later page could be running, or paused and resumable
  async function listCustomerSubscriptions(stripeCustomerId) {
    return stripe.subscriptions
      .list({ customer: stripeCustomerId, status: 'all', limit: 100 })
      .autoPagingToArray({ limit: 1000 });
  }

  /**
   * Subscriptions of an account, whatever their status and whatever the database holds. The
   * customer is checked as a whole when known (the account could have been re-subscribed on a
   * newer subscription without the database being updated), the stored subscription otherwise.
   * A customer or subscription that no longer exists on Stripe has no subscription.
   */
  async function getAccountSubscriptions({ stripe_customer_id: customerId, stripe_subscription_id: subscriptionId }) {
    if (stripe === null) {
      logger.info('Stripe not enabled on this instance, resolving.');
      return [];
    }
    try {
      return customerId ? await listCustomerSubscriptions(customerId) : [await getSubscription(subscriptionId)];
    } catch (e) {
      if (e.code === 'resource_missing') {
        return [];
      }
      throw e;
    }
  }

  // Subscriptions still running for an account (see getAccountSubscriptions)
  async function getRunningSubscriptions(account) {
    const subscriptions = await getAccountSubscriptions(account);
    return subscriptions.filter(isSubscriptionRunning);
  }

  async function cancelMonthlySubscription(stripeSubscriptionId) {
    if (stripe === null) {
      logger.info('Stripe not enabled on this instance, resolving.');
      return Promise.resolve(null);
    }

    return stripe.subscriptions.del(stripeSubscriptionId);
  }

  /**
   * Cancels the paused subscriptions among the given ones. Stripe pauses a trial that ends
   * without a card, with no end: the customer can resume it from the customer portal at any
   * time. Each one is read again right before: one resumed since is running, and is left alone.
   * A resume landing between that read and the cancellation cannot be prevented, but it is
   * detected: resuming invoices the subscription, so its latest invoice changes.
   * Resolves with the ids of the subscriptions found running, and of those canceled after the
   * customer paid for them.
   */
  async function cancelPausedSubscriptions(subscriptions) {
    const result = { running: [], paidMeanwhile: [] };
    const pausedSubscriptions = subscriptions.filter((subscription) => subscription.status === 'paused');
    await Promise.mapSeries(pausedSubscriptions, async ({ id }) => {
      const subscription = await stripe.subscriptions.retrieve(id);
      if (isSubscriptionRunning(subscription)) {
        result.running.push(id);
        return;
      }
      if (subscription.status !== 'paused') {
        return;
      }
      logger.info(`Canceling paused subscription ${id}`);
      const canceledSubscription = await stripe.subscriptions.del(id);
      if (getStripeId(canceledSubscription.latest_invoice) !== getStripeId(subscription.latest_invoice)) {
        logger.warn(`Paused subscription ${id} was resumed and invoiced while being canceled`);
        result.paidMeanwhile.push(id);
      }
    });
    return result;
  }

  async function getSubscriptionCurrentPeriodEnd(subscriptionId) {
    if (stripe === null) {
      logger.info('Stripe not enabled on this instance, resolving.');
      const fakeEndDate = new Date().getTime() + 100 * 365 * 24 * 60 * 60 * 1000;
      return Promise.resolve(fakeEndDate);
    }

    const subscription = await stripe.subscriptions.retrieve(subscriptionId);

    return getSubscriptionPeriodEnd(subscription);
  }

  function verifyEvent(body, signature) {
    if (stripe === null) {
      logger.info('Stripe not enabled on this instance, resolving.');
      return Promise.resolve(body);
    }

    return stripe.webhooks.constructEvent(body, signature, process.env.STRIPE_ENDPOINT_SECRET);
  }

  async function createBillingPortalSession(stripeCustomerId) {
    const session = await stripe.billingPortal.sessions.create({
      customer: stripeCustomerId,
      return_url: process.env.GLADYS_PLUS_FRONTEND_URL,
    });

    return session.url;
  }

  function getCustomer(customerId) {
    return stripe.customers.retrieve(customerId);
  }

  function addTaxRate(subscriptionId) {
    return stripe.subscriptions.update(subscriptionId, {
      default_tax_rates: [process.env.STRIPE_DEFAULT_TAX_RATE_ID],
    });
  }

  /**
   * The payment methods of a Stripe customer: its PaymentMethods (a card added in the customer
   * portal or collected by Checkout, a SEPA debit...), and the legacy sources saved through
   * PATCH /accounts/source, which the PaymentMethods API does not necessarily list. A customer
   * that no longer exists on Stripe has none.
   */
  async function listCustomerPaymentMethods(stripeCustomerId) {
    if (stripe === null) {
      logger.info('Stripe not enabled on this instance, resolving.');
      return [];
    }
    try {
      const [paymentMethods, customer] = await Promise.all([
        stripe.customers.listPaymentMethods(stripeCustomerId, { limit: 100 }).autoPagingToArray({ limit: 1000 }),
        stripe.customers.retrieve(stripeCustomerId, { expand: ['sources'] }),
      ]);
      if (customer.deleted) {
        return [];
      }
      const listed = new Set(paymentMethods.map((paymentMethod) => paymentMethod.id));
      const legacySources = ((customer.sources && customer.sources.data) || []).filter(
        (source) => !listed.has(source.id),
      );
      return [...paymentMethods, ...legacySources];
    } catch (e) {
      if (e.code === 'resource_missing') {
        return [];
      }
      throw e;
    }
  }

  /**
   * Resumes a subscription Stripe paused at the end of a trial without a payment method, charging
   * the given one: Stripe never resumes it by itself when the customer adds a card. The payment
   * is attempted during the request (resume_on_payment_success): paid, the subscription is active
   * and starts a new period now; declined, it stays paused with its invoice open, which a next
   * payment method pays instead of resuming again.
   *
   * Every write carries an idempotency key derived from the given one (the id of the webhook event
   * for example): a retry after a timeout never resumes nor charges twice.
   *
   * Resolves with { outcome, subscription }, the outcome being:
   * - "resumed": the subscription as Stripe holds it afterwards (still paused if not paid);
   * - "not_paused": nothing to do;
   * - "other_subscription_running": the customer already has a running subscription (subscribed
   *   again in the meantime), resuming would make them pay twice.
   */
  async function resumePausedSubscription(subscriptionId, paymentMethodId, idempotencyKey) {
    const subscription = await stripe.subscriptions.retrieve(subscriptionId, { expand: ['latest_invoice'] });
    if (subscription.status !== 'paused') {
      return { outcome: 'not_paused', subscription };
    }
    const customerSubscriptions = await listCustomerSubscriptions(getStripeId(subscription.customer));
    const otherSubscriptionRunning = customerSubscriptions.some(
      (other) => other.id !== subscription.id && isSubscriptionRunning(other),
    );
    if (otherSubscriptionRunning) {
      return { outcome: 'other_subscription_running', subscription };
    }
    const requestOptions = (step) => ({ idempotencyKey: `${idempotencyKey}-${step}` });
    await stripe.subscriptions.update(
      subscription.id,
      { default_payment_method: paymentMethodId },
      requestOptions('default-payment-method'),
    );
    const latestInvoice = subscription.latest_invoice;
    if (latestInvoice && typeof latestInvoice === 'object' && latestInvoice.status === 'open') {
      await stripe.invoices.pay(latestInvoice.id, { payment_method: paymentMethodId }, requestOptions('pay-invoice'));
      return { outcome: 'resumed', subscription: await stripe.subscriptions.retrieve(subscription.id) };
    }
    const resumedSubscription = await subscriptionResume.resume(
      subscription.id,
      { billing_cycle_anchor: { type: 'now' }, payment_behavior: 'resume_on_payment_success' },
      { apiVersion: RESUME_API_VERSION, ...requestOptions('resume') },
    );
    return { outcome: 'resumed', subscription: resumedSubscription };
  }

  async function updateCustomerFromMonthlyToYearly(subscriptionId) {
    const subscription = await stripe.subscriptions.retrieve(subscriptionId);
    await stripe.subscriptions.update(subscription.id, {
      cancel_at_period_end: false,
      proration_behavior: 'create_prorations',
      items: [
        {
          id: subscription.items.data[0].id,
          price: process.env.STRIPE_YEARLY_PLAN_ID,
        },
      ],
    });
  }

  return {
    subscribeToMonthlyPlan,
    cancelMonthlySubscription,
    createCustomer,
    getCard,
    getPaymentMethod,
    updateCard,
    updateCustomerEmail,
    verifyEvent,
    getSubscriptionCurrentPeriodEnd,
    getSubscription,
    getAccountSubscriptions,
    getRunningSubscriptions,
    cancelPausedSubscriptions,
    isSubscriptionRunning,
    getCustomer,
    addTaxRate,
    createBillingPortalSession,
    updateCustomerFromMonthlyToYearly,
    listCustomerPaymentMethods,
    resumePausedSubscription,
  };
};

// Pure, so that it is also usable where no Stripe service is at hand
module.exports.getSubscriptionPeriodEnd = getSubscriptionPeriodEnd;
