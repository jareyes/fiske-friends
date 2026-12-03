const assert = require("node:assert");
const config = require("config");
const fs = require("node:fs");
const path = require("node:path");
const Passes = require("../lib/passes");
const {DatabaseSync} = require("node:sqlite");
const {suite, test} = require("node:test");

// December 2026: Thursday the 3rd is "today". Sundays (library closed) are the 6th, 13th, 20th and 27th.
const TODAY = "2026-12-03";
const NOW_MS = Date.parse("2026-12-03T15:00:00Z");
const EARLIER_MS = Date.parse("2026-12-01T15:00:00Z");
const SETTINGS = {...config.get("passes"), card_salt: "test-salt"};

function database() {
    const sqlite = new DatabaseSync(":memory:");
    const dirpath = path.join(__dirname, "..", "migrations");
    for(const file of fs.readdirSync(dirpath).filter(f => f.endsWith(".sql")).sort()) {
        sqlite.exec(fs.readFileSync(path.join(dirpath, file), "utf8"));
    }
    return sqlite;
}

function patron(card = "12345", extra = {}) {
    return {card, name: "Pat Reader", email: "pat@example.com", phone: "603-555-0100", ...extra};
}

function book(sqlite, slug, pickup_date, options = {}) {
    return Passes.reserve(sqlite, {
        museum: Passes.get_museum_by_slug(sqlite, slug),
        pickup_date,
        patron: options.patron ?? patron(options.card),
        source: options.source ?? "online",
        override_limits: options.override_limits ?? false,
        today_date: options.today_date ?? TODAY,
        now_ms: options.now_ms ?? NOW_MS,
        settings: SETTINGS,
    });
}

function check(sqlite, slug, date, today_date = TODAY) {
    return Passes.check_pickup(sqlite, Passes.get_museum_by_slug(sqlite, slug), date, today_date, SETTINGS);
}

suite("lib/passes.js dates", () => {
    test("adds days across months and daylight saving time", () => {
        assert.strictEqual(Passes.add_days("2026-12-30", 3), "2027-01-02");
        assert.strictEqual(Passes.add_days("2027-03-13", 1), "2027-03-14");
        assert.strictEqual(Passes.days_between("2026-12-03", "2027-01-02"), 30);
    });

    test("checks dates", () => {
        assert.ok(Passes.is_date("2026-12-03"));
        assert.ok(!Passes.is_date("2026-02-30"));
        assert.ok(!Passes.is_date("12/03/2026"));
    });

    test("today is in the library's time zone", () => {
        // 11:30pm in Claremont is already tomorrow in UTC
        assert.strictEqual(Passes.today(Date.parse("2026-12-04T04:30:00Z")), "2026-12-03");
    });

    test("labels dates", () => {
        assert.strictEqual(Passes.label_date("2026-12-05"), "Sat, Dec 5");
        assert.strictEqual(Passes.long_date("2026-12-05"), "Saturday, December 5");
    });
});

suite("lib/passes.js library hours and seasons", () => {
    test("the library is closed Sundays and on added closures", () => {
        const sqlite = database();
        assert.ok(Passes.is_library_open(sqlite, "2026-12-05", SETTINGS));
        assert.ok(!Passes.is_library_open(sqlite, "2026-12-06", SETTINGS));
        assert.ok(Passes.add_closure(sqlite, "2026-12-24", "Christmas Eve").ok);
        assert.ok(!Passes.is_library_open(sqlite, "2026-12-24", SETTINGS));
        assert.deepStrictEqual(Passes.list_closures(sqlite, TODAY), [{date: "2026-12-24", note: "Christmas Eve"}]);
        Passes.remove_closure(sqlite, "2026-12-24");
        assert.ok(Passes.is_library_open(sqlite, "2026-12-24", SETTINGS));
    });

    test("due dates are 3 days after pickup, moved past closed days", () => {
        const sqlite = database();
        assert.strictEqual(Passes.due_date(sqlite, "2026-12-07", SETTINGS), "2026-12-10");
        // Thursday + 3 is Sunday, so Monday
        assert.strictEqual(Passes.due_date(sqlite, "2026-12-10", SETTINGS), "2026-12-14");
        Passes.add_closure(sqlite, "2026-12-14");
        assert.strictEqual(Passes.due_date(sqlite, "2026-12-10", SETTINGS), "2026-12-15");
    });

    test("seasons, including ones that wrap the new year", () => {
        const summer = {season_start: "06-01", season_end: "10-31"};
        const winter = {season_start: "11-01", season_end: "04-30"};
        assert.ok(Passes.in_season(summer, "2027-06-01"));
        assert.ok(!Passes.in_season(summer, "2026-12-05"));
        assert.ok(Passes.in_season(winter, "2026-12-05"));
        assert.ok(Passes.in_season(winter, "2027-04-30"));
        assert.ok(!Passes.in_season(winter, "2027-05-01"));
        assert.ok(Passes.in_season({season_start: null, season_end: null}, "2027-05-01"));
    });
});

