const Promise = require('bluebird');
const crypto = require('crypto');
const { S3Client, DeleteObjectCommand } = require('@aws-sdk/client-s3');
const path = require('path');
const randomBytes = Promise.promisify(require('crypto').randomBytes);
const { buildWelcomeScope } = require('../../common/billing-email-scope');
const { normalizeEmail } = require('../../common/normalize-email');
const { NotFoundError, ForbiddenError } = require('../../common/error');
const { invalidateGoogleUsersCacheOfAccount } = require('../../common/google-users-cache');

module.exports = function AdminModel(
  logger,
  db,
  redisClient,
  mailService,
  slackService,
  stripeService,
  telegramService,
) {
  const s3Client = new S3Client({
    forcePathStyle: false,
    endpoint: `https://${process.env.STORAGE_ENDPOINT}`,
    region: process.env.AWS_REGION,
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID,
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
    },
  });
  async function getAllAccounts() {
    const request = `
      SELECT t_account.*, COUNT(t_user.id) as user_count 
      FROM t_account
      LEFT JOIN t_user ON t_user.account_id = t_account.id
      GROUP BY t_account.id
      ORDER BY t_account.created_at DESC;
    `;

    return db.query(request);
  }

  async function resendConfirmationEmail(accountId, languageParam) {
    const account = await db.t_account.findOne({ id: accountId });

    // if account does not exist
    if (account === null) {
      throw new NotFoundError();
    }

    const email = normalizeEmail(account.name);
    const role = 'admin';
    const language = languageParam || account.language || 'en';

    // generate email confirmation token
    const token = (await randomBytes(64)).toString('hex');

    // we hash the token in DB so it's not possible to get the token if the DB is compromised in read-only
    // (due to SQL injection for example)
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');

    await db.t_invitation.insert({
      email,
      role,
      token_hash: tokenHash,
      account_id: account.id,
    });

    await mailService.send(
      { email, language },
      'welcome',
      buildWelcomeScope({
        confirmationUrlGladys4: `${process.env.GLADYS_PLUS_FRONTEND_URL}/signup-gateway?token=${encodeURI(token)}`,
        customer: { name: email },
        subscription: {},
        plan: account.plan || 'plus',
        language,
      }),
    );

    return account;
  }

  async function deleteAccount(accountId) {
    const account = await db.t_account.findOne({ id: accountId });
    if (account === null) {
      throw new NotFoundError('Account not found');
    }
    // An account that never subscribed has no Stripe data and can be deleted right away.
    // Otherwise Stripe decides, not the database: a subscription still running (active,
    // trialing or being collected) protects the account, a canceled one does not even if
    // Stripe still exposes the period the customer never paid for.
    if (account.stripe_subscription_id || account.stripe_customer_id) {
      logger.info(`Trying to delete customer ${account.stripe_customer_id}`);
      const subscriptions = await stripeService.getAccountSubscriptions(account);
      if (subscriptions.some(stripeService.isSubscriptionRunning)) {
        throw new ForbiddenError('Cannot delete an active customer');
      }
      // A trial that ended without a card leaves its subscription paused, with no end: the
      // customer can resume it from the Stripe customer portal, and pay for an account that no
      // longer exists, until it is canceled. It is canceled before the account is claimed:
      // resuming keeps the subscription id, so the claim below would not notice a customer who
      // paid in the meantime (a re-subscription through Checkout, which the claim does notice,
      // comes with a new subscription: the paused one is over either way). When Stripe fails,
      // nothing is changed and the next attempt cancels it, or finds it running and keeps the
      // account.
      const { running, paidMeanwhile } = await stripeService.cancelPausedSubscriptions(subscriptions);
      if (paidMeanwhile.length > 0) {
        // resumed and paid between its last read and its cancellation: the customer paid for a
        // subscription that is now canceled, the account is kept for them to be refunded
        telegramService.sendAlert(
          `⚠️ ${account.name} resumed the paused subscription ${paidMeanwhile.join(', ')} while it was ` +
            `being canceled for the deletion of the account. The account is kept: refund the customer.`,
        );
        throw new ForbiddenError('A paused subscription was paid while being canceled, not deleting');
      }
      if (running.length > 0) {
        throw new ForbiddenError('Cannot delete an active customer');
      }
    }
    // Claim the account before anything irreversible happens: a re-subscription through
    // Stripe Checkout that re-linked the account to a new subscription in the meantime
    // (see createAccountFromStripeSession) changes stripe_subscription_id and makes the
    // claim fail. Once claimed, the account is invisible to a re-subscription: the customer
    // gets a fresh account instead of one being wiped.
    const claimed = await db.query(
      `UPDATE t_account SET is_deleted = true
       WHERE id = $1 AND stripe_subscription_id IS NOT DISTINCT FROM $2
       RETURNING id;`,
      [accountId, account.stripe_subscription_id],
    );
    if (claimed.length === 0) {
      throw new ForbiddenError('Account was re-subscribed in the meantime, not deleting');
    }
    // Users are soft deleted right away: the unique index on t_user.email only covers non
    // deleted users, so a re-subscription landing during the (long) backup deletion below can
    // create its fresh account and confirm its user without waiting for the rows to be gone.
    await db.t_user.update({ account_id: accountId }, { is_deleted: true });
    const backups = await db.t_backup.find({ account_id: accountId });
    // deleting backups
    logger.info(`Deleting from Storage ${backups.length} backups.`);
    await Promise.map(
      backups,
      async (backup) => {
        try {
          const key = path.basename(backup.path);
          await s3Client.send(new DeleteObjectCommand({ Bucket: process.env.STORAGE_BUCKET, Key: key }));
        } catch (e) {
          logger.warn(`Fail to delete ${backup.path}`);
          logger.warn(e);
        }
      },
      { concurrency: 10 },
    );
    // getting all users
    const users = await db.t_user.find({ account_id: accountId });
    await Promise.mapSeries(users, async (user) => {
      await db.t_device.destroy({ user_id: user.id });
      await db.t_history.destroy({ user_id: user.id });
      await db.t_open_api_key.destroy({ user_id: user.id });
      await db.t_reset_password.destroy({ user_id: user.id });
      await db.t_user.destroy({ id: user.id });
    });
    // the instances of the account stop reporting to Google Home (before they are deleted)
    await invalidateGoogleUsersCacheOfAccount(logger, db, redisClient, accountId);
    // Getting enedis data
    const usagePoints = await db.t_enedis_usage_point.find({ account_id: accountId });
    await Promise.mapSeries(usagePoints, async (usagePoint) => {
      await db.t_enedis_daily_consumption.destroy({ usage_point_id: usagePoint.usage_point_id });
      await db.t_enedis_consumption_load_curve.destroy({ usage_point_id: usagePoint.usage_point_id });
      await db.t_enedis_sync.destroy({ usage_point_id: usagePoint.usage_point_id });
      await db.t_enedis_usage_point.destroy({ usage_point_id: usagePoint.usage_point_id });
    });
    // Delete rest
    await db.t_backup.destroy({ account_id: accountId });
    // AI usage references both the account and its instances (no cascade)
    await db.t_ai_usage.destroy({ account_id: accountId });
    await db.t_account_payment_activity.destroy({ account_id: accountId });
    await db.t_instance.destroy({ account_id: accountId });
    await db.t_invitation.destroy({ account_id: accountId });
    await db.t_account.destroy({ id: accountId });
  }

  return {
    resendConfirmationEmail,
    getAllAccounts,
    deleteAccount,
  };
};
