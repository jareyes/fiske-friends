-- Museum pass reservations (routes/passes.js, lib/passes.js). Patrons reserve a pickup date online;
-- desk staff check the pass out in Atriuum as usual and mark it here as picked up, returned, and so on.

-- kind: 'circulating' passes go out on loan and come back. 'coupon' passes are handed out and kept;
-- coupons_left counts the ones still in the drawer.
-- season_start and season_end ('MM-DD', both or neither) limit pickups to the museum's season. A
-- season can wrap the new year, like '11-01' to '04-30'.
CREATE TABLE IF NOT EXISTS pass_museums (
    museum_id INTEGER PRIMARY KEY AUTOINCREMENT,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('circulating', 'coupon')),
    copies INTEGER NOT NULL DEFAULT 1,
    coupons_left INTEGER NOT NULL DEFAULT 0,
    benefit TEXT NOT NULL DEFAULT '',
    instructions TEXT NOT NULL DEFAULT '',
    hours_note TEXT NOT NULL DEFAULT '',
    address TEXT NOT NULL DEFAULT '',
    phone TEXT NOT NULL DEFAULT '',
    website TEXT NOT NULL DEFAULT '',
    replacement_usd INTEGER,
    season_start TEXT,
    season_end TEXT,
    is_active INTEGER NOT NULL DEFAULT 1,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_ms INTEGER NOT NULL,
    updated_ms INTEGER NOT NULL
) STRICT;

-- One reservation or walk-in checkout. Dates are 'YYYY-MM-DD' in the library's time zone.
-- status: 'reserved' -> 'picked_up' -> 'returned', or 'reserved' -> 'no_show' / 'cancelled'.
-- A coupon's story ends at 'picked_up'. source: 'online', 'desk' (staff booked it for someone) or
-- 'walk_in' (checked out on the spot; patron details are optional).
-- The card number itself isn't kept: card_hash (a keyed hash) is enough to apply the per-card limits,
-- and card_last4 lets staff match the reservation to the card at pickup.
-- Finished reservations are deleted a few weeks later (Passes.purge); only the monthly counts stay.
CREATE TABLE IF NOT EXISTS pass_reservations (
    reservation_id INTEGER PRIMARY KEY AUTOINCREMENT,
    museum_id INTEGER NOT NULL REFERENCES pass_museums(museum_id),
    status TEXT NOT NULL CHECK (status IN ('reserved', 'picked_up', 'returned', 'no_show', 'cancelled')),
    source TEXT NOT NULL CHECK (source IN ('online', 'desk', 'walk_in')),
    pickup_date TEXT NOT NULL,
    due_date TEXT,
    returned_date TEXT,
    card_hash TEXT,
    card_last4 TEXT,
    name TEXT NOT NULL DEFAULT '',
    email TEXT NOT NULL DEFAULT '',
    phone TEXT NOT NULL DEFAULT '',
    staff_note TEXT NOT NULL DEFAULT '',
    confirmation_ms INTEGER,
    pickup_reminder_ms INTEGER,
    due_reminder_ms INTEGER,
    created_ms INTEGER NOT NULL,
    updated_ms INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS pass_reservations_museum ON pass_reservations (museum_id, status, pickup_date);
CREATE INDEX IF NOT EXISTS pass_reservations_card ON pass_reservations (card_hash);

-- Days the library is closed beyond its regular weekly closed days (config passes.closed_weekdays)
CREATE TABLE IF NOT EXISTS pass_closures (
    date TEXT PRIMARY KEY,
    note TEXT NOT NULL DEFAULT ''
) STRICT;

-- Anonymous counts kept after reservations are deleted. month is 'YYYY-MM' of the pickup date.
CREATE TABLE IF NOT EXISTS pass_monthly_counts (
    month TEXT NOT NULL,
    museum_id INTEGER NOT NULL REFERENCES pass_museums(museum_id),
    reservations INTEGER NOT NULL DEFAULT 0,
    walk_ins INTEGER NOT NULL DEFAULT 0,
    picked_up INTEGER NOT NULL DEFAULT 0,
    no_shows INTEGER NOT NULL DEFAULT 0,
    cancelled INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (month, museum_id)
) STRICT;

-- Library desk staff: the passes desk at /passes/desk
INSERT INTO groups (name) VALUES ('passes');

-- The five passes the Friends bought (2026 proposal). Details came from the museums' websites and other
-- libraries' listings; desk staff should check them against the passes themselves at /passes/desk.
INSERT INTO pass_museums (slug, name, kind, copies, coupons_left, benefit, instructions, hours_note, address, phone,
    website, replacement_usd, season_start, season_end, sort_order, created_ms, updated_ms) VALUES
('vins', 'Vermont Institute of Natural Science (VINS)', 'circulating', 1, 0,
    'Discounted admission for up to 4 people.',
    'Show the pass at the VINS admissions desk.',
    'Open year-round. Check the VINS website for hours.',
    '149 Natures Way, Quechee, VT 05059', '802-359-5000', 'https://vinsweb.org', 250, NULL, NULL, 10,
    CAST(unixepoch('subsec') * 1000 AS INTEGER), CAST(unixepoch('subsec') * 1000 AS INTEGER)),
('fort-at-no-4', 'The Fort at No. 4', 'circulating', 1, 0,
    'Admission for the number of people printed on the pass.',
    'Show the pass at the Fort''s admissions desk. Special event weekends may cost extra.',
    'Seasonal, roughly June through October. Check the Fort''s website for days and hours.',
    '267 Springfield Rd, Charlestown, NH 03603', '603-826-5700', 'https://www.fortat4.com', 200, '06-01', '10-31', 20,
    CAST(unixepoch('subsec') * 1000 AS INTEGER), CAST(unixepoch('subsec') * 1000 AS INTEGER)),
('billings-farm', 'Billings Farm & Museum', 'circulating', 1, 0,
    'Free general admission for up to 4 people (ages 3 and up). Doesn''t cover programs, events, or workshops.',
    'Show the pass at the Billings Farm admission desk.',
    'Open weekends and select days in winter, more days in spring, and daily in summer and fall. Check the Billings Farm website.',
    '69 Old River Rd, Woodstock, VT 05091', '802-457-2355', 'https://billingsfarm.org', 250, NULL, NULL, 30,
    CAST(unixepoch('subsec') * 1000 AS INTEGER), CAST(unixepoch('subsec') * 1000 AS INTEGER)),
('mcauliffe-shepard', 'McAuliffe-Shepard Discovery Center', 'circulating', 1, 0,
    'Free admission to the exhibit galleries for up to 4 people. Planetarium shows cost extra.',
    'The Discovery Center recommends reserving tickets ahead on its website: choose the "Library Pass" admission, then bring the pass to the front desk.',
    'Check the Discovery Center website for days and hours.',
    '2 Institute Drive, Concord, NH 03301', '603-271-7827', 'https://www.starhop.com', 400, NULL, NULL, 40,
    CAST(unixepoch('subsec') * 1000 AS INTEGER), CAST(unixepoch('subsec') * 1000 AS INTEGER)),
('american-precision', 'American Precision Museum', 'coupon', 0, 5,
    'One visit for a family (up to 2 adults and their children under 18).',
    'This is a coupon: hand it in at the museum. Nothing comes back to the library.',
    'Open daily May through October, and weekdays November through April.',
    '196 Main Street, Windsor, VT 05089', '802-674-5781', 'https://americanprecision.org', NULL, NULL, NULL, 50,
    CAST(unixepoch('subsec') * 1000 AS INTEGER), CAST(unixepoch('subsec') * 1000 AS INTEGER));