suite("lib/passes.js which dates can be reserved", () => {
    test("not Sundays, past dates, too far ahead, out of season, or inactive museums", () => {
        const sqlite = database();
        assert.strictEqual(check(sqlite, "vins", "2026-12-06").reason, "closed");
        assert.strictEqual(check(sqlite, "vins", "2026-12-02").reason, "past");
        assert.ok(check(sqlite, "vins", "2027-01-02").ok);
        assert.strictEqual(check(sqlite, "vins", "2027-01-04").reason, "too_far");
        assert.strictEqual(check(sqlite, "fort-at-no-4", "2026-12-05").reason, "season");
        const vins = Passes.get_museum_by_slug(sqlite, "vins");
        Passes.update_museum(sqlite, vins.museum_id, {is_active: 0});
        assert.strictEqual(check(sqlite, "vins", "2026-12-05").reason, "inactive");
    });

    test("today can be reserved", () => {
        const sqlite = database();
        const result = check(sqlite, "vins", TODAY);
        assert.ok(result.ok);
        // Thursday + 3 is Sunday: due Monday
        assert.strictEqual(result.due_date, "2026-12-07");
    });

    test("a reserved pass blocks its loan plus a one-day gap", () => {
        const sqlite = database();
        // Monday the 7th, due Thursday the 10th, free again Friday the 11th
        assert.ok(book(sqlite, "vins", "2026-12-07").ok);
        assert.strictEqual(check(sqlite, "vins", "2026-12-10").reason, "taken");
        assert.strictEqual(check(sqlite, "vins", "2026-12-08").reason, "taken");
        // Friday the 4th would be due Monday the 7th, and the gap runs into this loan
        assert.strictEqual(check(sqlite, "vins", "2026-12-04").reason, "taken");
        assert.ok(check(sqlite, "vins", "2026-12-11").ok);
        // Other museums aren't affected
        assert.ok(check(sqlite, "billings-farm", "2026-12-08").ok);
    });

    test("with no gap, the pass can go out again the day it's due", () => {
        const sqlite = database();
        assert.ok(book(sqlite, "vins", "2026-12-07").ok);
        const no_gap = {...SETTINGS, gap_days: 0};
        const vins = Passes.get_museum_by_slug(sqlite, "vins");
        assert.ok(Passes.check_pickup(sqlite, vins, "2026-12-10", TODAY, no_gap).ok);
    });

    test("two copies of a pass allow two overlapping loans", () => {
        const sqlite = database();
        const vins = Passes.get_museum_by_slug(sqlite, "vins");
        Passes.update_museum(sqlite, vins.museum_id, {copies: 2});
        assert.ok(book(sqlite, "vins", "2026-12-07", {card: "11111"}).ok);
        assert.ok(check(sqlite, "vins", "2026-12-08").ok);
        assert.ok(book(sqlite, "vins", "2026-12-08", {card: "22222"}).ok);
        assert.strictEqual(check(sqlite, "vins", "2026-12-09").reason, "taken");
    });

    test("a pass returned early frees up early", () => {
        const sqlite = database();
        const {reservation} = book(sqlite, "vins", "2026-12-07");
        Passes.set_status(sqlite, reservation.reservation_id, "picked_up", {today_date: "2026-12-07"});
        Passes.set_status(sqlite, reservation.reservation_id, "returned", {today_date: "2026-12-08"});
        assert.strictEqual(check(sqlite, "vins", "2026-12-08", "2026-12-08").reason, "taken");
        assert.ok(check(sqlite, "vins", "2026-12-09", "2026-12-08").ok);
    });

    test("an overdue pass stays blocked until it comes back", () => {
        const sqlite = database();
        const {reservation} = book(sqlite, "vins", "2026-12-07");
        Passes.set_status(sqlite, reservation.reservation_id, "picked_up", {today_date: "2026-12-07"});
        // Due the 10th, still out on Saturday the 12th
        assert.strictEqual(check(sqlite, "vins", "2026-12-12", "2026-12-12").reason, "taken");
        assert.ok(check(sqlite, "vins", "2026-12-14", "2026-12-12").ok);
    });

    test("a missed pickup stops blocking the next day", () => {
        const sqlite = database();
        assert.ok(book(sqlite, "vins", "2026-12-07").ok);
        assert.ok(check(sqlite, "vins", "2026-12-08", "2026-12-08").ok);
    });

    test("the calendar covers today through 30 days ahead", () => {
        const sqlite = database();
        const days = Passes.calendar(sqlite, Passes.get_museum_by_slug(sqlite, "vins"), TODAY, SETTINGS);
        assert.strictEqual(days.length, 31);
        assert.strictEqual(days[0].date, TODAY);
        assert.strictEqual(days.at(-1).date, "2027-01-02");
        assert.strictEqual(days.find(d => d.date === "2026-12-06").reason, "closed");
        assert.strictEqual(days.find(d => d.date === "2026-12-07").due_date, "2026-12-10");
    });
});

