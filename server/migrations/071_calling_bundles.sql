-- Calling bundles, as the USSD menu shows them (Bundles › Calling › Daily / Weekly / Monthly › Select Bundle).
-- Same words as USSD. The price plan codes are PLACEHOLDERS (TBC-…) until ETL gives the real ones; staff replace
-- them in the portal (Bundles). Menus without bundles stay hidden in the app. Additive only.

INSERT INTO bundle_nodes (id, parent_id, kind, name, sort) VALUES
  ('bm-calling-daily',   'bm-calling', 'menu', '{"en":"Daily","st":"Letsatsi"}', 10),
  ('bm-calling-weekly',  'bm-calling', 'menu', '{"en":"Weekly","st":"Beke"}', 20),
  ('bm-calling-monthly', 'bm-calling', 'menu', '{"en":"Monthly","st":"Khoeli"}', 30)
ON CONFLICT (id) DO NOTHING;

INSERT INTO bundle_nodes (id, parent_id, kind, name, description, sort, price_plan_code, price_cents) VALUES
  ('bb-call-ngn-nchoathi', 'bm-calling-monthly', 'bundle', '{"en":"NGN Nchoathi","st":"NGN Nchoathi"}', '{"en":"Calling, monthly","st":"Mehala, khoeli"}', 10, 'TBC-CALL-NGN-NCHOATHI', 15000),
  ('bb-call-gsm-nchoathi', 'bm-calling-monthly', 'bundle', '{"en":"GSM Nchoathi","st":"GSM Nchoathi"}', '{"en":"Calling, monthly","st":"Mehala, khoeli"}', 20, 'TBC-CALL-GSM-NCHOATHI', 25000),
  ('bb-call-1450min',      'bm-calling-monthly', 'bundle', '{"en":"1450 Minutes","st":"Metsotso e 1450"}', '{"en":"Calling, monthly","st":"Mehala, khoeli"}', 30, 'TBC-CALL-1450MIN', 20000),
  ('bb-call-1900min',      'bm-calling-monthly', 'bundle', '{"en":"1900 Minutes","st":"Metsotso e 1900"}', '{"en":"Calling, monthly","st":"Mehala, khoeli"}', 40, 'TBC-CALL-1900MIN', 25000),
  ('bb-call-2410min',      'bm-calling-monthly', 'bundle', '{"en":"2410 Minutes","st":"Metsotso e 2410"}', '{"en":"Calling, monthly","st":"Mehala, khoeli"}', 50, 'TBC-CALL-2410MIN', 30000)
ON CONFLICT (id) DO NOTHING;
