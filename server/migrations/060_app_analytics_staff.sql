-- App analytics (downloads, usage, sign-ins, app performance) and staff accounts limited to EcoSure. Additive only.

-- ---------- staff ----------
-- ecosure: EcoSure staff, who see and work on EcoSure only (claims, quotes, policies, catalogue, EcoSure analytics).
ALTER TABLE admins DROP CONSTRAINT IF EXISTS admins_role_check;
ALTER TABLE admins ADD CONSTRAINT admins_role_check CHECK (role IN ('admin', 'support', 'ecosure'));
-- A staff account an admin closed: it can't sign in; kept for the audit log.
ALTER TABLE admins ADD COLUMN disabled_at timestamptz;

-- ---------- usage ----------
-- Who used which app on which (Maseru) day: one row per person, app and day, written on their first request that day.
CREATE TABLE app_activity_daily (
  day          date NOT NULL,
  user_id      text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  app          text NOT NULL,
  platform     text,
  app_version  text,
  PRIMARY KEY (day, user_id, app)
);
CREATE INDEX app_activity_daily_user_idx ON app_activity_daily (user_id, day);

-- What the apps report: launches (with start time), screens, and errors. install_id is a random id per installation
-- (not the phone's id); the first launch of an install is a first open. Kept 90 days.
CREATE TABLE app_events (
  id           bigserial PRIMARY KEY,
  at           timestamptz NOT NULL,
  day          date NOT NULL,
  install_id   text NOT NULL,
  user_id      text REFERENCES users (id) ON DELETE SET NULL,
  app          text NOT NULL,
  platform     text NOT NULL CHECK (platform IN ('android', 'ios')),
  app_version  text NOT NULL,
  type         text NOT NULL CHECK (type IN ('launch', 'screen', 'error')),
  name         text NOT NULL,
  value_ms     integer
);
CREATE INDEX app_events_day_idx ON app_events (day, type);
CREATE INDEX app_events_install_idx ON app_events (install_id, at);

-- ---------- store downloads ----------
-- Daily numbers from Google Play Console (installs reports) and App Store Connect (sales reports), per app.
CREATE TABLE store_daily (
  store        text NOT NULL CHECK (store IN ('play', 'app_store')),
  app          text NOT NULL,
  day          date NOT NULL,
  downloads    integer NOT NULL DEFAULT 0,
  uninstalls   integer,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store, app, day)
);

-- The last sync with each store.
CREATE TABLE store_sync (
  store      text PRIMARY KEY CHECK (store IN ('play', 'app_store')),
  synced_at  timestamptz NOT NULL,
  ok         boolean NOT NULL,
  rows       integer NOT NULL DEFAULT 0,
  error      text
);
