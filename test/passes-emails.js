const assert = require("node:assert");
const config = require("config");
const fs = require("node:fs");
const path = require("node:path");
const Emails = require("../lib/readathon-emails");
const Mailer = require("../lib/mailer");
const Passes = require("../lib/passes");
const PassEmails = require("../lib/passes-emails");
const Worker = require("../bin/passes-worker");
const {DatabaseSync} = require("node:sqlite");
const {after, suite, test} = require("node:test");

const SETTINGS = {...config.get("passes"), card_salt: "test-salt"};
const BOOKED_MS = Date.parse("2026-12-01T15:00:00Z");
// Sunday, December 6, 2026 in Claremont (Eastern time is UTC-5 in December)
const SUNDAY_8AM_MS = Date.parse("2026-12-06T13:00:00Z");
const SUNDAY_10AM_MS = Date.parse("2026-12-06T15:00:00Z");

function database() {
    const sqlite = new DatabaseSync(":memory:");
    const dirpath = path.join(__dirname, "..", "migrations");
    for(const file of fs.readdirSync(dirpath).filter(f => f.endsWith(".sql")).sort()) {
        sqlite.exec(fs.readFileSync(path.join(dirpath, file), "utf8"));
    }
    return sqlite;
}

function book(sqlite, slug, pickup_date, card = "12345", today_date = "2026-12-01", now_ms = BOOKED_MS) {
    return Passes.reserve(sqlite, {
        museum: Passes.get_museum_by_slug(sqlite, slug),
        pickup_date,
        patron: {card, name: "Pat Reader", email: `${card}@example.com`, phone: ""},
        today_date,
        now_ms,
        settings: SETTINGS,
    }).reservation;
}

function emails(sqlite) {
    return sqlite.prepare("SELECT kind, to_address, subject, status, text FROM emails ORDER BY email_id").all();
}

after(() => Mailer.set_transport(undefined));

suite("lib/passes-emails.js", () => {
    test("the pass emails are in the email previews", async () => {
        const ids = Emails.preview_list().map(p => p.id);
        for(const id of ["passes-confirmation", "passes-pickup-reminder", "passes-due-reminder"]) {
            assert.ok(ids.includes(id), id);
            const {message} = await Emails.preview(id);
            assert.ok(message.subject && message.html && message.text, id);
        }
        // The read-a-thon's are still there
        assert.ok(ids.includes("sign-in"));
    });

    test("a pass confirmation gives the due date; a coupon's doesn't", async () => {
        const physical = (await Emails.preview("passes-confirmation", "physical")).message;
        assert.match(physical.text, /due back on Tuesday, December 15/);
        assert.match(physical.text, /ending in 1234/);
        assert.match(physical.text, /\/passes\/cancel\//);
        const coupon = (await Emails.preview("passes-confirmation", "coupon")).message;
        assert.doesNotMatch(coupon.text, /due back/);
        assert.match(coupon.text, /yours to keep/);
    });

    test("sending a confirmation records it once, with a working cancel link", async () => {
        Mailer.set_transport(null);
        const sqlite = database();
        const reservation = book(sqlite, "vins", "2026-12-07");
        const result = await PassEmails.send(sqlite, "confirmation", reservation, BOOKED_MS);
        assert.strictEqual(result.status, "outbox");
        const [email] = emails(sqlite);
        assert.strictEqual(email.kind, "passes-confirmation");
        assert.strictEqual(email.to_address, "12345@example.com");
        assert.match(email.subject, /Vermont Institute/);
        const token = /\/passes\/cancel\/(\S+)/.exec(email.text)[1];
        assert.strictEqual(Passes.reservation_from_cancel_token(sqlite, token, BOOKED_MS).reservation_id, reservation.reservation_id);
        assert.strictEqual(Passes.get_reservation(sqlite, reservation.reservation_id).confirmation_ms, BOOKED_MS);
    });

    test("an email that fails isn't recorded as sent, so it's tried again", async () => {
        Mailer.set_transport({sendMail: async () => { throw new Error("mail server down"); }});
        const sqlite = database();
        const reservation = book(sqlite, "vins", "2026-12-07");
        const result = await PassEmails.send(sqlite, "confirmation", reservation, BOOKED_MS);
        assert.strictEqual(result.status, "failed");
        assert.strictEqual(Passes.get_reservation(sqlite, reservation.reservation_id).confirmation_ms, null);
        Mailer.set_transport(null);
    });
});

suite("bin/passes-worker.js", () => {
    test("knows the hour in Claremont", () => {
        assert.strictEqual(Worker.local_hour(SUNDAY_8AM_MS), 8);
        assert.strictEqual(Worker.local_hour(Date.parse("2026-12-07T04:30:00Z")), 23);
    });

    test("sends pickup reminders from the reminder hour on, once each", async () => {
        Mailer.set_transport(null);
        const sqlite = database();
        book(sqlite, "vins", "2026-12-07");
        const early = await Worker.run_once(sqlite, SUNDAY_8AM_MS, SETTINGS);
        assert.strictEqual(early.pickup_reminders, 0);
        const later = await Worker.run_once(sqlite, SUNDAY_10AM_MS, SETTINGS);
        assert.strictEqual(later.pickup_reminders, 1);
        const again = await Worker.run_once(sqlite, SUNDAY_10AM_MS + 10 * 60 * 1000, SETTINGS);
        assert.strictEqual(again.pickup_reminders, 0);
        assert.deepStrictEqual(emails(sqlite).map(e => e.kind), ["passes-pickup-reminder"]);
    });

    test("sends due reminders and marks missed pickups as no-shows", async () => {
        Mailer.set_transport(null);
        const sqlite = database();
        // Picked up Thursday the 3rd, due Monday the 7th
        const out = book(sqlite, "vins", "2026-12-03", "11111");
        Passes.set_status(sqlite, out.reservation_id, "picked_up", {today_date: "2026-12-03"});
        // Never picked up on Saturday the 5th
        const missed = book(sqlite, "billings-farm", "2026-12-05", "22222");
        const done = await Worker.run_once(sqlite, SUNDAY_10AM_MS, SETTINGS);
        assert.strictEqual(done.due_reminders, 1);
        assert.strictEqual(done.no_shows, 1);
        assert.strictEqual(Passes.get_reservation(sqlite, missed.reservation_id).status, "no_show");
        const [email] = emails(sqlite);
        assert.strictEqual(email.kind, "passes-due-reminder");
        assert.match(email.text, /Monday, December 7/);
    });

    test("deletes old reservations", async () => {
        Mailer.set_transport(null);
        const sqlite = database();
        const reservation = book(sqlite, "vins", "2026-12-07");
        Passes.set_status(sqlite, reservation.reservation_id, "cancelled");
        const done = await Worker.run_once(sqlite, Date.parse("2027-01-08T15:00:00Z"), SETTINGS);
        assert.strictEqual(done.purged, 1);
    });
});
