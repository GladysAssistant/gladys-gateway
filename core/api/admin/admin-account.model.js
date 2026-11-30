const Joi = require('joi');
const Promise = require('bluebird');
const { NotFoundError, ForbiddenError, ValidationError, AlreadyExistError } = require('../../common/error');
const { normalizeEmail } = require('../../common/normalize-email');
const { getSubscriptionPeriodEnd } = require('../../service/stripe');
const { invalidateGoogleUsersCacheOfAccount } = require('../../common/google-users-cache');
const {
  adminListAccountsQuerySchema,
  adminUpdateAccountSchema,
  adminUpdateEmailSchema,
} = require('../../common/schema');

const uuidSchema = Joi.string().guid({ version: 'uuidv4' }).required();

// PostgreSQL error code for unique_violation
const UNIQUE_VIOLATION_ERROR_CODE = '23505';

// Fields of t_user an admin is allowed to see. Never the SRP verifier, the encrypted
// private keys, the two factor secret or the recovery code hashes.
const USER_PUBLIC_FIELDS = [
  'id',
  'email',
  'name',
  'role',
  'language',
  'email_confirmed',
  'two_factor_enabled',
  'gladys_user_id',
  'gladys_4_user_id',
  'account_id',
  'is_deleted',
  'created_at',
  'updated_at',
];

const ACCOUNT_PUBLIC_FIELDS = [
  'id',
  'name',
  'plan',
  'status',
  'is_internal',
  'current_period_end',
  'deletion_warning_sent_at',
  'has_payment_method',
  'payment_method_added_at',
  'stripe_customer_id',
  'stripe_subscription_id',
  'created_at',
  'updated_at',
];

function pick(row, fields) {
  return fields.reduce((result, field) => ({ ...result, [field]: row[field] }), {});
}

// "%" and "_" are wildcards in ILIKE, they must be escaped in the user search term
function toLikePattern(search) {
  return `%${search.replace(/[\\%_]/g, '\\$&')}%`;
}

