// Museum pass emails: the confirmation (with a cancel link), a reminder the day before pickup, and one the
// day before a physical pass is due. In the Friends' look (views/emails/layouts/friends.hbs), and listed
// with sample details in the email previews at /plan/emails.
const config = require("config");
const {render} = require("./readathon-emails");
const Passes = require("./passes");

const APP = config.get("app");
const SETTINGS = config.get("passes");
const SITE_URL = `${APP.protocol}://${APP.domain}`;
const BASE_URL = `${SITE_URL}/${APP.mounts.passes}`;

function cancel_link(reservation, now_ms = Date.now()) {
    return `${BASE_URL}/cancel/${Passes.cancel_token(reservation, now_ms)}`;
}

// What every pass email can show. details: {name, museum, pickup_date, due_date, card_last4, cancel_link}
function context(details) {
    const {museum} = details;
    return {
        first_name: String(details.name ?? "").split(" ")[0],
        museum_name: museum.name,
        is_coupon: museum.is_coupon,
        benefit: museum.benefit,
        instructions: museum.instructions,
        hours_note: museum.hours_note,
        website: museum.website,
        museum_address: museum.address,
        museum_phone: museum.phone,
        pickup: Passes.long_date(details.pickup_date),
        due: details.due_date ? Passes.long_date(details.due_date) : null,
        card_last4: details.card_last4,
        cancel_link: details.cancel_link ?? null,
        library_name: SETTINGS.library_name,
        library_address: SETTINGS.library_address,
        library_phone: SETTINGS.library_phone,
        passes_url: BASE_URL,
    };
}

// ---------- the emails ----------
// Each takes plain details (not the database) so the previews can use sample ones.

function confirmation(details) {
    const c = context(details);
    return render("passes-confirmation", `You're set: ${c.museum_name}`,
        `Pick up your ${c.is_coupon ? "coupon" : "pass"} at the ${c.library_name} on ${c.pickup}.`, c, "friends");
}

function pickup_reminder(details) {
    const c = context(details);
    return render("passes-pickup-reminder", `Tomorrow: pick up your ${c.museum_name} ${c.is_coupon ? "coupon" : "pass"}`,
        `It's waiting at the ${c.library_name} desk on ${c.pickup}.`, c, "friends");
}

function due_reminder(details) {
    const c = context(details);
    return render("passes-due-reminder", `Your ${c.museum_name} pass is due tomorrow`,
        `Please bring it back to the ${c.library_name} by ${c.due}.`, c, "friends");
}

// ---------- from the database ----------

function details_for(sqlite, reservation, now_ms = Date.now()) {
    return {
        name: reservation.name,
        museum: Passes.get_museum(sqlite, reservation.museum_id),
        pickup_date: reservation.pickup_date,
        due_date: reservation.due_date,
        card_last4: reservation.card_last4,
        cancel_link: reservation.status === "reserved" ? cancel_link(reservation, now_ms) : null,
    };
}

const KINDS = {
    confirmation: {build: confirmation, kind: "passes-confirmation", column: "confirmation_ms"},
    pickup_reminder: {build: pickup_reminder, kind: "passes-pickup-reminder", column: "pickup_reminder_ms"},
    due_reminder: {build: due_reminder, kind: "passes-due-reminder", column: "due_reminder_ms"},
};

// Sends one of the emails above for a reservation and notes it was sent, so it goes once. An email that
// fails to send isn't noted, so the worker tries again later. Returns Mailer.send's result.
async function send(sqlite, which, reservation, now_ms = Date.now()) {
    const Mailer = require("./mailer");
    const {build, kind, column} = KINDS[which];
    const message = await build(details_for(sqlite, reservation, now_ms));
    const result = await Mailer.send(sqlite, {...message, to: reservation.email, kind}, now_ms);
    if(result.status !== "failed") {
        Passes.mark_emailed(sqlite, reservation.reservation_id, column, now_ms);
    }
    return result;
}

// ---------- previews ----------

const SAMPLE_PHYSICAL = {
    name: "Pat Reader",
    museum: {
        name: "Billings Farm & Museum",
        is_coupon: false,
        benefit: "Free general admission for up to 4 people (ages 3 and up). Doesn't cover programs, events, or workshops.",
        instructions: "Show the pass at the Billings Farm admission desk.",
        hours_note: "Open weekends and select days in winter. Check the Billings Farm website.",
        website: "https://billingsfarm.org",
        address: "69 Old River Rd, Woodstock, VT 05091",
        phone: "802-457-2355",
    },
    pickup_date: "2026-12-12",
    due_date: "2026-12-15",
    card_last4: "1234",
    cancel_link: `${BASE_URL}/cancel/sample-link-for-preview`,
};
const SAMPLE_COUPON = {
    ...SAMPLE_PHYSICAL,
    museum: {
        name: "American Precision Museum",
        is_coupon: true,
        benefit: "One visit for a family (up to 2 adults and their children under 18).",
        instructions: "This is a coupon: hand it in at the museum. Nothing comes back to the library.",
        hours_note: "Open daily May through October, and weekdays November through April.",
        website: "https://americanprecision.org",
        address: "196 Main Street, Windsor, VT 05089",
        phone: "802-674-5781",
    },
    due_date: null,
};
const SAMPLE_VARIANTS = [
    {id: "physical", name: "A pass that comes back"},
    {id: "coupon", name: "A coupon"},
];
const sample = variant => variant === "coupon" ? SAMPLE_COUPON : SAMPLE_PHYSICAL;

const PREVIEWS = [
    {
        id: "passes-confirmation",
        name: "Museum pass: confirmation",
        when: "Someone reserves a museum pass, online or at the desk.",
        variants: SAMPLE_VARIANTS,
        build: variant => confirmation(sample(variant)),
    },
    {
        id: "passes-pickup-reminder",
        name: "Museum pass: pickup reminder",
        when: "The day before pickup (not for reservations made that day).",
        variants: SAMPLE_VARIANTS,
        build: variant => pickup_reminder(sample(variant)),
    },
    {
        id: "passes-due-reminder",
        name: "Museum pass: due tomorrow",
        when: "The day before a pass that comes back is due.",
        variants: [SAMPLE_VARIANTS[0]],
        build: () => due_reminder({...SAMPLE_PHYSICAL, cancel_link: null}),
    },
];

exports.PREVIEWS = PREVIEWS;
exports.cancel_link = cancel_link;
exports.confirmation = confirmation;
exports.details_for = details_for;
exports.due_reminder = due_reminder;
exports.pickup_reminder = pickup_reminder;
exports.send = send;