suite("lib/passes.js per-card limits", () => {
    test("one reservation at a time per card", () => {
        const sqlite = database();
        assert.ok(book(sqlite, "vins", "2026-12-07").ok);
        const second = book(sqlite, "billings-farm", "2026-12-12");
        assert.ok(!second.ok);
        assert.match(second.message, /1 museum pass reserved/);
        // Spaces and dashes don't make it a different card
        assert.ok(!book(sqlite, "billings-farm", "2026-12-12", {card: "12-345"}).ok);
        assert.ok(book(sqlite, "billings-farm", "2026-12-12", {card: "99999"}).ok);
    });

    test("a cancelled reservation doesn't count", () => {
        const sqlite = database();
        const {reservation} = book(sqlite, "vins", "2026-12-07");
        Passes.set_status(sqlite, reservation.reservation_id, "cancelled");
        assert.ok(book(sqlite, "vins", "2026-12-08").ok);
    });

    test("the same museum once every 30 days, other museums any time", () => {
        const sqlite = database();
        const {reservation} = book(sqlite, "vins", "2026-12-07");
        Passes.set_status(sqlite, reservation.reservation_id, "picked_up", {today_date: "2026-12-07"});
        Passes.set_status(sqlite, reservation.reservation_id, "returned", {today_date: "2026-12-09"});
        const again = book(sqlite, "vins", "2026-12-21", {today_date: "2026-12-09"});
        assert.ok(!again.ok);
        assert.match(again.message, /once every 30 days/);
        assert.ok(book(sqlite, "billings-farm", "2026-12-21", {today_date: "2026-12-09"}).ok);
    });

    test("staff can override the limits for desk bookings, but not online", () => {
        const sqlite = database();
        assert.ok(book(sqlite, "vins", "2026-12-07").ok);
        assert.ok(!book(sqlite, "billings-farm", "2026-12-12", {override_limits: true}).ok);
        assert.ok(book(sqlite, "billings-farm", "2026-12-12", {source: "desk", override_limits: true}).ok);
    });

    test("the card number itself isn't stored", () => {
        const sqlite = database();
        const {reservation} = book(sqlite, "vins", "2026-12-07", {card: "2003451234"});
        assert.strictEqual(reservation.card_last4, "1234");
        const row = sqlite.prepare("SELECT * FROM pass_reservations").get();
        assert.ok(!JSON.stringify(row).includes("2003451234"));
        assert.strictEqual(row.card_hash, Passes.card_hash("2003451234", SETTINGS));
    });
});

