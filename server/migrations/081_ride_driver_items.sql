-- Rides: driver registration items configured in the portal (photos, documents with expiry, values).
-- One row per driver and item key. The licence/disc columns on ride_drivers stay for older code and the portal.
CREATE TABLE IF NOT EXISTS ride_driver_items (
  user_id text NOT NULL REFERENCES users(id),
  key text NOT NULL,
  value_text text,
  upload_id text,
  expires_on date,
  status text NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted', 'approved', 'rejected')),
  note text,
  submitted_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  reminded_at timestamptz,
  PRIMARY KEY (user_id, key)
);
CREATE INDEX IF NOT EXISTS ride_driver_items_expiry ON ride_driver_items (expires_on) WHERE expires_on IS NOT NULL;

-- v1/v2 drivers: carry their licence and disc photos over as items.
INSERT INTO ride_driver_items (user_id, key, upload_id, status)
  SELECT user_id, 'licence_front', licence_upload, CASE WHEN status = 'approved' THEN 'approved' ELSE 'submitted' END FROM ride_drivers WHERE licence_upload IS NOT NULL
ON CONFLICT DO NOTHING;
INSERT INTO ride_driver_items (user_id, key, upload_id, status)
  SELECT user_id, 'disc', disc_upload, CASE WHEN status = 'approved' THEN 'approved' ELSE 'submitted' END FROM ride_drivers WHERE disc_upload IS NOT NULL
ON CONFLICT DO NOTHING;

-- Drivers who were already approved get the grace period from here for items they don't have yet.
ALTER TABLE ride_drivers ADD COLUMN IF NOT EXISTS items_since timestamptz NOT NULL DEFAULT now();
