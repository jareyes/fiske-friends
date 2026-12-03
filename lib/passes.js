// Museum pass reservations: which pickup dates are open, loan dates, per-card limits, coupon counts,
// the desk's status changes, reminders, and deleting old reservations.
//
// Dates are "YYYY-MM-DD" strings in the library's time zone, so they sort and compare as text.
// Functions take `settings` (config "passes") and `today` as arguments so tests can pass their own.
const config = require("config");
const crypto = require("node:crypto");
const Token = require("./token");

const SETTINGS = config.get("passes");
const TIMEZONE = config.get("app.timezone");
const MS_PER_DAY = 24 * 60 * 60 * 1000;

const KINDS = ["circulating", "coupon"];
const SOURCES = ["online", "desk", "walk_in"];
// Which status each desk action may start from
const TRANSITIONS = {
    picked_up: ["reserved"],
    returned: ["picked_up"],
    no_show: ["reserved"],
    cancelled: ["reserved"],
};

// ---------- dates ----------

function is_date(value) {
    if(typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        return false;
    }
    const date = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function today(now_ms = Date.now(), timezone = TIMEZONE) {
    // en-CA writes dates as YYYY-MM-DD
    return new Intl.DateTimeFormat("en-CA", {
        timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
    }).format(new Date(now_ms));
}

// Date arithmetic in UTC, so daylight saving time can't shift a day
function add_days(date, days) {
    const d = new Date(`${date}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
}

function days_between(from, to) {
    return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / MS_PER_DAY);
}

function weekday(date) {
    return new Date(`${date}T00:00:00Z`).getUTCDay();
}

// "Sat, Dec 5"
function label_date(date) {
    return new Date(`${date}T12:00:00Z`).toLocaleDateString("en-US", {
        timeZone: "UTC", weekday: "short", month: "short", day: "numeric",
    });
}

// "Saturday, December 5"
function long_date(date) {
    return new Date(`${date}T12:00:00Z`).toLocaleDateString("en-US", {
        timeZone: "UTC", weekday: "long", month: "long", day: "numeric",
    });
}

// ---------- library hours ----------

function list_closures(sqlite, from_date = "0000-00-00") {
    return sqlite.prepare(
        "SELECT date, note FROM pass_closures WHERE date >= :from_date ORDER BY date",
    ).all({from_date}).map(row => ({date: row.date, note: row.note}));
}

function add_closure(sqlite, date, note = "") {
    if(!is_date(date)) {
        return {ok: false, message: "Pick a date for the closure."};
    }
    sqlite.prepare(
        `INSERT INTO pass_closures (date, note) VALUES (:date, :note)
         ON CONFLICT (date) DO UPDATE SET note = excluded.note`,
    ).run({date, note: String(note ?? "").trim().slice(0, 100)});
    return {ok: true};
}

function remove_closure(sqlite, date) {
    sqlite.prepare("DELETE FROM pass_closures WHERE date = :date").run({date: String(date)});
}

function is_library_open(sqlite, date, settings = SETTINGS) {
    if(settings.closed_weekdays.includes(weekday(date))) {
        return false;
    }
    const row = sqlite.prepare("SELECT 1 AS closed FROM pass_closures WHERE date = :date").get({date});
    return row === undefined;
}

// A season like 06-01 to 10-31, or one that wraps the new year like 11-01 to 04-30
function in_season(museum, date) {
    if(!museum.season_start || !museum.season_end) {
        return true;
    }
    const month_day = date.slice(5);
    if(museum.season_start <= museum.season_end) {
        return month_day >= museum.season_start && month_day <= museum.season_end;
    }
    return month_day >= museum.season_start || month_day <= museum.season_end;
}

// loan_days after pickup, moved later to the next day the library is open
function due_date(sqlite, pickup_date, settings = SETTINGS) {
    let date = add_days(pickup_date, settings.loan_days);
    for(let i = 0; i < 14 && !is_library_open(sqlite, date, settings); i++) {
        date = add_days(date, 1);
    }
    return date;
}

// ---------- museums ----------

function convert_museum(row) {
    return {
        museum_id: row.museum_id,
        slug: row.slug,
        name: row.name,
        kind: row.kind,
        is_coupon: row.kind === "coupon",
        copies: row.copies,
        coupons_left: row.coupons_left,
        benefit: row.benefit,
        instructions: row.instructions,
        hours_note: row.hours_note,
        address: row.address,
        phone: row.phone,
        website: row.website,
        replacement_usd: row.replacement_usd,
        season_start: row.season_start,
        season_end: row.season_end,
        is_active: !!row.is_active,
        sort_order: row.sort_order,
    };
}

function list_museums(sqlite, {active_only = false} = {}) {
    const where = active_only ? "WHERE is_active = 1" : "";
    return sqlite.prepare(`SELECT * FROM pass_museums ${where} ORDER BY sort_order, name`)
        .all().map(convert_museum);
}

function get_museum(sqlite, museum_id) {
    const row = sqlite.prepare("SELECT * FROM pass_museums WHERE museum_id = :museum_id").get({museum_id});
    return row === undefined ? null : convert_museum(row);
}

function get_museum_by_slug(sqlite, slug) {
    const row = sqlite.prepare("SELECT * FROM pass_museums WHERE slug = :slug").get({slug: String(slug)});
    return row === undefined ? null : convert_museum(row);
}

function clean(value, max_length = 200) {
    return String(value ?? "").trim().replace(/\s+/g, " ").slice(0, max_length);
}

// Checks the desk's museum form. Returns {errors, fields}
function parse_museum(body) {
    const errors = [];
    const fields = {
        name: clean(body.name, 120),
        benefit: clean(body.benefit, 500),
        instructions: clean(body.instructions, 1000),
        hours_note: clean(body.hours_note, 500),
        address: clean(body.address, 200),
        phone: clean(body.phone, 40),
        website: clean(body.website, 200),
        is_active: body.is_active ? 1 : 0,
    };
    if(fields.name === "") {
        errors.push("Give the museum a name.");
    }
    if(fields.website !== "" && !/^https?:\/\/\S+$/.test(fields.website)) {
        errors.push("The website should start with https://");
    }
    const copies = Number.parseInt(body.copies, 10);
    fields.copies = Number.isInteger(copies) && copies >= 0 && copies <= 20 ? copies : null;
    if(body.copies !== undefined && fields.copies === null) {
        errors.push("The number of passes should be a whole number from 0 to 20.");
    }
    const replacement = String(body.replacement_usd ?? "").replace(/[$,\s]/g, "");
    fields.replacement_usd = replacement === "" ? null : Number.parseInt(replacement, 10);
    if(fields.replacement_usd !== null && !(Number.isInteger(fields.replacement_usd) && fields.replacement_usd >= 0)) {
        errors.push("The replacement cost should be a whole dollar amount.");
    }
    const start = clean(body.season_start, 5);
    const end = clean(body.season_end, 5);
    const month_day = /^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
    if(start === "" && end === "") {
        fields.season_start = null;
        fields.season_end = null;
    }
    else if(month_day.test(start) && month_day.test(end)) {
        fields.season_start = start;
        fields.season_end = end;
    }
    else {
        errors.push("Give the season as two month-day dates like 06-01 and 10-31, or leave both empty for year-round.");
    }
    return {errors, fields};
}

function update_museum(sqlite, museum_id, fields, now_ms = Date.now()) {
    const row = {...fields, museum_id, updated_ms: now_ms};
    if(row.copies === null || row.copies === undefined) {
        delete row.copies;
    }
    const sets = Object.keys(row).filter(k => k !== "museum_id").map(k => `${k} = :${k}`).join(", ");
    sqlite.prepare(`UPDATE pass_museums SET ${sets} WHERE museum_id = :museum_id`).run(row);
    return get_museum(sqlite, museum_id);
}

// Coupons in the drawer, after any added or found. Never below 0.
function set_coupons_left(sqlite, museum_id, count, now_ms = Date.now()) {
    const value = Number.parseInt(count, 10);
    if(!Number.isInteger(value) || value < 0 || value > 1000) {
        return {ok: false, message: "The coupon count should be a whole number, 0 or more."};
    }
    sqlite.prepare(
        "UPDATE pass_museums SET coupons_left = :value, updated_ms = :now_ms WHERE museum_id = :museum_id AND kind = 'coupon'",
    ).run({value, now_ms, museum_id});
    return {ok: true};
}

// Coupons not already promised to someone who hasn't picked theirs up yet
function coupons_available(sqlite, museum, today_date) {
    const {held} = sqlite.prepare(
        `SELECT COUNT(*) AS held FROM pass_reservations
         WHERE museum_id = :museum_id AND status = 'reserved' AND pickup_date >= :today_date`,
    ).get({museum_id: museum.museum_id, today_date});
    return museum.coupons_left - held;
}

// ---------- availability ----------

// The days a reservation keeps a physical pass from anyone else: [start, end), end not included.
// A pass that's out stays blocked until it comes back, plus the gap; one returned early frees up early.
function blocked_span(reservation, today_date, settings = SETTINGS) {
    const start = reservation.pickup_date;
    let last_out = reservation.due_date;
    if(reservation.status === "picked_up" && today_date > last_out) {
        last_out = today_date;
    }
    if(reservation.status === "returned") {
        last_out = reservation.returned_date ?? reservation.due_date;
    }
    return [start, add_days(last_out, settings.gap_days)];
}

function overlaps([a_start, a_end], [b_start, b_end]) {
    return a_start < b_end && b_start < a_end;
}

// Can this museum's pass be picked up on this date?
//   staff: booked at the desk, so the max_advance_days limit doesn't apply
//   walk_in: going out right now (the library is open: someone's at the desk)
// Returns {ok: true, due_date} (due_date is null for coupons) or {ok: false, reason, message}
function check_pickup(sqlite, museum, pickup_date, today_date, settings = SETTINGS, {staff = false, walk_in = false, exclude_id = null} = {}) {
    const no = (reason, message) => ({ok: false, reason, message});
    if(!museum || !museum.is_active) {
        return no("inactive", "This pass isn't available right now.");
    }
    if(!is_date(pickup_date)) {
        return no("bad_date", "Pick a date from the calendar.");
    }
    if(pickup_date < today_date) {
        return no("past", "That date has already passed.");
    }
    if(!staff && days_between(today_date, pickup_date) > settings.max_advance_days) {
        return no("too_far", `Passes can be reserved up to ${settings.max_advance_days} days ahead.`);
    }
    if(!walk_in && !is_library_open(sqlite, pickup_date, settings)) {
        return no("closed", "The library is closed that day.");
    }
    if(!in_season(museum, pickup_date)) {
        return no("season", "The museum is closed for the season then.");
    }
    if(museum.is_coupon) {
        if(coupons_available(sqlite, museum, today_date) <= 0) {
            return no("sold_out", "All of this museum's coupons are spoken for.");
        }
        return {ok: true, due_date: null};
    }
    const due = due_date(sqlite, pickup_date, settings);
    const wanted = [pickup_date, add_days(due, settings.gap_days)];
    const rows = sqlite.prepare(
        `SELECT reservation_id, status, pickup_date, due_date, returned_date FROM pass_reservations
         WHERE museum_id = :museum_id AND (
             (status = 'reserved' AND pickup_date >= :today_date)
             OR status = 'picked_up'
             OR (status = 'returned' AND returned_date >= :recent)
         )`,
    ).all({museum_id: museum.museum_id, today_date, recent: add_days(today_date, -settings.gap_days - 1)});
    const taken = rows.filter(r => r.reservation_id !== exclude_id && overlaps(blocked_span(r, today_date, settings), wanted));
    if(taken.length >= museum.copies) {
        return no("taken", "The pass is already reserved around that date.");
    }
    return {ok: true, due_date: due};
}

// The patron calendar: each day from today through max_advance_days
function calendar(sqlite, museum, today_date, settings = SETTINGS) {
    const days = [];
    for(let i = 0; i <= settings.max_advance_days; i++) {
        const date = add_days(today_date, i);
        const check = check_pickup(sqlite, museum, date, today_date, settings);
        days.push({date, label: label_date(date), ok: check.ok, reason: check.ok ? null : check.reason, due_date: check.due_date ?? null});
    }
    return days;
}

// ---------- patrons ----------

function normalize_card(card) {
    return String(card ?? "").replace(/[\s-]/g, "");
}

function card_hash(card, settings = SETTINGS) {
    return crypto.createHmac("sha256", settings.card_salt).update(`card:${normalize_card(card)}`).digest("hex");
}

// Checks the reservation form. Returns {errors, patron: {card, name, email, phone}}.
// Email is required online (confirmations and reminders go there); staff booking for someone who called
// can leave it out (email_required: false). Phone is optional.
function parse_patron(body, settings = SETTINGS, {email_required = true} = {}) {
    const errors = [];
    const patron = {
        card: normalize_card(body.card).slice(0, 40),
        name: clean(body.name, 100),
        email: clean(body.email, 200).toLowerCase(),
        phone: clean(body.phone, 40),
    };
    if(!new RegExp(settings.card_pattern).test(patron.card)) {
        errors.push("Enter your library card number. It's on the back of your card.");
    }
    if(patron.name === "") {
        errors.push("Enter your name.");
    }
    if(patron.email === "" && !email_required) {
        // Fine: no emails for this one
    }
    else if(!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(patron.email)) {
        errors.push(email_required ? "Enter your email address, so we can send your confirmation." : "That email address doesn't look right.");
    }
    if(patron.phone !== "" && patron.phone.replace(/\D/g, "").length < 7) {
        errors.push("That phone number looks too short.");
    }
    return {errors, patron};
}

// Is this card allowed another reservation? hash is card_hash(); returns {ok} or {ok: false, message}
function check_card(sqlite, museum, pickup_date, hash, today_date, settings = SETTINGS) {
    const rows = sqlite.prepare(
        `SELECT r.museum_id, r.status, r.pickup_date, m.kind FROM pass_reservations r
         JOIN pass_museums m ON m.museum_id = r.museum_id
         WHERE r.card_hash = :hash AND r.status != 'cancelled'`,
    ).all({hash});
    // Active: waiting to be picked up, or a physical pass that's still out
    const active = rows.filter(r => (r.status === "reserved" && r.pickup_date >= today_date)
        || (r.status === "picked_up" && r.kind === "circulating"));
    if(active.length >= settings.max_active_per_card) {
        const n = settings.max_active_per_card;
        return {ok: false, message: `Each library card can have ${n} museum pass${n === 1 ? "" : "es"} reserved or checked out at a time.`};
    }
    const recent = rows.find(r => r.museum_id === museum.museum_id
        && Math.abs(days_between(r.pickup_date, pickup_date)) < settings.repeat_days);
    if(recent) {
        return {ok: false, message: `Each library card can borrow the same museum's pass once every ${settings.repeat_days} days.`};
    }
    return {ok: true};
}

// ---------- reservations ----------

function convert(row) {
    return {
        reservation_id: row.reservation_id,
        museum_id: row.museum_id,
        museum_name: row.museum_name,
        museum_slug: row.museum_slug,
        is_coupon: row.kind === "coupon",
        status: row.status,
        source: row.source,
        pickup_date: row.pickup_date,
        due_date: row.due_date,
        returned_date: row.returned_date,
        card_last4: row.card_last4,
        name: row.name,
        email: row.email,
        phone: row.phone,
        staff_note: row.staff_note,
        confirmation_ms: row.confirmation_ms,
        pickup_reminder_ms: row.pickup_reminder_ms,
        due_reminder_ms: row.due_reminder_ms,
        created_ms: row.created_ms,
        updated_ms: row.updated_ms,
    };
}

const SELECT = `SELECT r.*, m.name AS museum_name, m.slug AS museum_slug, m.kind
    FROM pass_reservations r JOIN pass_museums m ON m.museum_id = r.museum_id`;

function get_reservation(sqlite, reservation_id) {
    const row = sqlite.prepare(`${SELECT} WHERE r.reservation_id = :reservation_id`).get({reservation_id});
    return row === undefined ? null : convert(row);
}

function insert(sqlite, row) {
    const {lastInsertRowid} = sqlite.prepare(
        `INSERT INTO pass_reservations (museum_id, status, source, pickup_date, due_date, card_hash, card_last4,
             name, email, phone, staff_note, created_ms, updated_ms)
         VALUES (:museum_id, :status, :source, :pickup_date, :due_date, :card_hash, :card_last4,
             :name, :email, :phone, :staff_note, :now_ms, :now_ms)`,
    ).run(row);
    return get_reservation(sqlite, Number(lastInsertRowid));
}

// A reservation from the patron form (source "online") or booked by staff for someone (source "desk").
// override_limits lets staff skip the per-card limits. Returns {ok, reservation} or {ok: false, message}.
function reserve(sqlite, {museum, pickup_date, patron, source = "online", override_limits = false, staff_note = "",
    today_date = today(), now_ms = Date.now(), settings = SETTINGS}) {
    if(!["online", "desk"].includes(source)) {
        throw new Error(`Passes.reserve: unexpected source ${source}`);
    }
    const staff = source === "desk";
    const check = check_pickup(sqlite, museum, pickup_date, today_date, settings, {staff});
    if(!check.ok) {
        return check;
    }
    const hash = card_hash(patron.card, settings);
    if(!(staff && override_limits)) {
        const card = check_card(sqlite, museum, pickup_date, hash, today_date, settings);
        if(!card.ok) {
            return card;
        }
    }
    const reservation = insert(sqlite, {
        museum_id: museum.museum_id,
        status: "reserved",
        source,
        pickup_date,
        due_date: check.due_date,
        card_hash: hash,
        card_last4: patron.card.slice(-4),
        name: patron.name,
        email: patron.email,
        phone: patron.phone,
        staff_note: clean(staff_note, 300),
        now_ms,
    });
    return {ok: true, reservation};
}

// A pass checked out at the desk with no reservation. Patron details are optional; with a card number,
// the checkout counts toward that card's limits later (but limits aren't checked now: staff decide).
function walk_in(sqlite, {museum, patron = {}, staff_note = "", today_date = today(), now_ms = Date.now(), settings = SETTINGS}) {
    const check = check_pickup(sqlite, museum, today_date, today_date, settings, {staff: true, walk_in: true});
    if(!check.ok) {
        return check;
    }
    const card = normalize_card(patron.card);
    const reservation = insert(sqlite, {
        museum_id: museum.museum_id,
        status: "picked_up",
        source: "walk_in",
        pickup_date: today_date,
        due_date: check.due_date,
        card_hash: card ? card_hash(card, settings) : null,
        card_last4: card ? card.slice(-4) : null,
        name: clean(patron.name, 100),
        email: clean(patron.email, 200).toLowerCase(),
        phone: clean(patron.phone, 40),
        staff_note: clean(staff_note, 300),
        now_ms,
    });
    if(museum.is_coupon) {
        sqlite.prepare("UPDATE pass_museums SET coupons_left = MAX(coupons_left - 1, 0) WHERE museum_id = :museum_id")
            .run({museum_id: museum.museum_id});
    }
    return {ok: true, reservation};
}

// The desk's buttons: picked_up, returned, no_show, cancelled. Returns {ok, reservation} or {ok: false, message}
function set_status(sqlite, reservation_id, status, {today_date = today(), now_ms = Date.now()} = {}) {
    const reservation = get_reservation(sqlite, reservation_id);
    if(reservation === null) {
        return {ok: false, message: "That reservation isn't there anymore."};
    }
    const allowed = TRANSITIONS[status];
    if(allowed === undefined) {
        throw new Error(`Passes.set_status: unexpected status ${status}`);
    }
    if(!allowed.includes(reservation.status)) {
        return {ok: false, message: `That pass is already marked ${reservation.status.replace("_", " ")}.`};
    }
    if(status === "returned" && reservation.is_coupon) {
        return {ok: false, message: "Coupons don't come back to the library."};
    }
    const row = {reservation_id, status, now_ms, returned_date: status === "returned" ? today_date : null};
    sqlite.prepare(
        `UPDATE pass_reservations SET status = :status, updated_ms = :now_ms,
             returned_date = COALESCE(:returned_date, returned_date)
         WHERE reservation_id = :reservation_id`,
    ).run(row);
    if(status === "picked_up" && reservation.is_coupon) {
        sqlite.prepare("UPDATE pass_museums SET coupons_left = MAX(coupons_left - 1, 0) WHERE museum_id = :museum_id")
            .run({museum_id: reservation.museum_id});
    }
    return {ok: true, reservation: get_reservation(sqlite, reservation_id)};
}

// A cancel link for the confirmation email. It works until the end of the pickup day.
function cancel_token(reservation, now_ms = Date.now(), today_date = today(now_ms)) {
    const days = Math.max(days_between(today_date, reservation.pickup_date), 0) + 2;
    return Token.sign(`pass-cancel:${reservation.reservation_id}`, days * MS_PER_DAY, now_ms);
}

// The reservation a cancel link is for, or null if the link is bad or expired
function reservation_from_cancel_token(sqlite, token, now_ms = Date.now()) {
    try {
        const [payload] = Token.validate(String(token ?? ""), undefined, now_ms);
        const match = /^pass-cancel:(\d+)$/.exec(payload);
        return match ? get_reservation(sqlite, Number(match[1])) : null;
    }
    catch(err) {
        return null;
    }
}

// ---------- the desk ----------

// Everything the desk page lists, as of today
function desk(sqlite, today_date = today(), settings = SETTINGS) {
    // node:sqlite refuses named parameters a statement doesn't use, so each list gets just its own
    const list = (where, params = {}) => sqlite.prepare(`${SELECT} WHERE ${where} ORDER BY r.pickup_date, m.sort_order`)
        .all(params).map(convert);
    return {
        pickups: list("r.status = 'reserved' AND r.pickup_date = :today_date", {today_date}),
        missed: list("r.status = 'reserved' AND r.pickup_date < :today_date", {today_date}),
        out: list("r.status = 'picked_up' AND m.kind = 'circulating'").map(r => ({...r, is_overdue: r.due_date < today_date})),
        upcoming: list("r.status = 'reserved' AND r.pickup_date > :today_date AND r.pickup_date <= :until",
            {today_date, until: add_days(today_date, settings.max_advance_days)}),
    };
}

// Reservations nobody picked up by the end of their pickup day become no-shows (run each day by the worker)
function expire_missed(sqlite, today_date = today(), now_ms = Date.now()) {
    const {changes} = sqlite.prepare(
        `UPDATE pass_reservations SET status = 'no_show', updated_ms = :now_ms
         WHERE status = 'reserved' AND pickup_date < :today_date`,
    ).run({today_date, now_ms});
    return Number(changes);
}

// ---------- reminders ----------

// Reserved passes to remind about the day before pickup. Not for ones booked today: the confirmation
// just went out.
function pickup_reminders_due(sqlite, today_date = today()) {
    return sqlite.prepare(
        `${SELECT} WHERE r.status = 'reserved' AND r.pickup_date = :tomorrow AND r.pickup_reminder_ms IS NULL
         AND r.email != '' ORDER BY r.reservation_id`,
    ).all({tomorrow: add_days(today_date, 1)}).map(convert).filter(r => today(r.created_ms) < today_date);
}

// Physical passes due back tomorrow
function due_reminders_due(sqlite, today_date = today()) {
    return sqlite.prepare(
        `${SELECT} WHERE r.status = 'picked_up' AND m.kind = 'circulating' AND r.due_date = :tomorrow
         AND r.due_reminder_ms IS NULL AND r.email != '' ORDER BY r.reservation_id`,
    ).all({tomorrow: add_days(today_date, 1)}).map(convert);
}

const REMINDER_COLUMNS = ["confirmation_ms", "pickup_reminder_ms", "due_reminder_ms"];

// Notes that an email went out, so it's sent once
function mark_emailed(sqlite, reservation_id, column, now_ms = Date.now()) {
    if(!REMINDER_COLUMNS.includes(column)) {
        throw new Error(`Passes.mark_emailed: unexpected column ${column}`);
    }
    sqlite.prepare(`UPDATE pass_reservations SET ${column} = :now_ms WHERE reservation_id = :reservation_id`)
        .run({now_ms, reservation_id});
}

// ---------- counts and cleanup ----------

const COUNT_SQL = `substr(pickup_date, 1, 7) AS month, museum_id,
    SUM(source != 'walk_in') AS reservations,
    SUM(source = 'walk_in') AS walk_ins,
    SUM(status IN ('picked_up', 'returned')) AS picked_up,
    SUM(status = 'no_show') AS no_shows,
    SUM(status = 'cancelled') AS cancelled`;

// Deletes finished reservations purge_after_days after pickup, adding them to the monthly counts first.
// A physical pass that's still out is kept until it's returned.
function purge(sqlite, today_date = today(), settings = SETTINGS) {
    const where = `pickup_date < :before AND (status IN ('returned', 'no_show', 'cancelled')
        OR (status = 'picked_up' AND museum_id IN (SELECT museum_id FROM pass_museums WHERE kind = 'coupon')))`;
    const params = {before: add_days(today_date, -settings.purge_after_days)};
    sqlite.exec("BEGIN");
    try {
        const groups = sqlite.prepare(`SELECT ${COUNT_SQL} FROM pass_reservations WHERE ${where} GROUP BY month, museum_id`)
            .all(params);
        const add = sqlite.prepare(
            `INSERT INTO pass_monthly_counts (month, museum_id, reservations, walk_ins, picked_up, no_shows, cancelled)
             VALUES (:month, :museum_id, :reservations, :walk_ins, :picked_up, :no_shows, :cancelled)
             ON CONFLICT (month, museum_id) DO UPDATE SET
                 reservations = reservations + excluded.reservations,
                 walk_ins = walk_ins + excluded.walk_ins,
                 picked_up = picked_up + excluded.picked_up,
                 no_shows = no_shows + excluded.no_shows,
                 cancelled = cancelled + excluded.cancelled`,
        );
        for(const group of groups) {
            add.run({...group});
        }
        const {changes} = sqlite.prepare(`DELETE FROM pass_reservations WHERE ${where}`).run(params);
        sqlite.exec("COMMIT");
        return Number(changes);
    }
    catch(err) {
        sqlite.exec("ROLLBACK");
        throw err;
    }
}

// Monthly counts per museum: what's been purged plus what hasn't yet, newest month first
function monthly_report(sqlite) {
    const totals = new Map();
    const fields = ["reservations", "walk_ins", "picked_up", "no_shows", "cancelled"];
    const rows = [
        ...sqlite.prepare("SELECT * FROM pass_monthly_counts").all(),
        ...sqlite.prepare(`SELECT ${COUNT_SQL} FROM pass_reservations GROUP BY month, museum_id`).all(),
    ];
    for(const row of rows) {
        const key = `${row.month}|${row.museum_id}`;
        const total = totals.get(key) ?? {month: row.month, museum_id: row.museum_id,
            ...Object.fromEntries(fields.map(f => [f, 0]))};
        for(const field of fields) {
            total[field] += Number(row[field] ?? 0);
        }
        totals.set(key, total);
    }
    const names = new Map(list_museums(sqlite).map(m => [m.museum_id, m.name]));
    return [...totals.values()]
        .map(t => ({...t, museum_name: names.get(t.museum_id) ?? "(removed)"}))
        .sort((a, b) => b.month.localeCompare(a.month) || a.museum_name.localeCompare(b.museum_name));
}

exports.KINDS = KINDS;
exports.SOURCES = SOURCES;
exports.add_closure = add_closure;
exports.add_days = add_days;
exports.blocked_span = blocked_span;
exports.calendar = calendar;
exports.cancel_token = cancel_token;
exports.card_hash = card_hash;
exports.check_card = check_card;
exports.check_pickup = check_pickup;
exports.coupons_available = coupons_available;
exports.days_between = days_between;
exports.desk = desk;
exports.due_date = due_date;
exports.due_reminders_due = due_reminders_due;
exports.expire_missed = expire_missed;
exports.get_museum = get_museum;
exports.get_museum_by_slug = get_museum_by_slug;
exports.get_reservation = get_reservation;
exports.in_season = in_season;
exports.is_date = is_date;
exports.is_library_open = is_library_open;
exports.label_date = label_date;
exports.list_closures = list_closures;
exports.list_museums = list_museums;
exports.long_date = long_date;
exports.mark_emailed = mark_emailed;
exports.monthly_report = monthly_report;
exports.parse_museum = parse_museum;
exports.parse_patron = parse_patron;
exports.pickup_reminders_due = pickup_reminders_due;
exports.purge = purge;
exports.remove_closure = remove_closure;
exports.reservation_from_cancel_token = reservation_from_cancel_token;
exports.reserve = reserve;
exports.set_coupons_left = set_coupons_left;
exports.set_status = set_status;
exports.today = today;
exports.update_museum = update_museum;
exports.walk_in = walk_in;
exports.weekday = weekday;