suite("lib/passes.js coupons", () => {
    test("coupons are counted, held for reservations, and used up at pickup", () => {
        const sqlite = database();
        const apm = Passes.get_museum_by_slug(sqlite, "american-precision");
        assert.strictEqual(apm.coupons_left, 5);
        Passes.set_coupons_left(sqlite, apm.museum_id, 1);
        const {reservation} = book(sqlite, "american-precision", "2026-12-07");
        assert.strictEqual(reservation.due_date, null);
        assert.strictEqual(check(sqlite, "american-precision", "2026-12-08").reason, "sold_out");
        Passes.set_status(sqlite, reservation.reservation_id, "picked_up", {today_date: "2026-12-07"});
        assert.strictEqual(Passes.get_museum(sqlite, apm.museum_id).coupons_left, 0);
        assert.strictEqual(check(sqlite, "american-precision", "2026-12-08", "2026-12-07").reason, "sold_out");
        const returned = Passes.set_status(sqlite, reservation.reservation_id, "returned");
        assert.ok(!returned.ok);
    });

    test("a picked-up coupon doesn't count as an active reservation", () => {
        const sqlite = database();
        const {reservation} = book(sqlite, "american-precision", "2026-12-04");
        Passes.set_status(sqlite, reservation.reservation_id, "picked_up", {today_date: "2026-12-04"});
        assert.ok(book(sqlite, "vins", "2026-12-07", {today_date: "2026-12-04"}).ok);
    });

    test("cancelling frees the coupon", () => {
        const sqlite = database();
        const apm = Passes.get_museum_by_slug(sqlite, "american-precision");
        Passes.set_coupons_left(sqlite, apm.museum_id, 1);
        const {reservation} = book(sqlite, "american-precision", "2026-12-07");
        Passes.set_status(sqlite, reservation.reservation_id, "cancelled");
        assert.ok(check(sqlite, "american-precision", "2026-12-08").ok);
    });

    test("rejects nonsense coupon counts", () => {
        const sqlite = database();
        const apm = Passes.get_museum_by_slug(sqlite, "american-precision");
        assert.ok(!Passes.set_coupons_left(sqlite, apm.museum_id, "-1").ok);
        assert.ok(!Passes.set_coupons_left(sqlite, apm.museum_id, "lots").ok);
    });
});