module.exports = function AdminAccountModel(logger, db, redisClient, stripeService, mailService, enedisModel) {
  function validateId(id) {
    const { error } = uuidSchema.validate(id);
    if (error) {
      throw new NotFoundError();
    }
  }

  function validateEmail(objectName, body) {
    const { error, value } = adminUpdateEmailSchema.validate(
      { email: normalizeEmail(body && body.email) },
      { abortEarly: false },
    );
    if (error) {
      throw new ValidationError(objectName, error);
    }
    return value.email;
  }

  async function getAccountOrFail(accountId) {
    validateId(accountId);
    const account = await db.t_account.findOne({ id: accountId });
    if (account === null) {
      throw new NotFoundError('Account not found');
    }
    return account;
  }

  async function getUserOrFail(userId) {
    validateId(userId);
    const user = await db.t_user.findOne({ id: userId });
    if (user === null) {
      throw new NotFoundError('User not found');
    }
    return user;
  }

  /**
   * Paginated list of accounts. "search" matches the account email, the email of one of its
   * users (case insensitive, partial) or an exact account/user id. user_count only counts
   * active users (a revoked user is soft deleted: is_deleted = true).
   */
  async function listAccounts(query) {
    const { error, value } = adminListAccountsQuerySchema.validate(query, { stripUnknown: true, abortEarly: false });
    if (error) {
      throw new ValidationError('admin_list_accounts', error);
    }
    const search = value.search ? value.search : null;
    const likePattern = search ? toLikePattern(search) : null;
    const request = `
      SELECT
        a.id, a.name, a.plan, a.status, a.is_internal, a.current_period_end, a.has_payment_method,
        a.payment_method_added_at, a.created_at, a.updated_at,
        COUNT(u.id)::int AS user_count,
        COUNT(*) OVER()::int AS total_count
      FROM t_account a
      LEFT JOIN t_user u ON u.account_id = a.id AND u.is_deleted = false
      WHERE $1::text IS NULL
        OR a.name ILIKE $2
        OR a.id::text = $1
        OR EXISTS (
          SELECT 1 FROM t_user su
          WHERE su.account_id = a.id AND (su.email ILIKE $2 OR su.id::text = $1)
        )
      GROUP BY a.id
      ORDER BY a.created_at DESC
      LIMIT $3 OFFSET $4;
    `;
    const rows = await db.query(request, [search, likePattern, value.limit, value.offset]);
    const total = rows.length > 0 ? rows[0].total_count : 0;
    return {
      total,
      limit: value.limit,
      offset: value.offset,
      accounts: rows.map(({ total_count: totalCount, ...account }) => account),
    };
  }

  async function getStripeSummary(account) {
    if (!account.stripe_subscription_id) {
      return null;
    }
    try {
      const subscription = await stripeService.getSubscription(account.stripe_subscription_id);
      const periodEnd = getSubscriptionPeriodEnd(subscription);
      return {
        subscription_id: subscription.id,
        status: subscription.status,
        cancel_at_period_end: subscription.cancel_at_period_end,
        current_period_end: periodEnd ? new Date(periodEnd * 1000).toISOString() : null,
      };
    } catch (e) {
      // Stripe being down should not prevent the admin from seeing the account
      logger.warn(`Admin API: unable to fetch Stripe subscription of account ${account.id}`);
      logger.warn(e);
      return null;
    }
  }

  /**
   * Full view of an account. Revoked users are returned too, flagged with is_deleted = true,
   * so the admin sees the whole history of the account.
   */
  async function getAccount(accountId) {
    const account = await getAccountOrFail(accountId);
    const [users, instances, backups, usagePoints, stripe] = await Promise.all([
      db.t_user.find({ account_id: accountId }, { fields: USER_PUBLIC_FIELDS, order: [{ field: 'created_at' }] }),
      db.t_instance.find(
        { account_id: accountId },
        {
          fields: ['id', 'name', 'primary_instance', 'is_deleted', 'last_seen_at', 'created_at', 'updated_at'],
          order: [{ field: 'created_at' }],
        },
      ),
      db.t_backup.find(
        { account_id: accountId },
        {
          fields: ['id', 'size', 'status', 'created_at', 'updated_at'],
          order: [{ field: 'created_at', direction: 'desc' }],
          limit: 5,
        },
      ),
      db.t_enedis_usage_point.find({ account_id: accountId }, { fields: ['usage_point_id', 'created_at'] }),
      getStripeSummary(account),
    ]);
    const devicesByUser = await db.query(
      `
        SELECT user_id,
          COUNT(*) FILTER (WHERE revoked = false)::int AS active_count,
          MAX(last_seen) AS last_seen
        FROM t_device
        WHERE user_id = ANY($1::uuid[])
        GROUP BY user_id;
      `,
      [users.map((user) => user.id)],
    );
    const devicesByUserId = new Map(devicesByUser.map((row) => [row.user_id, row]));
    return {
      account: pick(account, ACCOUNT_PUBLIC_FIELDS),
      users: users.map((user) => {
        const devices = devicesByUserId.get(user.id);
        return {
          ...user,
          devices: {
            active_count: devices ? devices.active_count : 0,
            last_seen: devices ? devices.last_seen : null,
          },
        };
      }),
      instances,
      backups,
      enedis_usage_points: usagePoints,
      stripe,
    };
  }

  /**
   * Flags of an account. is_internal marks the accounts of the team (tests, demos): they are
   * not customers, so they are excluded from the paying users stats and never touched by
   * the retention policy.
   */
  async function updateAccount(accountId, body) {
    await getAccountOrFail(accountId);
    const { error, value } = adminUpdateAccountSchema.validate(body, { stripUnknown: true, abortEarly: false });
    if (error) {
      throw new ValidationError('admin_update_account', error);
    }
    const [updatedAccount] = await db.t_account.update({ id: accountId }, value, { fields: ACCOUNT_PUBLIC_FIELDS });
    return pick(updatedAccount, ACCOUNT_PUBLIC_FIELDS);
  }

  /**
   * Change the email of an account: the billing email stored as the account name, which is
   * also the address the Stripe webhooks write to and the key used to find the account back
   * when the customer subscribes again through Stripe Checkout. The email of the Stripe
   * customer (invoices, receipts) is changed first: when Stripe fails, nothing is changed.
   * The users of the account keep their own email, see updateUserEmail.
   */
  async function updateAccountEmail(accountId, body) {
    const account = await getAccountOrFail(accountId);
    const email = validateEmail('admin_update_account_email', body);
    // createAccountFromStripeSession looks the account up by email: two accounts sharing
    // one would make a new checkout re-link an arbitrary one of them
    const otherAccount = await db.t_account.findOne(
      { name: email, is_deleted: false, 'id <>': accountId },
      { fields: ['id'] },
    );
    if (otherAccount !== null) {
      throw new AlreadyExistError('account', email);
    }
    if (account.stripe_customer_id) {
      await stripeService.updateCustomerEmail(account.stripe_customer_id, email);
    }
    const [updatedAccount] = await db.t_account.update(
      { id: accountId },
      { name: email },
      { fields: ACCOUNT_PUBLIC_FIELDS },
    );
    logger.warn(`Admin API: email of account ${accountId} changed`);
    return pick(updatedAccount, ACCOUNT_PUBLIC_FIELDS);
  }

  /**
   * Change the email of a user who cannot do it from the dashboard. The admin vouches for the
   * new address, so it is marked as confirmed. The previous address is warned by email, and the
   * reset password links already sent to it stop working: it is no longer the recovery channel
   * of the account. Existing sessions are kept.
   * The SRP verifier is derived from the email AND the password on the client side: the user
   * cannot log in with the new address until the password is reset ("forgot password" with
   * the new address).
   */
  async function updateUserEmail(userId, body) {
    const user = await getUserOrFail(userId);
    if (user.is_deleted) {
      throw new NotFoundError('User not found');
    }
    const email = validateEmail('admin_update_user_email', body);
    const emailChanged = email !== user.email;
    // A confirmed email is unique among the active users (idx_unique_email)
    const otherUser = await db.t_user.findOne(
      { email, email_confirmed: true, is_deleted: false, 'id <>': userId },
      { fields: ['id'] },
    );
    if (otherUser !== null) {
      throw new AlreadyExistError('user', email);
    }
    let updatedUser;
    try {
      updatedUser = await db.withTransaction(async (tx) => {
        const [result] = await tx.t_user.update(
          { id: userId },
          { email, email_confirmed: true },
          { fields: USER_PUBLIC_FIELDS },
        );
        if (emailChanged) {
          await tx.t_reset_password.update(
            { user_id: userId, used: false, is_deleted: false },
            { is_deleted: true },
            { fields: ['id'] },
          );
        }
        return result;
      });
    } catch (e) {
      // another user confirmed this email in the meantime: the unique index catches the race
      if (e && e.code === UNIQUE_VIOLATION_ERROR_CODE) {
        throw new AlreadyExistError('user', email);
      }
      throw e;
    }
    logger.warn(`Admin API: email of user ${userId} changed`);
    if (emailChanged) {
      // The change is done: a mail provider failure must not turn it into an error
      try {
        await mailService.send({ email: user.email, language: user.language }, 'email_changed', { newEmail: email });
      } catch (e) {
        logger.warn(`Admin API: unable to warn the previous email address of user ${userId}`);
        logger.warn(e);
      }
    }
    return updatedUser;
  }

  /**
   * Disable the second factor of a user who lost access to his authenticator. The user will
   * be able to login with his password only and to configure a new second factor.
   * Existing sessions are kept.
   */
  async function resetTwoFactor(userId) {
    await getUserOrFail(userId);
    const [updatedUser] = await db.t_user.update(
      { id: userId },
      {
        two_factor_enabled: false,
        two_factor_secret: null,
        two_factor_recovery_codes: null,
      },
      { fields: USER_PUBLIC_FIELDS },
    );
    logger.warn(`Admin API: two factor authentication reset for user ${userId}`);
    return updatedUser;
  }

  /**
   * Delete one user of an account (an invited user for example) and everything attached to
   * him. The last active user of an account cannot be deleted this way (revoked users do not
   * count): the whole account must be deleted instead, so that backups, Stripe data and
   * Enedis data are cleaned as well.
   */
  async function deleteUser(userId) {
    const user = await getUserOrFail(userId);
    await db.withTransaction(async (tx) => {
      // Lock the account row so two concurrent deletions cannot both see "one other user"
      // and leave the account without any active user.
      await tx.query('SELECT id FROM t_account WHERE id = $1 FOR UPDATE', [user.account_id]);
      const otherActiveUsers = await tx.t_user.count({
        account_id: user.account_id,
        'id <>': userId,
        is_deleted: false,
      });
      if (Number(otherActiveUsers) === 0) {
        throw new ForbiddenError('Cannot delete the last user of an account, delete the account instead');
      }
      await tx.t_device.destroy({ user_id: userId });
      await tx.t_history.destroy({ user_id: userId });
      await tx.t_open_api_key.destroy({ user_id: userId });
      await tx.t_reset_password.destroy({ user_id: userId });
      await tx.t_user.destroy({ id: userId });
    });
    // the instances of the account stop reporting the Google Home of the user
    await invalidateGoogleUsersCacheOfAccount(logger, db, redisClient, user.account_id);
    logger.warn(`Admin API: user ${userId} of account ${user.account_id} deleted`);
  }

  /**
   * Enedis synchronization state of an account: for each usage point, the last syncs and
   * how much data is stored (and how recent it is).
   */
  async function getEnedisState(accountId) {
    await getAccountOrFail(accountId);
    const usagePoints = await db.t_enedis_usage_point.find(
      { account_id: accountId },
      { fields: ['usage_point_id', 'created_at'], order: [{ field: 'created_at' }] },
    );
    const enrichedUsagePoints = await Promise.map(
      usagePoints,
      async (usagePoint) => {
        const [syncs, [dailyConsumption], [consumptionLoadCurve]] = await Promise.all([
          db.t_enedis_sync.find(
            { usage_point_id: usagePoint.usage_point_id },
            { order: [{ field: 'created_at', direction: 'desc' }], limit: 10 },
          ),
          db.query(
            `SELECT COUNT(*)::int AS count, MAX(created_at) AS last_date
             FROM t_enedis_daily_consumption WHERE usage_point_id = $1;`,
            [usagePoint.usage_point_id],
          ),
          db.query(
            `SELECT COUNT(*)::int AS count, MAX(created_at) AS last_date
             FROM t_enedis_consumption_load_curve WHERE usage_point_id = $1;`,
            [usagePoint.usage_point_id],
          ),
        ]);
        return {
          ...usagePoint,
          syncs,
          daily_consumption: dailyConsumption,
          consumption_load_curve: consumptionLoadCurve,
        };
      },
      { concurrency: 3 },
    );
    return { usage_points: enrichedUsagePoints };
  }

  /**
   * Queue a full refresh of the Enedis data of an account. The job is keyed by user
   * (see core/enedis/enedis.js), the admin user of the account is used.
   */
  async function refreshEnedisData(accountId) {
    await getAccountOrFail(accountId);
    const users = await db.t_user.find(
      { account_id: accountId, is_deleted: false },
      { fields: ['id', 'role'], order: [{ field: 'created_at' }] },
    );
    if (users.length === 0) {
      throw new NotFoundError('This account has no user');
    }
    const user = users.find((u) => u.role === 'admin') || users[0];
    await enedisModel.refreshAlldata(user.id);
    logger.warn(`Admin API: Enedis full refresh queued for account ${accountId}`);
  }

  return {
    listAccounts,
    getAccount,
    updateAccount,
    updateAccountEmail,
    updateUserEmail,
    resetTwoFactor,
    deleteUser,
    getEnedisState,
    refreshEnedisData,
  };
};
