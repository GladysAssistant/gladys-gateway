const Promise = require('bluebird');
const crypto = require('crypto');
const randomBytes = Promise.promisify(require('crypto').randomBytes);
const { AlreadyExistError, ForbiddenError, NotFoundError, ValidationError } = require('../../common/error');
const { assertGladysUserNotLinked } = require('../../common/gladys-user-link');
const { invalidateGoogleUsersCacheOfUser } = require('../../common/google-users-cache');

const {
  buildPaymentFailedScope,
  buildSubscriptionWillRenewScope,
  buildTrialWillEndScope,
  buildWelcomeScope,
  extractFirstname,
  getInvoiceInterval,
  getRenewalDate,
  hasRecentPaymentFailedEmail,
  hasRecentRenewalReminderEmail,
  isSubscriptionTrialing,
  isWithinRenewalNoticeWindow,
} = require('../../common/billing-email-scope');
const { normalizeLanguage } = require('../../common/language');
const { normalizeEmail } = require('../../common/normalize-email');
const { instanceOfflineAlertSchema, gladysUserLinkSchema, resetUserTwoFactorSchema } = require('../../common/schema');
const TwoFactorVerifier = require('../../common/two-factor');
const { getSubscriptionPeriodEnd } = require('../../service/stripe');

const ONE_DAY_IN_SECONDS = 24 * 60 * 60;
const MAX_TRIAL_DAYS_FOR_EMAIL_LIST = 32;
const GLADYS_PLUS_TRIAL_LIST = 'gladysPlusTrial';

// Status stored on the account when a checkout session is completed. Stripe then holds the
// subscription either active or trialing, and the status in database must reflect it (see
// syncWithStripe in the admin API, which compares both). Anything else keeps the historical
// default: the webhooks correct it afterwards.
function getCheckoutAccountStatus(subscription) {
  return subscription.status === 'trialing' ? 'trialing' : 'active';
}

