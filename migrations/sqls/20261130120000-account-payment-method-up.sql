-- Whether the Stripe customer of the account holds at least one payment method (a card added in
-- the customer portal during the trial, for example). Kept up to date by the
-- payment_method.attached and payment_method.detached webhooks, and by the sync-stripe job.
ALTER TABLE t_account ADD COLUMN has_payment_method boolean NOT NULL DEFAULT false;
-- Date the account had a payment method for the first time. Kept when the payment method is
-- removed later: it says when, in the trial, the customer decided to stay. It starts over when the
-- account subscribes again.
ALTER TABLE t_account ADD COLUMN payment_method_added_at timestamptz;
