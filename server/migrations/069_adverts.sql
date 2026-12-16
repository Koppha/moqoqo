-- Adverts: banners from advertisers, set in the portal, shown in the app, with views, hits and unique hits counted.
-- Each advert also has a short share link (/go/<code>) whose opens count as hits. Additive only.

CREATE TABLE adverts (
  id          text PRIMARY KEY,
  code        text NOT NULL UNIQUE,
  name        text NOT NULL,
  advertiser  text NOT NULL,
  image       text NOT NULL,
  alt         text NOT NULL DEFAULT '',
  target      text,
  placements  jsonb NOT NULL,
  audience    text NOT NULL CHECK (audience IN ('all', 'customers', 'business', 'tier1', 'tier2')),
  starts_at   timestamptz NOT NULL DEFAULT now(),
  ends_at     timestamptz,
  sort        integer NOT NULL DEFAULT 100,
  enabled     boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- view: the banner was shown in the app. tap: tapped in the app. link: the share link was opened.
-- visitor: 'u:<user id>' in the app, 'v:<keyed hash of address + browser>' for the link (no address is kept).
CREATE TABLE advert_events (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  advert_id   text NOT NULL REFERENCES adverts (id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('view', 'tap', 'link')),
  visitor     text NOT NULL,
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX advert_events_advert ON advert_events (advert_id, kind, at);