suite("lib/passes.js the desk", () => {
    test("status changes only go forward", () => {
        const sqlite = database();
        const {reservation} = book(sqlite, "vins", "2026-12-07");
        const id = reservation.reservation_id;
        assert.ok(!Passes.set_status(sqlite, id, "returned").ok);
        assert.ok(Passes.set_status(sqlite, id, "picked_up", {today_date: "2026-12-07"}).ok);
        assert.ok(!Passes.set_status(sqlite, id, "cancelled").ok);
        const done = Passes.set_status(sqlite, id, "returned", {today_date: "2026-12-09"});
        assert.strictEqual(done.reservation.returned_date, "2026-12-09");
        assert.ok(!Passes.set_status(sqlite, 9999, "returned").ok);
    });

    test("walk-ins go straight out and block the calendar", () => {
        const sqlite = database();
        const vins = Passes.get_museum_by_slug(sqlite, "vins");
        const {reservation} = Passes.walk_in(sqlite, {museum: vins, today_date: TODAY, now_ms: NOW_MS, settings: SETTINGS});
        assert.strictEqual(reservation.status, "picked_up");
        assert.strictEqual(reservation.source, "walk_in");
        assert.strictEqual(reservation.card_last4, null);
        assert.strictEqual(check(sqlite, "vins", "2026-12-05").reason, "taken");
        assert.ok(!Passes.walk_in(sqlite, {museum: vins, today_date: TODAY, settings: SETTINGS}).ok);
    });

    test("a walk-in coupon comes out of the drawer", () => {
        const sqlite = database();
        const apm = Passes.get_museum_by_slug(sqlite, "american-precision");
        Passes.walk_in(sqlite, {museum: apm, today_date: TODAY, settings: SETTINGS});
        assert.strictEqual(Passes.get_museum(sqlite, apm.museum_id).coupons_left, 4);
    });

    test("the desk lists pickups, missed pickups, passes out and upcoming reservations", () => {
        const sqlite = database();
        book(sqlite, "vins", "2026-12-07", {card: "11111"});
        book(sqlite, "billings-farm", "2026-12-04", {card: "22222"});
        book(sqlite, "mcauliffe-shepard", "2026-12-05", {card: "33333"});
        const {reservation} = book(sqlite, "american-precision", "2026-12-03", {card: "44444"});
        Passes.set_status(sqlite, reservation.reservation_id, "picked_up");
        const billings = Passes.desk(sqlite, "2026-12-04", SETTINGS).pickups[0];
        Passes.set_status(sqlite, billings.reservation_id, "picked_up", {today_date: "2026-12-04"});

        const view = Passes.desk(sqlite, "2026-12-08", SETTINGS);
        assert.deepStrictEqual(view.pickups.map(r => r.museum_slug), []);
        assert.deepStrictEqual(view.missed.map(r => r.museum_slug), ["mcauliffe-shepard", "vins"]);
        // Coupons aren't "out"; Billings was due Monday the 7th
        assert.deepStrictEqual(view.out.map(r => [r.museum_slug, r.is_overdue]), [["billings-farm", true]]);
        assert.deepStrictEqual(Passes.desk(sqlite, "2026-12-05", SETTINGS).upcoming.map(r => r.museum_slug), ["vins"]);
    });

    test("missed pickups become no-shows", () => {
        const sqlite = database();
        const {reservation} = book(sqlite, "vins", "2026-12-07");
        assert.strictEqual(Passes.expire_missed(sqlite, "2026-12-07"), 0);
        assert.strictEqual(Passes.expire_missed(sqlite, "2026-12-08"), 1);
        assert.strictEqual(Passes.get_reservation(sqlite, reservation.reservation_id).status, "no_show");
    });

    test("checks the museum form", () => {
        const good = Passes.parse_museum({name: " VINS ", copies: "2", replacement_usd: "$250", season_start: "06-01",
            season_end: "10-31", website: "https://vinsweb.org", is_active: "on"});
        assert.deepStrictEqual(good.errors, []);
        assert.strictEqual(good.fields.name, "VINS");
        assert.strictEqual(good.fields.copies, 2);
        assert.strictEqual(good.fields.replacement_usd, 250);
        assert.strictEqual(good.fields.is_active, 1);
        const year_round = Passes.parse_museum({name: "VINS", season_start: "", season_end: ""});
        assert.strictEqual(year_round.fields.season_start, null);
        const bad = Passes.parse_museum({name: "", copies: "x", season_start: "June", season_end: "", website: "vins.org"});
        assert.strictEqual(bad.errors.length, 4);
    });
});

suite("lib/passes.js the reservation form", () => {
    test("accepts a card, name, email and optional phone, and tidies them", () => {
        const {errors, patron: p} = Passes.parse_patron({card: " 12 345 ", name: "  Pat   Reader ", email: "Pat@Example.com", phone: ""}, SETTINGS);
        assert.deepStrictEqual(errors, []);
        assert.deepStrictEqual(p, {card: "12345", name: "Pat Reader", email: "pat@example.com", phone: ""});
    });

    test("staff can leave out the email for someone who called", () => {
        const body = {card: "12345", name: "Pat", email: "", phone: "603-555-0100"};
        assert.strictEqual(Passes.parse_patron(body, SETTINGS).errors.length, 1);
        assert.deepStrictEqual(Passes.parse_patron(body, SETTINGS, {email_required: false}).errors, []);
        assert.strictEqual(Passes.parse_patron({...body, email: "nope"}, SETTINGS, {email_required: false}).errors.length, 1);
    });

    test("explains what's missing", () => {
        const {errors} = Passes.parse_patron({card: "abc", name: "", email: "nope", phone: "12"}, SETTINGS);
        assert.strictEqual(errors.length, 4);
    });
});