module.exports = function AccountModel(
  logger,
  db,
  redisClient,
  stripeService,
  mailService,
  telegramService,
  emailListService,
  openPanelService,
) {
  // The billing actions charge the payer (new subscription, yearly upgrade), end the
  // subscription at once or replace the card: like inviting or revoking users, they are
  // reserved to the admins of the account. A user removed from the account is refused too,
  // even with an access token issued before the removal.
  async function getAdminWithAccount(user) {
    const userWithAccount = await db.t_user.findOne(
      {
        id: user.id,
        is_deleted: false,
      },
      { fields: ['id', 'email', 'role', 'account_id'] },
    );

    if (userWithAccount === null || userWithAccount.role !== 'admin') {
      throw new ForbiddenError('You must be admin to perform this operation');
    }

    return userWithAccount;
  }

  async function getUsers(user) {
    // get the account_id of the currently connected user
    const userWithAccount = await db.t_user.findOne(
      {
        id: user.id,
      },
      { fields: ['id', 'account_id'] },
    );

    // get list of user with same account
    const users = await db.t_user.find(
      {
        account_id: userWithAccount.account_id,
        is_deleted: false,
      },
      { fields: ['id', 'name', 'profile_url', 'email', 'role', 'gladys_4_user_id', 'created_at'] },
    );

    // gladys_4_user_id: the Gladys user (on the instance) a user or an invitation is linked to,
    // so Gladys shows them on that user's card
    const usersNotAccepted = await db.t_invitation.find(
      {
        account_id: userWithAccount.account_id,
        revoked: false,
        is_deleted: false,
        accepted: false,
      },
      { fields: ['id', 'email', 'account_id', 'role', 'gladys_4_user_id', 'created_at'] },
    );

    const allUsers = [];

    users.forEach((userNotFromInvitation) => {
      const newUserNotFromInvitation = userNotFromInvitation;
      newUserNotFromInvitation.is_invitation = false;
      allUsers.push(newUserNotFromInvitation);
    });

    usersNotAccepted.forEach((userFromInvitation) => {
      const newUserFromInvitation = userFromInvitation;
      newUserFromInvitation.is_invitation = true;
      allUsers.push(newUserFromInvitation);
    });

    return allUsers;
  }

  // Subscribe user to the trial email list, but only for the standard 30-day trial.
  // Customers with longer trials (e.g. 6 months for the starter kit) must NOT be added.
  async function maybeSubscribeToTrialEmailList({ subscription, email, customer, language }) {
    if (!emailListService || !subscription.trial_start || !subscription.trial_end) {
      logger.warn(
        `maybeSubscribeToTrialEmailList: skipping (emailListService=${!!emailListService}, trial_start=${
          subscription.trial_start
        }, trial_end=${subscription.trial_end}, status=${subscription.status})`,
      );
      return;
    }
    const trialDurationDays = (subscription.trial_end - subscription.trial_start) / ONE_DAY_IN_SECONDS;
    if (trialDurationDays > 0 && trialDurationDays <= MAX_TRIAL_DAYS_FOR_EMAIL_LIST) {
      logger.info(`Subscribing user ${email} to trial email list for ${trialDurationDays} days`);
      telegramService.sendAlert(`Subscribing user ${email} to trial email list for ${trialDurationDays} days`);
      await emailListService.subscribe({
        email,
        firstname: extractFirstname(customer.name),
        list: GLADYS_PLUS_TRIAL_LIST,
        language,
      });
    } else {
      logger.info(`Not subscribing user ${email} to trial email list: trial duration is ${trialDurationDays} days`);
    }
  }

  // Remove from the trial email list only after the first paid invoice at trial end.
  // Do not rely on subscription trialing -> active: Stripe can mark the subscription active
  // before the first post-trial charge is confirmed (or when it later fails).
  async function maybeUnsubscribeFromTrialEmailListAfterFirstPayment({ invoice, account, email, language }) {
    if (!emailListService || !email) {
      return;
    }
    if (!invoice.amount_paid || invoice.amount_paid <= 0) {
      return;
    }
    if (!invoice.subscription || invoice.subscription !== account.stripe_subscription_id) {
      return;
    }

    const subscription = await stripeService.getSubscription(invoice.subscription);
    if (!subscription.trial_end) {
      return;
    }

    const periodStart = invoice.lines?.data?.[0]?.period?.start;
    if (!periodStart) {
      return;
    }

    const secondsAfterTrialEnd = periodStart - subscription.trial_end;
    if (secondsAfterTrialEnd < 0 || secondsAfterTrialEnd >= ONE_DAY_IN_SECONDS) {
      logger.info(
        `Not removing user ${email} from trial email list: invoice period start is ${secondsAfterTrialEnd}s after trial_end`,
      );
      return;
    }

    logger.info(`Removing user ${email} from trial email list after first successful payment`);
    telegramService.sendAlert(`Removing user ${email} from trial email list after first successful payment`);
    await emailListService.unsubscribe({
      email,
      list: GLADYS_PLUS_TRIAL_LIST,
      language,
    });
  }

  // A paused account that subscribes again keeps its paused subscription, which has no end: the
  // customer could still resume it from the Stripe customer portal and pay twice. It is canceled
  // (see stripeService.cancelPausedSubscriptions) without ever failing the new subscription the
  // customer just paid for: what cannot be done automatically is left to an alert.
  async function cancelPausedSubscriptionsAfterResubscription(previousAccount, email) {
    try {
      const subscriptions = await stripeService.getAccountSubscriptions(previousAccount);
      const { running, paidMeanwhile } = await stripeService.cancelPausedSubscriptions(subscriptions);
      if (running.length > 0 || paidMeanwhile.length > 0) {
        telegramService.sendAlert(
          `⚠️ ${email} subscribed again while resuming the previous paused subscription ` +
            `${[...running, ...paidMeanwhile].join(', ')}: the customer may pay twice, please investigate.`,
        );
      }
    } catch (e) {
      logger.warn(`Unable to cancel the paused subscriptions of ${email} after a re-subscription`);
      logger.warn(e);
      telegramService.sendAlert(
        `⚠️ ${email} subscribed again but the previous paused subscription could not be canceled: cancel it in Stripe.`,
      );
    }
  }

  /**
   * Records whether the Stripe customer of the account holds a payment method. The date of the
   * first one is kept, even once that payment method is removed: it says when, in the trial, the
   * customer decided to stay. It starts over when the account subscribes again.
   */
  async function recordPaymentMethodState(accountId, hasPaymentMethod, addedAt) {
    await db.query(
      `
        UPDATE t_account
        SET has_payment_method = $2,
          payment_method_added_at = CASE WHEN $2 THEN COALESCE(payment_method_added_at, $3) ELSE payment_method_added_at END
        WHERE id = $1;
      `,
      [accountId, hasPaymentMethod, addedAt],
    );
  }

  async function createAccountFromStripeSession(session) {
    logger.info(
      `createAccountFromStripeSession: received checkout.session.completed (customer=${session.customer}, subscription=${session.subscription}, locale=${session.locale})`,
    );

    if (!session.customer || !session.subscription) {
      logger.warn(
        'createAccountFromStripeSession: missing customer or subscription on session, throwing ValidationError',
      );
      throw new ValidationError('Customer and subscription are required');
    }

    const role = 'admin';
    const language = normalizeLanguage(session.locale, session.locale ? 'fr' : 'en');

    // we get subscription from stripe side
    logger.info(
      `createAccountFromStripeSession: fetching subscription ${session.subscription} and customer ${session.customer} from Stripe`,
    );
    const [subscription, customer] = await Promise.all([
      stripeService.getSubscription(session.subscription),
      stripeService.getCustomer(session.customer),
    ]);

    // we update the tax rate - Not needed anymore
    // await stripeService.addTaxRate(subscription.id);

    const email = normalizeEmail(customer.email);
    // A card collected by Checkout becomes the default payment method of the subscription; a
    // trial started without one has none
    const hasPaymentMethod = Boolean(subscription.default_payment_method);
    const stripeProductId = subscription?.items?.data[0]?.price?.product;
    const plan = stripeProductId === process.env.STRIPE_LITE_PLAN_PRODUCT_ID ? 'lite' : 'plus';

    logger.info(
      `createAccountFromStripeSession: resolved email=${email}, plan=${plan}, subscription.status=${subscription.status}`,
    );

    // we first test if an account already exist with this email
    // An account claimed by a deletion in progress (is_deleted) is not re-linked: the
    // customer gets a fresh account instead of one being wiped.
    const existingAccount = await db.t_account.findOne({ name: email, is_deleted: false });

    // An account already exists with this email: this is a re-subscription, not a new sign-up.
    if (existingAccount !== null) {
      logger.info(
        `createAccountFromStripeSession: existing account found for ${email} (id=${existingAccount.id}, status=${existingAccount.status}, current stripe_customer_id=${existingAccount.stripe_customer_id}, current stripe_subscription_id=${existingAccount.stripe_subscription_id})`,
      );

      // If the existing account already has an active/trialing subscription, do not touch
      // anything: this is either a duplicate checkout by a confused legitimate user, or an
      // attacker trying to hijack someone else's account email. Just alert via Telegram so
      // the situation can be investigated manually.
      if (existingAccount.status === 'active' || existingAccount.status === 'trialing') {
        logger.warn(
          `createAccountFromStripeSession: existing account for ${email} is ${existingAccount.status}, NOT re-linking. New Stripe subscription ${subscription.id} on customer ${customer.id} is left untouched. Manual review required.`,
        );
        telegramService.sendAlert(
          `⚠️ Customer ${email} re-subscribed (new sub ${subscription.id}) while already having ` +
            `an ${existingAccount.status} subscription. No automatic action taken — please investigate.`,
        );
        return existingAccount;
      }

      // Otherwise (canceled / past_due / unpaid / incomplete / etc.), re-link the new Stripe
      // subscription to the existing account so the user keeps their existing Gladys Plus
      // user, their backups, their instance, etc.
      logger.info(
        `createAccountFromStripeSession: re-linking account ${existingAccount.id} (was ${existingAccount.status}) to new Stripe customer ${customer.id} / subscription ${subscription.id}, plan=${plan}`,
      );
      // is_deleted is part of the predicate: a deletion claiming the account between the
      // lookup above and this update (see adminModel.deleteAccount) must win, the customer
      // then gets a brand new account below instead of one being wiped.
      const [updatedAccount] = await db.t_account.update(
        { id: existingAccount.id, is_deleted: false },
        {
          stripe_customer_id: customer.id,
          stripe_subscription_id: subscription.id,
          current_period_end: new Date(getSubscriptionPeriodEnd(subscription) * 1000),
          status: getCheckoutAccountStatus(subscription),
          plan,
          language,
          // the payment method of the previous subscription, and its date, are not this one's
          has_payment_method: hasPaymentMethod,
          payment_method_added_at: hasPaymentMethod ? new Date() : null,
        },
        {
          fields: ['id', 'name', 'current_period_end', 'status', 'plan'],
        },
      );
      if (updatedAccount) {
        logger.info(`createAccountFromStripeSession: account ${existingAccount.id} successfully re-linked`);

        // existingAccount still holds the Stripe customer and subscription from before the
        // re-link: the checkout usually comes with a new Stripe customer
        if (existingAccount.status === 'paused') {
          await cancelPausedSubscriptionsAfterResubscription(existingAccount, email);
        }

        logger.info(`createAccountFromStripeSession: sending welcome_back email to ${email} (lang=${language})`);
        await mailService.send({ email, language }, 'welcome_back', {
          loginUrl: process.env.GLADYS_PLUS_FRONTEND_URL,
          forgotPasswordUrl: `${process.env.GLADYS_PLUS_FRONTEND_URL}/forgot-password`,
        });

        telegramService.sendAlert(`Existing customer re-subscribed! Customer email = ${email}, language = ${language}`);

        await maybeSubscribeToTrialEmailList({ subscription, email, customer, language });

        return updatedAccount;
      }
      logger.warn(
        `createAccountFromStripeSession: account ${existingAccount.id} was claimed by a deletion in the meantime, creating a brand new account instead`,
      );
    } else {
      logger.info(`createAccountFromStripeSession: no existing account for ${email}, creating a brand new account`);
    }

    const newAccount = {
      name: email,
      stripe_customer_id: customer.id,
      stripe_subscription_id: subscription.id,
      current_period_end: new Date(getSubscriptionPeriodEnd(subscription) * 1000),
      status: getCheckoutAccountStatus(subscription),
      plan,
      // Kept for the emails sent while the account has no user yet (activation reminder)
      language,
      has_payment_method: hasPaymentMethod,
      payment_method_added_at: hasPaymentMethod ? new Date() : null,
    };

    const insertedAccount = await db.t_account.insert(newAccount);
    logger.info(`createAccountFromStripeSession: inserted new account id=${insertedAccount.id} for ${email}`);

    // generate email confirmation token
    const token = (await randomBytes(64)).toString('hex');

    // we hash the token in DB so it's not possible to get the token
    // if the DB is compromised in read-only
    // (due to SQL injection for example)
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');

    await db.t_invitation.insert({
      email,
      role,
      token_hash: tokenHash,
      account_id: insertedAccount.id,
    });
    logger.info(
      `createAccountFromStripeSession: invitation token created for ${email} (account ${insertedAccount.id})`,
    );

    logger.info(`createAccountFromStripeSession: sending welcome email to ${email} (lang=${language})`);
    await mailService.send(
      { email, language },
      'welcome',
      buildWelcomeScope({
        confirmationUrlGladys4: `${process.env.GLADYS_PLUS_FRONTEND_URL}/signup-gateway?token=${encodeURI(token)}`,
        customer,
        subscription,
        plan,
        language,
      }),
    );

    telegramService.sendAlert(`New customer ! Customer email = ${email}, language = ${language}`);

    await maybeSubscribeToTrialEmailList({ subscription, email, customer, language });

    return insertedAccount;
  }

  async function subscribeMonthlyPlan(user, sourceId) {
    // get the account_id of the currently connected user, who must be admin
    const userWithAccount = await getAdminWithAccount(user);

    // get the account to verify the user has not already subscribed
    const account = await db.t_account.findOne(
      {
        id: userWithAccount.account_id,
      },
      { fields: ['id', 'stripe_customer_id'] },
    );

    // account with stripe_customer_id already exist, don't make him subscribe again!
    if (account.stripe_customer_id) {
      throw new AlreadyExistError('Customer', account.id);
    }

    // create the customer on stripe side
    const customer = await stripeService.createCustomer(userWithAccount.email, sourceId);

    // contact stripe to save the subscription id
    let subscription = await stripeService.subscribeToMonthlyPlan(customer.id);

    // it means stripe is disabled
    // so we add to the account 100 years of life
    if (subscription === null) {
      subscription = {
        id: 'stripe-subcription-sample',
        current_period_end: new Date().getTime() + 100 * 365 * 24 * 60 * 60 * 1000,
      };
    }

    const toUpdate = {
      stripe_customer_id: customer.id,
      stripe_subscription_id: subscription.id,
      current_period_end: new Date(getSubscriptionPeriodEnd(subscription) * 1000),
    };
    // The updates of a subscription are only applied once it is linked to the account: the
    // first ones can reach the webhook before this write, its status is stored here
    if (subscription.status) {
      toUpdate.status = subscription.status;
    }

    const accountUpdated = await db.t_account.update(userWithAccount.account_id, toUpdate, {
      fields: ['id', 'current_period_end'],
    });

    return accountUpdated;
  }

  async function updateCard(user, sourceId) {
    // get the account_id of the currently connected user, who must be admin
    const userWithAccount = await getAdminWithAccount(user);

    // get the account
    const account = await db.t_account.findOne(
      {
        id: userWithAccount.account_id,
      },
      { fields: ['id', 'stripe_customer_id'] },
    );

    // update the customer on stripe side
    const customer = await stripeService.updateCard(account.stripe_customer_id, sourceId);

    return customer;
  }

  async function getCard(user) {
    // get the account_id of the currently connected user
    const userWithAccount = await db.t_user.findOne(
      {
        id: user.id,
      },
      { fields: ['id', 'email', 'account_id'] },
    );

    // get the account
    const account = await db.t_account.findOne(
      {
        id: userWithAccount.account_id,
      },
      { fields: ['id', 'stripe_customer_id', 'stripe_subscription_id'] },
    );

    // get card
    const [customerCard, subscription] = await Promise.all([
      stripeService.getCard(account.stripe_customer_id),
      stripeService.getSubscription(account.stripe_subscription_id),
    ]);

    // Report the payment method in the order Stripe charges a subscription
    // invoice: the subscription's own default first (where Stripe Checkout
    // stores what it collected, without touching the customer — card,
    // PayPal...), then the customer-level defaults.
    let card = null;
    if (subscription && subscription.default_payment_method) {
      card = await stripeService.getPaymentMethod(subscription.default_payment_method);
    }
    if (!card) {
      card = customerCard;
    }

    // we add subscription cancellation
    if (card && subscription) {
      if (subscription.canceled_at) {
        card.canceled_at = new Date(subscription.canceled_at * 1000);
      } else {
        card.canceled_at = null;
      }
      card.current_period_end = new Date(getSubscriptionPeriodEnd(subscription) * 1000);
    }

    return card;
  }

  async function cancelMonthlySubscription(user) {
    // get the account_id of the currently connected user, who must be admin
    const userWithAccount = await getAdminWithAccount(user);

    // get the account
    const account = await db.t_account.findOne(
      {
        id: userWithAccount.account_id,
      },
      { fields: ['id', 'stripe_customer_id', 'stripe_subscription_id'] },
    );

    return stripeService.cancelMonthlySubscription(account.stripe_subscription_id);
  }

  /**
   * @description Classify a Stripe subscription into a billing interval
   * (monthly / yearly) and a product tier (lite / plus).
   * @param {object} subscription - Stripe subscription object.
   * @returns {{ plan: 'monthly'|'yearly'|'unknown', product: 'lite'|'plus'|'unknown' }} Plan and product.
   */
  function getPlanAndProductFromSubscription(subscription) {
    const price = subscription?.items?.data[0]?.price;

    // Billing interval: known Plus price IDs first, then fallback on the
    // Stripe price interval so Lite prices and legacy prices are handled too.
    let plan = 'unknown';
    if (price?.id === process.env.STRIPE_MONTHLY_PLAN_ID) {
      plan = 'monthly';
    } else if (price?.id === process.env.STRIPE_YEARLY_PLAN_ID) {
      plan = 'yearly';
    } else if (price?.recurring?.interval === 'month') {
      plan = 'monthly';
    } else if (price?.recurring?.interval === 'year') {
      plan = 'yearly';
    }

    // Product tier (lite / plus), same logic as the Stripe webhook handler
    let product = 'unknown';
    if (price?.product) {
      product = price.product === process.env.STRIPE_LITE_PLAN_PRODUCT_ID ? 'lite' : 'plus';
    }

    if (plan === 'unknown' || product === 'unknown') {
      // Keep visibility on misconfigured / unexpected prices without breaking the dashboard
      logger.warn(
        `Unknown plan for subscription ${subscription?.id}: price_id = ${price?.id}, interval = ${price?.recurring?.interval}, product = ${price?.product}`,
      );
    }

    return { plan, product };
  }

  async function upgradeFromMonthlyToYearly(user) {
    // get the account_id of the currently connected user, who must be admin
    const userWithAccount = await getAdminWithAccount(user);

    // get the account
    const account = await db.t_account.findOne(
      {
        id: userWithAccount.account_id,
      },
      { fields: ['id', 'stripe_customer_id', 'stripe_subscription_id'] },
    );

    // Only Gladys Plus subscriptions can be upgraded: the yearly price is
    // the Plus yearly price, so a Lite customer must not be moved onto it.
    const subscription = await stripeService.getSubscription(account.stripe_subscription_id);
    const { product } = getPlanAndProductFromSubscription(subscription);
    if (product !== 'plus') {
      throw new ForbiddenError('Only Gladys Plus subscriptions can be upgraded to yearly');
    }

    telegramService.sendAlert(
      `💰 Customer upgrading from monthly to yearly. Customer email = ${userWithAccount.email}`,
    );

    return stripeService.updateCustomerFromMonthlyToYearly(account.stripe_subscription_id);
  }

  async function getUserCurrentPlan(user) {
    // get the account_id of the currently connected user
    const userWithAccount = await db.t_user.findOne(
      {
        id: user.id,
      },
      { fields: ['id', 'email', 'account_id'] },
    );

    // get the account
    const account = await db.t_account.findOne(
      {
        id: userWithAccount.account_id,
      },
      { fields: ['id', 'stripe_customer_id', 'stripe_subscription_id'] },
    );

    // Internal / tester accounts have no Stripe subscription: there is no plan to
    // look up, and calling Stripe with a null id throws (500 on the dashboard).
    if (!account.stripe_subscription_id) {
      logger.info(`getUserCurrentPlan: account ${account.id} has no stripe_subscription_id, returning unknown plan`);
      return { plan: 'unknown', product: 'unknown' };
    }

    const subscription = await stripeService.getSubscription(account.stripe_subscription_id);
    return getPlanAndProductFromSubscription(subscription);
  }

  async function subscribeAgainToMonthlySubscription(user) {
    // get the account_id of the currently connected user, who must be admin
    const userWithAccount = await getAdminWithAccount(user);

    // get the account
    const account = await db.t_account.findOne(
      {
        id: userWithAccount.account_id,
      },
      { fields: ['id', 'name', 'status', 'stripe_customer_id', 'stripe_subscription_id'] },
    );

    // A paused subscription has no end: the customer could still resume it from the Stripe
    // customer portal, next to the new one on the same customer, and pay twice. It is canceled
    // before the new one is created (see stripeService.cancelPausedSubscriptions).
    if (account.status === 'paused') {
      const subscriptions = await stripeService.getAccountSubscriptions(account);
      const { running, paidMeanwhile } = await stripeService.cancelPausedSubscriptions(subscriptions);
      if (paidMeanwhile.length > 0) {
        telegramService.sendAlert(
          `⚠️ ${account.name} resumed the paused subscription ${paidMeanwhile.join(', ')} while it was ` +
            `being canceled to subscribe again: refund the customer.`,
        );
      }
      if (running.length > 0 || paidMeanwhile.length > 0) {
        throw new ForbiddenError('The paused subscription was resumed in the meantime');
      }
    }

    // contact stripe to save the subscription id
    let subscription = await stripeService.subscribeToMonthlyPlan(account.stripe_customer_id);

    // it means stripe is disabled
    // so we add to the account 100 years of life
    if (subscription === null) {
      subscription = {
        id: 'stripe-subcription-sample',
        current_period_end: new Date().getTime() + 100 * 365 * 24 * 60 * 60 * 1000,
      };
    }

    const toUpdate = {
      stripe_subscription_id: subscription.id,
      current_period_end: new Date(getSubscriptionPeriodEnd(subscription) * 1000),
    };
    // The updates of a subscription are only applied once it is linked to the account: the
    // first ones can reach the webhook before this write, its status is stored here
    if (subscription.status) {
      toUpdate.status = subscription.status;
    }

    const accountUpdated = await db.t_account.update(userWithAccount.account_id, toUpdate, {
      fields: ['id', 'current_period_end'],
    });

    return accountUpdated;
  }

  // The status, end of access and plan of an account come from its Stripe subscription
  async function applySubscriptionToAccount(account, subscription) {
    const stripeProductId = subscription.items?.data[0]?.price?.product;
    const hasAccess = subscription.status === 'active' || subscription.status === 'trialing';
    // Without access, the end of access is kept when it is already in the past, like in
    // customer.subscription.deleted: the retention policy counts from it, and an event received
    // later (a replay, an edit of the subscription in the dashboard) must not push it back.
    const now = new Date();
    const accessEndedAt =
      account.current_period_end && new Date(account.current_period_end) < now ? account.current_period_end : now;
    // Update status. The subscription id is part of the predicate: a re-subscription
    // re-linking the account to a new subscription between the lookup of the account and this
    // update must win.
    const updatedAccounts = await db.t_account.update(
      { id: account.id, stripe_subscription_id: subscription.id },
      {
        status: subscription.status,
        current_period_end: hasAccess ? new Date(getSubscriptionPeriodEnd(subscription) * 1000) : accessEndedAt,
        plan: stripeProductId === process.env.STRIPE_LITE_PLAN_PRODUCT_ID ? 'lite' : 'plus',
      },
      {
        fields: ['id'],
      },
    );
    if (updatedAccounts.length === 0) {
      logger.warn(`Stripe Webhook : account ${account.id} was re-linked in the meantime, ignoring update.`);
    }
  }

  // A trial that ends without a payment method pauses the subscription, and Stripe never resumes
  // it by itself when the customer adds a card afterwards (in the customer portal, from the
  // "Gladys Plus suspended" notice): it is resumed here, charging that card. Never fails the
  // webhook: Stripe would replay the event for days, what cannot be done is left to an alert.
  async function resumeSubscriptionPausedWithoutPaymentMethod(account, paymentMethodId, email, eventId) {
    if (!account.stripe_subscription_id) {
      return;
    }
    let result;
    try {
      result = await stripeService.resumePausedSubscription(account.stripe_subscription_id, paymentMethodId, eventId);
    } catch (e) {
      if (e.type === 'StripeCardError') {
        // invoice.payment_failed follows, with its email to the customer
        logger.info(
          `Stripe Webhook : the card added by ${email} to resume ${account.stripe_subscription_id} was declined`,
        );
        return;
      }
      logger.warn(`Stripe Webhook : unable to resume the paused subscription ${account.stripe_subscription_id}`);
      logger.warn(e);
      telegramService.sendAlert(
        `⚠️ ${email} added a payment method, but the paused subscription ${account.stripe_subscription_id} ` +
          `could not be resumed: resume it in Stripe.`,
      );
      return;
    }
    if (result.outcome === 'other_subscription_running') {
      telegramService.sendAlert(
        `⚠️ ${email} added a payment method while another subscription of the customer is running: ` +
          `the paused subscription ${account.stripe_subscription_id} was not resumed, please check.`,
      );
      return;
    }
    if (result.outcome !== 'resumed') {
      return;
    }
    // customer.subscription.resumed follows, but the access comes back now when the card was charged
    await applySubscriptionToAccount(account, result.subscription);
    if (result.subscription.status === 'active') {
      telegramService.sendAlert(
        `Paused customer added a payment method, subscription resumed! Customer email = ${email}`,
      );
    } else {
      logger.info(
        `Stripe Webhook : ${account.stripe_subscription_id} of ${email} not paid on resume (status ${result.subscription.status})`,
      );
    }
  }

  async function stripeEvent(body, signature) {
    const event = stripeService.verifyEvent(body, signature);

    let account;
    let usersInAccount;
    let email;
    let language = 'fr'; // default language is in fr

    if (event.data && event.data.object && event.data.object.customer && event.type !== 'checkout.session.completed') {
      // we get the account linked to the customer
      account = await db.t_account.findOne({
        stripe_customer_id: event.data.object.customer,
      });
      if (!account) {
        logger.warn(`Stripe Webhook : Account with stripe customer "${event.data.object.customer}" not found.`);
        return Promise.resolve();
      }
      email = account.name;
      // we get the users in this account
      usersInAccount = await db.t_user.find(
        {
          account_id: account.id,
          is_deleted: false,
        },
        {
          fields: ['id', 'language'],
        },
      );
      if (usersInAccount.length > 0) {
        // eslint-disable-next-line prefer-destructuring
        language = usersInAccount[0].language;
      } else {
        language = 'fr';
      }
    }

    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object;
        await openPanelService.trackRevenueFromCheckoutSession(session);
        await createAccountFromStripeSession(session);
        break;
      }
      case 'charge.succeeded': {
        // A charge without a customer (one-shot payment, Payment Link, guest checkout)
        // is not linked to any Gladys Plus account: nothing to update here.
        if (!account) {
          logger.warn(
            `Stripe Webhook : charge.succeeded "${event.data.object.id}" received without a known account, ignoring.`,
          );
          break;
        }

        // get currentPeriodEnd threw the API
        const currentPeriodEnd = await stripeService.getSubscriptionCurrentPeriodEnd(account.stripe_subscription_id);

        // update current_period_end in DB
        await db.t_account.update(
          account.id,
          {
            current_period_end: new Date(currentPeriodEnd * 1000),
          },
          {
            fields: ['id', 'current_period_end'],
          },
        );

        break;
      }

      case 'customer.subscription.trial_will_end': {
        if (language && email) {
          const customer = await stripeService.getCustomer(event.data.object.customer);
          const trialWillEndScope = buildTrialWillEndScope({
            subscription: event.data.object,
            customer,
            language,
            account,
          });
          await mailService.send({ email, language }, 'trial_will_end', trialWillEndScope);
        }

        telegramService.sendAlert(`Trial will end! Customer email = ${email}, language = ${language}`);

        break;
      }

      // A trial that ends without a card pauses the subscription, which cuts the access, and
      // the card added afterwards resumes it (see payment_method.attached): Stripe announces
      // both with customer.subscription.paused or customer.subscription.resumed, and with
      // customer.subscription.updated.
      case 'customer.subscription.updated':
      case 'customer.subscription.paused':
      case 'customer.subscription.resumed': {
        // Only the subscription linked to the account drives its status, like in
        // customer.subscription.deleted below. Otherwise, the end of another subscription of
        // the customer (ignored there) is never applied, while its updates are: canceling
        // the linked subscription and scheduling the cancellation of another one would set
        // the account back to active for good.
        if (event.data.object.id !== account.stripe_subscription_id) {
          logger.warn(
            `Stripe Webhook : subscription "${event.data.object.id}" ${event.type} but account ${account.id} is linked to "${account.stripe_subscription_id}", ignoring.`,
          );
          break;
        }
        // Stripe does not guarantee the order of the events, and each one carries the
        // subscription as it was when sent: it is read again, so that a late event never brings
        // back a past state. A late "paused" would lock out a customer who has paid since, and a
        // late "trialing" would give the access back to a paused account, for good since a
        // paused subscription sends no further event.
        const subscription = await stripeService.getSubscription(event.data.object.id);
        await applySubscriptionToAccount(account, subscription);
        break;
      }

      // A payment method saved on the customer, in the Stripe customer portal for example: the
      // trials about to convert are the ones with a payment method. A subscription paused at the
      // end of a trial without one is resumed with it.
      // Both payment method events read the payment methods of the customer again rather than
      // trusting the event: Stripe does not guarantee their order. A detach handled right while a
      // new card is attached can still leave the flag behind, until the next sync-stripe.
      case 'payment_method.attached': {
        const paymentMethod = event.data.object;
        const paymentMethods = await stripeService.listCustomerPaymentMethods(paymentMethod.customer);
        // the time of the attachment: the payment method may have been created before
        const addedAt = event.created ? new Date(event.created * 1000) : new Date();
        await recordPaymentMethodState(account.id, paymentMethods.length > 0, addedAt);
        if (paymentMethods.some((attached) => attached.id === paymentMethod.id)) {
          await resumeSubscriptionPausedWithoutPaymentMethod(account, paymentMethod.id, email, event.id);
        }
        break;
      }

      // Once detached, the payment method no longer has a customer: Stripe gives the one it had
      // in previous_attributes. The customer may still hold other payment methods. A customer
      // deleted on Stripe holds none.
      case 'payment_method.detached': {
        const customerId = event.data.previous_attributes && event.data.previous_attributes.customer;
        const detachedFromAccount = customerId ? await db.t_account.findOne({ stripe_customer_id: customerId }) : null;
        if (!detachedFromAccount) {
          logger.warn(`Stripe Webhook : payment method detached from unknown customer "${customerId}", ignoring.`);
          break;
        }
        const paymentMethods = await stripeService.listCustomerPaymentMethods(customerId);
        await recordPaymentMethodState(detachedFromAccount.id, paymentMethods.length > 0, null);
        break;
      }

      case 'invoice.payment_succeeded': {
        const invoicePaymentSucceededActivity = {
          stripe_event: event.type,
          account_id: account.id,
          hosted_invoice_url: event.data.object.hosted_invoice_url,
          invoice_pdf: event.data.object.invoice_pdf,
          amount_paid: event.data.object.amount_paid,
          closed: event.data.object.closed,
          currency: event.data.object.currency,
          params: event,
        };

        await db.t_account_payment_activity.insert(invoicePaymentSucceededActivity);

        await maybeUnsubscribeFromTrialEmailListAfterFirstPayment({
          invoice: event.data.object,
          account,
          email,
          language,
        });
        break;
      }

      case 'invoice.upcoming': {
        const invoice = event.data.object;

        // Article L. 215-1 of the French consumer code: for a subscription with
        // tacit renewal, the customer must be told they may decide not to renew,
        // between three months and one month before the term. That window can
        // only exist on a yearly subscription — a monthly one is cancellable at
        // any time in one click, and a reminder every month would be spam.
        let interval = getInvoiceInterval(invoice);
        const subscriptionId = invoice.subscription || account.stripe_subscription_id;
        let subscription = null;

        // Fetched as soon as this could be a yearly renewal: the subscription
        // carries both the interval, when the invoice does not, and the trial
        // state, which `account.status` cannot be trusted for (accounts created
        // before the checkout stored the trial status are `active` in database
        // even while Stripe still has them trialing).
        if ((!interval || interval === 'year') && subscriptionId) {
          subscription = await stripeService.getSubscription(subscriptionId);
          interval = interval || subscription?.items?.data?.[0]?.price?.recurring?.interval || null;
        }

        if (interval !== 'year') {
          break;
        }

        // The first charge at the end of a trial is not a tacit renewal.
        if (isSubscriptionTrialing(subscription)) {
          break;
        }

        // An event arriving too close to the renewal cannot be the legal notice.
        // Better to send nothing and leave the gap visible than to record a
        // reminder that does not satisfy L. 215-1.
        if (!isWithinRenewalNoticeWindow(getRenewalDate(invoice))) {
          logger.warn(
            `Stripe Webhook: invoice.upcoming received outside the renewal notice window for account ${account.id}. ` +
              `Raise "Upcoming renewal events" in the Stripe dashboard to at least 30 days.`,
          );
          break;
        }

        // Stripe retries webhooks, and the reminder must go out once per renewal.
        const alreadyReminded = await hasRecentRenewalReminderEmail(db, account.id);

        if (language && email && !alreadyReminded) {
          const customer = await stripeService.getCustomer(invoice.customer);
          const subscriptionWillRenewScope = buildSubscriptionWillRenewScope({
            invoice,
            customer,
            language,
            account,
          });
          await mailService.send({ email, language }, 'subscription_will_renew', subscriptionWillRenewScope);

          // Written only once the email actually went out: this row is what
          // proves the notice was given, and what suppresses the next retry. A
          // failed send throws before this point, so Stripe retries and the
          // reminder is sent again rather than being silently skipped.
          await db.t_account_payment_activity.insert({
            stripe_event: event.type,
            account_id: account.id,
            hosted_invoice_url: invoice.hosted_invoice_url,
            invoice_pdf: invoice.invoice_pdf,
            amount_paid: invoice.amount_paid,
            closed: invoice.closed,
            currency: invoice.currency,
            params: event,
          });
        }

        break;
      }

      case 'invoice.payment_failed': {
        const activity = {
          stripe_event: event.type,
          account_id: account.id,
          hosted_invoice_url: event.data.object.hosted_invoice_url,
          invoice_pdf: event.data.object.invoice_pdf,
          amount_paid: event.data.object.amount_paid,
          closed: event.data.object.closed,
          currency: event.data.object.currency,
          params: event,
        };

        const shouldSendPaymentFailedEmail = !(await hasRecentPaymentFailedEmail(db, account.id));

        await db.t_account_payment_activity.insert(activity);

        if (language && email && shouldSendPaymentFailedEmail) {
          const customer = await stripeService.getCustomer(event.data.object.customer);
          const paymentFailedScope = buildPaymentFailedScope({
            invoice: event.data.object,
            customer,
            language,
            account,
          });
          await mailService.send({ email, language }, 'payment_failed', paymentFailedScope);
        }

        telegramService.sendAlert(`Payment failed! Customer email = ${email}, language = ${language}`);

        break;
      }

      case 'customer.subscription.deleted': {
        // The subscription is over, either canceled by the user (at the end of the paid
        // period) or by Stripe at the end of the dunning of an unpaid invoice. In the second
        // case no `customer.subscription.updated` follows: without this update the account
        // would stay `past_due` forever. The end of access is kept when it is already in the
        // past (set when the subscription became past_due), otherwise access stops now.
        if (event.data.object.id !== account.stripe_subscription_id) {
          // an older subscription of the same customer: the account moved on to another one
          logger.warn(
            `Stripe Webhook : subscription "${event.data.object.id}" deleted but account ${account.id} is linked to "${account.stripe_subscription_id}", ignoring.`,
          );
          break;
        }
        const now = new Date();
        const accessEndedAt =
          account.current_period_end && new Date(account.current_period_end) < now ? account.current_period_end : now;
        // The subscription id is part of the predicate: a re-subscription re-linking the
        // account to a new subscription between the lookup above and this update must win.
        const updatedAccounts = await db.t_account.update(
          { id: account.id, stripe_subscription_id: event.data.object.id },
          {
            status: 'canceled',
            current_period_end: accessEndedAt,
          },
          {
            fields: ['id'],
          },
        );
        if (updatedAccounts.length === 0) {
          logger.warn(`Stripe Webhook : account ${account.id} was re-linked in the meantime, ignoring deletion.`);
          break;
        }
        telegramService.sendAlert(`Subscription canceled! Customer email = ${email}, language = ${language}`);
        break;
      }

      default:
        break;
    }

    return Promise.resolve();
  }

  // Link a user of the account to a Gladys user of the instance (or unlink them with
  // null), as an admin: the user then controls that Gladys user through Gladys Plus
  async function updateUserGladysUser(user, userIdToUpdate, body) {
    const { error, value } = gladysUserLinkSchema.validate(body, {
      stripUnknown: true,
      abortEarly: false,
    });

    if (error) {
      throw new ValidationError('user', error);
    }

    const userWithAccount = await getAdminWithAccount(user);

    const userToUpdate = await db.t_user.findOne(
      {
        id: userIdToUpdate,
        account_id: userWithAccount.account_id,
        is_deleted: false,
      },
      { fields: ['id'] },
    );

    if (userToUpdate === null) {
      throw new NotFoundError();
    }

    return db.withTransaction(async (tx) => {
      if (value.gladys_4_user_id !== null) {
        await assertGladysUserNotLinked(tx, userWithAccount.account_id, value.gladys_4_user_id, {
          ignoreUserId: userToUpdate.id,
        });
      }

      const updatedUser = await tx.t_user.update(userToUpdate.id, {
        gladys_4_user_id: value.gladys_4_user_id,
      });

      return {
        id: updatedUser.id,
        gladys_4_user_id: updatedUser.gladys_4_user_id,
      };
    });
  }

  // Reset the second factor of a user of the account who lost their authenticator and
  // their recovery codes, as an admin of the account. The TOTP secret and the recovery
  // codes are erased: the user signs in with their password and sets up a new
  // authenticator at their next login. Their encryption keys do not change, so the
  // instance keeps accepting them. The admin confirms with their OWN current code (an
  // access token alone must not be enough to weaken another user's account), never for
  // themselves (recovery codes or the support), and the user is told by email.
  async function resetUserTwoFactor(user, userIdToReset, body) {
    const { error, value } = resetUserTwoFactorSchema.validate(body, {
      stripUnknown: true,
      abortEarly: false,
    });

    if (error) {
      throw new ValidationError('user', error);
    }

    const admin = await db.t_user.findOne(
      {
        id: user.id,
        is_deleted: false,
      },
      { fields: ['id', 'name', 'email', 'role', 'account_id', 'two_factor_enabled', 'two_factor_secret'] },
    );

    if (admin === null || admin.role !== 'admin') {
      throw new ForbiddenError('You must be admin to perform this operation');
    }

    if (userIdToReset === admin.id) {
      throw new ForbiddenError('You cannot reset your own two factor authentication');
    }

    const userToReset = await db.t_user.findOne(
      {
        id: userIdToReset,
        account_id: admin.account_id,
        is_deleted: false,
      },
      { fields: ['id', 'name', 'email', 'language', 'two_factor_enabled'] },
    );

    if (userToReset === null) {
      throw new NotFoundError();
    }

    const { verifyCurrentTwoFactor, clearTwoFactorResetRequest } = TwoFactorVerifier(logger, redisClient);
    await verifyCurrentTwoFactor(admin, value.two_factor_code, 'reset the two factor authentication of a user');

    await db.t_user.update(userToReset.id, {
      two_factor_enabled: false,
      two_factor_secret: null,
      two_factor_recovery_codes: null,
    });
    // a reset link the user asked for by email meanwhile must not fire on the new app
    await clearTwoFactorResetRequest(userToReset.id);

    logger.warn(`Two factor authentication of user ${userToReset.id} reset by admin ${admin.id}`);
    telegramService.sendAlert(
      `User ${admin.email} (${admin.name}) reset the two factor authentication of ${userToReset.email}.`,
    );

    await mailService.send({ email: userToReset.email, language: userToReset.language }, 'two_factor_reset', {
      firstname: userToReset.name,
      adminName: admin.name,
      loginUrl: process.env.GLADYS_PLUS_FRONTEND_URL,
    });

    return {
      id: userToReset.id,
      two_factor_enabled: false,
    };
  }

  async function revokeUser(user, userIdToRevoke) {
    // get the account_id of the currently connected user, who must be admin: an admin removed
    // from the account cannot revoke the others with an access token issued before the removal
    const userWithAccount = await getAdminWithAccount(user);

    if (userIdToRevoke === user.id) {
      throw new ForbiddenError('You cannot remove yourself from an account');
    }

    const userToRevoke = await db.t_user.findOne(
      {
        id: userIdToRevoke,
        account_id: userWithAccount.account_id,
        is_deleted: false,
      },
      { fields: ['id', 'role', 'account_id'] },
    );

    if (userToRevoke === null) {
      throw new NotFoundError();
    }

    const revokedUser = await db.withTransaction(async (tx) => {
      // deleting user
      const deletedUser = await tx.t_user.update(userToRevoke.id, {
        is_deleted: true,
      });

      // disonnect all connected devices
      await tx.t_device.update(
        {
          user_id: userToRevoke.id,
          revoked: false,
        },
        {
          revoked: true,
        },
      );

      // An Open API key reaches the instance of the account (MCP, device states, events...)
      // without any device session: they are revoked with the user. Nobody else can revoke
      // them, they are only listed to their owner.
      await tx.t_open_api_key.update(
        {
          user_id: userToRevoke.id,
          revoked: false,
        },
        {
          revoked: true,
        },
      );

      // The portal key opens the Stripe customer portal without any other authentication,
      // the revoked user may know it: a new one is generated (the links to the portal in the
      // billing emails already sent stop working)
      await tx.t_account.update(userWithAccount.account_id, {
        stripe_portal_key: crypto.randomUUID(),
      });

      return deletedUser;
    });
    // the Google Home session of the user is revoked too: the instances stop reporting it
    await invalidateGoogleUsersCacheOfUser(logger, db, redisClient, userToRevoke.id);
    return revokedUser;
  }

  /**
   * Instance watchdog of the account: the admins of the account receive an email when its
   * Gladys has been unreachable for longer than the delay (see instance-watchdog.model.js).
   * Only an admin can change it, everyone reads it on GET /users/me.
   */
  async function updateInstanceOfflineAlert(user, body) {
    const { error, value } = instanceOfflineAlertSchema.validate(body || {}, { stripUnknown: true, abortEarly: false });
    if (error) {
      throw new ValidationError('instance_offline_alert', error);
    }
    const userWithAccount = await db.t_user.findOne(
      { id: user.id, is_deleted: false },
      { fields: ['id', 'role', 'account_id'] },
    );
    if (userWithAccount === null) {
      throw new NotFoundError('User not found');
    }
    if (userWithAccount.role !== 'admin') {
      throw new ForbiddenError('You must be admin to perform this operation');
    }
    const values = {};
    if (value.enabled !== undefined) {
      values.instance_offline_alert_enabled = value.enabled;
    }
    if (value.delay_in_minutes !== undefined) {
      values.instance_offline_alert_delay_in_minutes = value.delay_in_minutes;
    }
    const [account] = await db.t_account.update({ id: userWithAccount.account_id }, values, {
      fields: ['instance_offline_alert_enabled', 'instance_offline_alert_delay_in_minutes'],
    });
    return {
      enabled: account.instance_offline_alert_enabled,
      delay_in_minutes: account.instance_offline_alert_delay_in_minutes,
    };
  }

  async function getInvoices(user) {
    // get the account_id of the currently connected user
    const userWithAccount = await db.t_user.findOne(
      {
        id: user.id,
      },
      { fields: ['id', 'email', 'account_id'] },
    );

    // get the invoices
    const invoices = await db.t_account_payment_activity.find(
      {
        account_id: userWithAccount.account_id,
        stripe_event: 'invoice.payment_succeeded',
      },
      {
        fields: ['id', 'hosted_invoice_url', 'invoice_pdf', 'amount_paid', 'created_at'],
        order: [
          {
            field: 'created_at',
            direction: 'desc',
          },
        ],
      },
    );

    return invoices;
  }

  async function createBillingPortalSession(stripePortalKey, geo) {
    const account = await db.t_account.findOne({
      stripe_portal_key: stripePortalKey,
    });
    if (account === null) {
      throw new NotFoundError('Account not found');
    }
    telegramService.sendAlert(`Customer opening billing portal, email = ${account.name}, country = ${geo?.country}`);
    return stripeService.createBillingPortalSession(account.stripe_customer_id);
  }

  async function getAllAccounts() {
    const accounts = await db.t_account.find({}, { field: ['id', 'name', 'created_at'] });
    return accounts;
  }

  return {
    getUsers,
    updateCard,
    updateUserGladysUser,
    resetUserTwoFactor,
    revokeUser,
    updateInstanceOfflineAlert,
    subscribeMonthlyPlan,
    cancelMonthlySubscription,
    subscribeAgainToMonthlySubscription,
    stripeEvent,
    getCard,
    getInvoices,
    createBillingPortalSession,
    getAllAccounts,
    upgradeFromMonthlyToYearly,
    getUserCurrentPlan,
  };
};
