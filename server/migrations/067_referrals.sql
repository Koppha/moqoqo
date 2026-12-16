-- Share & earn (referrals). Additive only. Settings: app_settings 'referrals' (portal, Rewards page).

-- Each customer's share code, made the first time they open Share & earn.
CREATE TABLE referral_codes (
  user_id     text PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  code        text NOT NULL UNIQUE,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Who brought whom: one referral per new customer (by share code, or the first SMS invite they had).
CREATE TABLE referrals (
  id               text PRIMARY KEY,
  referrer_id      text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  friend_id        text NOT NULL UNIQUE REFERENCES users (id) ON DELETE CASCADE,
  source           text NOT NULL CHECK (source IN ('code', 'invite')),
  -- pending: waiting for the friend's first payment; rewarded; capped: the friend qualified but the referrer
  -- had reached the monthly limit (the friend still gets the welcome reward).
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'rewarded', 'capped')),
  -- What was given, as set at the time: { kind: 'points' | 'cash', amount }.
  referrer_reward  jsonb,
  friend_reward    jsonb,
  created_at       timestamptz NOT NULL DEFAULT now(),
  rewarded_at      timestamptz,
  CHECK (referrer_id <> friend_id)
);
CREATE INDEX referrals_referrer_idx ON referrals (referrer_id, created_at DESC);
CREATE INDEX referrals_pending_idx ON referrals (friend_id) WHERE status = 'pending';
