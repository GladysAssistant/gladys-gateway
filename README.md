# Gladys Gateway

## Context

The Gladys Gateway is an end-to-end encrypted gateway between your local Gladys installation (your Raspberry Pi at home for example), and your browser on the internet.

When you are away from home, it becomes easier with the Gladys Gateway to control your home without having to open any ports on your internet box.

## How to use the Gladys Gateway?

To subscribe to Gladys Plus:

- [French users](https://gladysassistant.com/fr/plus/)
- [International users](https://gladysassistant.com/plus/)

This service is paid as I need to pay for the servers and infrastructure.

Thanks to everyone who supports this project 🙏

## Why this repository is open-source?

This repository is open-source so the community can audit the code.

There is no need to run this repo yourself, as if you want to access Gladys remotely without using Gladys Plus, you can just setup a VPN to your home network.

## Release process

Docker images are only published from a Git tag, so a release can be rolled back by deploying the previous `vX.Y.Z` image. Everything happens in the GitHub interface:

1. Open the [Prepare release](../../actions/workflows/prepare-release.yml) workflow, click **Run workflow** on `master` and pick the bump type (`patch`, `minor` or `major`). It bumps the version in `package.json` on a `release/vX.Y.Z` branch and links to the pull request to open.
2. Open and merge the release pull request once the checks are green.
3. On merge, the **Create release tag** workflow tags `vX.Y.Z` on `master` and starts the **Release Docker image** workflow, which builds and pushes `gladysassistant/gladys-gateway-server:vX.Y.Z` and `latest` to Docker Hub.

Merging a regular pull request to `master` no longer publishes an image.

## Allowed hosts

`ALLOWED_HOSTS` (optional) is a comma-separated list of the host names the API answers, e.g. `api.gladysgateway.com`. A request whose `Host` header is not in the list (port and trailing dot ignored, case insensitive) is answered `421 Misdirected Request` with an empty body, and a socket.io handshake is refused. The load balancer forwards any `Host`, so this keeps internet scanners hitting the API with random domains out of the logs and Sentry. When the variable is unset or empty, the filter is disabled (local development, tests). `/ping` is always allowed, whatever the `Host`: the load balancer health check calls it.

## Websocket relay

A message from a user (dashboard, Open API, Google Home, Alexa) is relayed to the socket of the instance on the same node when it is connected there, without any round-trip to Redis (with an instance connected twice to that node, to its last connection). Otherwise the other nodes of the cluster are asked once: only the node holding the last connection of the instance (recorded in Redis when it authenticates) relays it, so a command never runs twice. The same-node shortcut does not look at that record: with several nodes, a user on the node still holding a dead connection of the instance (until its ping timeout) is answered by that connection's disconnection, not by the live connection on another node.

An instance that never acknowledges a message is answered with a `504 GATEWAY_TIMEOUT` after `INSTANCE_MESSAGE_TIMEOUT_IN_MS` (5 minutes by default, some dashboard calls are long, like a Zigbee2mqtt setup) or `INSTANCE_OPEN_API_MESSAGE_TIMEOUT_IN_MS` for the Open API, Google Home and Alexa messages (30 seconds by default). An instance that disconnects before answering is answered `404 NO_INSTANCE_FOUND` at once, and an answer that cannot be sent on (too deeply nested to be encoded again) `502 BAD_GATEWAY`. Across nodes, the `requestsTimeout` of the Redis adapter (15 seconds) caps both timeouts, on the relaying node too: a command the caller retries after such a timeout may still be running on the instance.

## Admin API

The routes under `/admin/api/` are used to administrate Gladys Plus accounts (list and inspect accounts, change the email of an account or a user, reset the two factor authentication of a user, delete a user or an account, check the Enedis synchronization, publish Gladys versions). They are documented with apidoc (`npm run apidoc`, group "Admin API").

Two ways to authenticate:

- **API key** (scripts, CI, AI agents): header `X-Admin-Api-Key` holding the value of `ADMIN_API_AUTHORIZATION_TOKEN` (64 characters minimum). Wrong keys are rate limited per IP (5 failures per 24 hours).
- **Super admin session** (admin UI): a regular Gladys Plus access token (`Authorization: Bearer <jwt>`, `dashboard:write` scope) of the user whose id is `SUPER_ADMIN_USER_ID`.

`POST /admin/api/gladys/versions` also accepts the restricted key `GLADYS_VERSION_API_KEY` (optional, 64 characters minimum), which is the only key the Gladys release workflow needs. It cannot be used on any other route. Example step to publish a version from a GitHub Action:

```yaml
- name: Publish the version to Gladys Plus
  run: |
    status=$(curl -s -o response.json -w "%{http_code}" -X POST "https://<gateway-url>/admin/api/gladys/versions" \
      -H "Content-Type: application/json" \
      -H "X-Admin-Api-Key: ${{ secrets.GLADYS_VERSION_API_KEY }}" \
      -d '{
        "name": "${{ github.ref_name }}",
        "default_release_note_link": "https://github.com/GladysAssistant/Gladys/releases/tag/${{ github.ref_name }}",
        "fr_release_note_link": "https://gladysassistant.com/fr/blog/${{ github.ref_name }}"
      }')
    cat response.json
    # 201: created, 409: already published by a previous run of this workflow
    case "$status" in
      201|409) exit 0 ;;
      *) echo "Unexpected status $status" && exit 1 ;;
    esac
```

The call answers `201` with the created version, `409` if the version already exists (so a re-run of the workflow is harmless, as shown above) and `422` if the body is invalid. A published version can be rolled back with `PATCH /admin/api/gladys/versions/:id` and `{ "active": false }`.

### Changing an email

The account email and the user email are two different things, changed by two routes:

- `PATCH /admin/api/accounts/:id/email` with `{ "email": "..." }` changes the billing email of the account (the account name): where the billing emails go, and the address used to find the account back when the customer subscribes again through Stripe Checkout. The email of the Stripe customer (invoices, receipts) is changed first; when Stripe fails, nothing is changed.
- `PATCH /admin/api/users/:id/email` with `{ "email": "..." }` changes the address a user logs in with. It is marked as confirmed (the admin vouches for it), the previous address receives the "email changed" email and the reset password links already sent to it stop working. Sessions are kept. **The user has to reset the password before logging in again**: the SRP verifier is derived from the email and the password on the client side, so the old verifier does not match the new address. Tell the user to use "forgot password" with the new address.

Both answer `409` when another account (resp. active user) already has this email and `422` when the email is invalid. For the usual case, a customer alone on the account, call both.

### Payment method on file

`t_account.has_payment_method` says whether the Stripe customer of the account holds a payment method (the legacy card sources count too), and `t_account.payment_method_added_at` when the account had one for the first time (kept when it is removed, started over when the account subscribes again). For the accounts filled by the sync below, that date is the creation of the oldest payment method the customer still holds: one removed before is not known, and a legacy card source carries no date. Both are returned with the accounts by `GET /admin/api/accounts` and `GET /admin/api/accounts/:id`. The trials about to convert are the ones with a payment method:

```sql
SELECT has_payment_method, count(*) FROM t_account WHERE status = 'trialing' GROUP BY has_payment_method;
```

The Stripe webhook keeps both up to date, on `payment_method.attached` and `payment_method.detached`: **both events must be enabled on the webhook endpoint in the Stripe dashboard**. Each one reads the payment methods of the customer again, Stripe not guaranteeing their order; a detach handled at the very moment a new card is attached can still leave the flag behind until the next sync. A Checkout that collects a card sets them at the creation of the account. A card saved through the legacy `PATCH /accounts/source` route sends no such event: the sync catches it.

`payment_method.attached` also resumes the subscription that Stripe paused at the end of a trial without a payment method: Stripe never resumes it by itself when the customer adds a card afterwards. The card is charged during the request (the API version of that request is pinned, its parameters changed in `2026-09-30.endive`): paid, the subscription is active again and starts a new period; declined, it stays paused with its invoice open, which the next card pays. Every write carries an idempotency key derived from the event, so a replayed event never charges twice. Nothing is resumed when the customer has another running subscription (subscribed again in the meantime): a Telegram alert is sent instead, as for any error, the webhook never fails on it.

After the deploy, run `POST /admin/api/accounts/sync-stripe` (see below) once without `execute`: it reports the accounts whose payment method flag would change, and, as `resume: "to_resume"`, the paused trials whose customer added a card before this existed. With `{ "execute": true }`, it fills the flags and resumes those subscriptions, **charging the customers**.

### Account lifecycle

Three jobs keep the accounts table consistent with Stripe, chase the customers who never activated their account and clean up the accounts that left. All are read-only by default: they answer with the report of what they would do, and only act when called with `{ "execute": true }`.

- `POST /admin/api/accounts/sync-stripe` reconciles every account having a Stripe subscription with Stripe (status, plan, end of access, payment method on file), and resumes the paused trials whose customer holds a payment method (see above). It repairs the accounts left behind by a missed webhook, typically an account stuck in `past_due` whose subscription Stripe has since canceled. Run it once after a deploy, or whenever the numbers of the admin UI and of Stripe disagree.
- `POST /admin/api/accounts/activation-reminders` reminds the customers who subscribed through Stripe Checkout but never activated their Gladys Plus account. `ACCOUNT_ACTIVATION_REMINDER_DELAY_IN_DAYS` (7 by default) after the account was created (the welcome email is sent at that moment), the billing email receives one reminder with a fresh activation link, in the language of the checkout. An account is a candidate only while its subscription is running (Stripe is asked, the status in database is not trusted), it has no user and no reminder was sent yet: each account is reminded once. Unlike the two other jobs, this one is scheduled by the server itself (see below): the route is there to review the candidates without `execute`, or to run the job by hand. On the first deployment, every old account never activated is a candidate at once: review the list first.
- `POST /admin/api/accounts/retention` applies the retention policy to the accounts whose subscription is over. `ACCOUNT_RETENTION_GRACE_PERIOD_IN_DAYS` (180 by default) after the end of access, the users of the account receive an email announcing the deletion; `ACCOUNT_RETENTION_WARNING_PERIOD_IN_DAYS` (30 by default) later, the account is deleted with its backups, users, instances and Enedis data. A subscription that Stripe paused at the end of a trial without a card never ends by itself: it is canceled with the account. The status stored in database is not trusted: Stripe is asked, before warning and before deleting, whether the customer still has a running subscription, in which case the account is reported as an error and left alone. Meant to be called daily by a cron. Before the first execution, review the list it returns without `execute` and flag the accounts to keep as internal.

The activation reminders run inside the server, from `core/service/scheduler.js`: `ACCOUNT_ACTIVATION_REMINDER_CRON` is the cron expression (`0 9 * * *` by default, in the timezone of the server, `TZ`), set it to `disabled` to turn the job off. Every replica of the server schedules the job, a Redis lock makes sure only one runs it. An invalid expression refuses to start the server.

### Instance watchdog

"Is my Gladys alive?": the gateway is the only party able to tell a household that its home is unreachable (power cut, dead SD card, internet box down while on holidays), precisely because the home itself cannot. When the primary instance of an account has not been connected to the gateway for longer than the delay of the account (60 minutes by default), the confirmed admins of the account receive the "instance offline" email, once per outage; when the instance connects again, the "back online" email. The alert is **enabled by default** for every account: an admin of the account turns it off or changes the delay (between 5 minutes and 7 days) with `PATCH /accounts/instance-offline-alert` and `{ "enabled": false, "delay_in_minutes": 120 }`, from the Gladys Plus settings of Gladys; the current values are returned by `GET /users/me`.

The server runs the watchdog by itself every 5 minutes (`INSTANCE_WATCHDOG_CRON`, `*/5 * * * *` by default, `disabled` to turn it off), with the same Redis lock as the other jobs (held 4 minutes: a tighter schedule is pointless). `POST /admin/api/instances/watchdog` is the same job as a route, with the same read-only-by-default contract as the jobs above (`{ "execute": true }` to send the emails): call it without `execute` to review what the next run would do, or run it by hand. It compares the primary instances of the active accounts with the instances connected in websocket on the cluster, and refreshes `last_seen_at` of the connected ones (the websocket disconnect records it too, so the outage start is exact). The frequency only decides how late after the delay the email leaves: an instance is never reported offline while it is connected, whatever the interval, and an instance never seen by the gateway is never reported (so nothing is sent at the first deployment). The job fails closed: when none of the instances is connected while at least `INSTANCE_WATCHDOG_FAIL_CLOSED_MIN_INSTANCES` (10 by default) of them are checked, the socket cluster is suspect rather than every customer, and the run is aborted without any email (`"aborted": "no_instance_connected"` in the report).

### Recovery codes reminders

A user who enabled two factor authentication without generating recovery codes (or who used them all) loses the account with the authenticator app. `POST /admin/api/users/recovery-codes-reminders` reminds these users by email, in their language, with a link to the security settings of the dashboard where the codes are generated. The reminder is sent again every `RECOVERY_CODES_REMINDER_INTERVAL_IN_DAYS` (90 by default) until the codes exist; generating the codes resets the countdown, so a user who later uses every code is reminded at the next run. Only the confirmed users of an account whose subscription is running are candidates, the users of internal accounts never are. Like the other jobs, the route is read-only by default and only sends the emails with `{ "execute": true }`. The server runs it daily by itself (`RECOVERY_CODES_REMINDER_CRON`, `30 9 * * *` by default, `disabled` to turn it off), with the same Redis lock as the activation reminders: the route is there to review the candidates, or to run the job by hand. `POST /admin/api/users/:id/recovery-codes-reminder` sends the email to one user right away, whatever the interval or the codes (to test the email on a user of yours, or to chase a user by hand); the date is recorded like for the job. On the first deployment, every user who enabled two factor before the recovery codes existed is a candidate at once: review the list first.

### Public stats

`GET /stats` (public) returns the number of Gladys 4 instances per month over the last 6 whole months, counted from `t_gladys_usage`, and the number of paying users. The instances per month are computed by the server every hour (`STATS_REFRESH_CRON`, `23 * * * *` by default, `disabled` to turn it off), under the same Redis lock as the other jobs, and cached for 3 hours: the route reads the cache, and only computes the stats when it is cold (first start, job disabled or failing for hours).

Internal accounts (team, tests, demos) are flagged with `PATCH /admin/api/accounts/:id` and `{ "is_internal": true }`: they are excluded from the paying users stats and are never touched by the activation reminders, the recovery codes reminders nor the retention policy.