suite("lib/passes.js emails and reminders", () => {
    test("pickup reminders go the day before, once, and not for reservations made today", () => {
        const sqlite = database();
        const early = book(sqlite, "vins", "2026-12-07", {card: "11111", now_ms: EARLIER_MS, today_date: "2026-12-01"}).reservation;
        // Booked Sunday the 6th, the day the reminders go out: its confirmation just went
        book(sqlite, "billings-farm", "2026-12-07", {card: "22222", now_ms: Date.parse("2026-12-06T15:00:00Z"), today_date: "2026-12-06"});
        // Saturday the 5th: Monday's pickup isn't tomorrow
        assert.deepStrictEqual(Passes.pickup_reminders_due(sqlite, "2026-12-05"), []);
        const due = Passes.pickup_reminders_due(sqlite, "2026-12-06");
        assert.deepStrictEqual(due.map(r => r.reservation_id), [early.reservation_id]);
        Passes.mark_emailed(sqlite, early.reservation_id, "pickup_reminder_ms");
        assert.deepStrictEqual(Passes.pickup_reminders_due(sqlite, "2026-12-06"), []);
    });

    test("due reminders go the day before a physical pass is due", () => {
        const sqlite = database();
        const {reservation} = book(sqlite, "vins", "2026-12-07");
        Passes.set_status(sqlite, reservation.reservation_id, "picked_up", {today_date: "2026-12-07"});
        assert.deepStrictEqual(Passes.due_reminders_due(sqlite, "2026-12-08"), []);
        assert.strictEqual(Passes.due_reminders_due(sqlite, "2026-12-09").length, 1);
        Passes.mark_emailed(sqlite, reservation.reservation_id, "due_reminder_ms");
        assert.strictEqual(Passes.due_reminders_due(sqlite, "2026-12-09").length, 0);
        assert.throws(() => Passes.mark_emailed(sqlite, 1, "name"));
    });

    test("cancel links work until the pickup day is over, and can't be forged", () => {
        const sqlite = database();
        const {reservation} = book(sqlite, "vins", "2026-12-07");
        const token = Passes.cancel_token(reservation, NOW_MS, TODAY);
        assert.strictEqual(Passes.reservation_from_cancel_token(sqlite, token, NOW_MS).reservation_id, reservation.reservation_id);
        assert.strictEqual(Passes.reservation_from_cancel_token(sqlite, token, Date.parse("2026-12-10T12:00:00Z")), null);
        assert.strictEqual(Passes.reservation_from_cancel_token(sqlite, `${token}x`, NOW_MS), null);
        assert.strictEqual(Passes.reservation_from_cancel_token(sqlite, "", NOW_MS), null);
    });
});

suite("lib/passes.js deleting old reservations", () => {
    test("finished reservations are deleted 30 days after pickup and kept as counts", () => {
        const sqlite = database();
        const vins = book(sqlite, "vins", "2026-12-07", {card: "11111"}).reservation;
        const billings = book(sqlite, "billings-farm", "2026-12-07", {card: "22222"}).reservation;
        const mcauliffe = book(sqlite, "mcauliffe-shepard", "2026-12-08", {card: "33333"}).reservation;
        Passes.set_status(sqlite, vins.reservation_id, "picked_up", {today_date: "2026-12-07"});
        Passes.set_status(sqlite, vins.reservation_id, "returned", {today_date: "2026-12-09"});
        // Billings is still out (very overdue), so it's kept
        Passes.set_status(sqlite, billings.reservation_id, "picked_up", {today_date: "2026-12-07"});
        Passes.set_status(sqlite, mcauliffe.reservation_id, "cancelled");

        assert.strictEqual(Passes.purge(sqlite, "2027-01-06", SETTINGS), 0);
        const before = Passes.monthly_report(sqlite);
        // 30 days after the 7th, then after the 8th
        assert.strictEqual(Passes.purge(sqlite, "2027-01-07", SETTINGS), 1);
        assert.strictEqual(Passes.purge(sqlite, "2027-01-08", SETTINGS), 1);
        const left = sqlite.prepare("SELECT reservation_id FROM pass_reservations").all().map(r => r.reservation_id);
        assert.deepStrictEqual(left, [billings.reservation_id]);
        // The report doesn't change when reservations are deleted
        assert.deepStrictEqual(Passes.monthly_report(sqlite), before);
        const vins_row = before.find(r => r.museum_name.startsWith("Vermont"));
        assert.deepStrictEqual({...vins_row, museum_id: undefined},
            {month: "2026-12", museum_id: undefined, reservations: 1, walk_ins: 0, picked_up: 1, no_shows: 0, cancelled: 0,
                museum_name: "Vermont Institute of Natural Science (VINS)"});
        assert.strictEqual(sqlite.prepare("SELECT * FROM pass_monthly_counts").all().length, 2);
    });
});
