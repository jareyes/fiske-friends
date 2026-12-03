// Museum passes. Mounted at /passes.
//
//   /passes                         the museums and how borrowing a pass works
//   /passes/:slug                   one museum: what the pass covers, and a calendar of pickup days
//   /passes/:slug/reserve?date=     the reservation form
//   /passes/reserved/:token         right after reserving: the details, and a way to cancel
//   /passes/cancel/:token           cancel a reservation (the link in the emails)
//
//   /passes/desk                    library desk staff (the passes or admin group): today's pickups, passes out,
//                                   missed pickups, upcoming reservations, walk-in checkouts
//   /passes/desk/reserve            book a pass for someone who called or came in
//   /passes/desk/museums            museum details and the coupon count
//   /passes/desk/closures           days the library is closed
//   /passes/desk/report             monthly counts
const config = require("config");
const FormGuard = require("../lib/form-guard");
const Group = require("../lib/group");
const middleware = require("../lib/middleware");
const Passes = require("../lib/passes");
const PassEmails = require("../lib/passes-emails");
const {Router} = require("express");
const Throttle = require("../lib/throttle");
const User = require("../lib/user");

const MOUNTS = config.get("app.mounts");
const SETTINGS = config.get("passes");
const BASE = `/${MOUNTS.passes}`;
const DESK = `${BASE}/desk`;
const PUBLIC_HEAD = '<link rel="stylesheet" href="/css/passes.css">';
const DESK_HEAD = '<link rel="stylesheet" href="/css/admin.css"><link rel="stylesheet" href="/css/passes.css">';
// Reservations from one place (a house, the library's public computers) in a day
const reserve_per_ip = new Throttle({per_day: 20});
// Templates get the passes settings as "rules": Express uses "settings" for the app's own settings (like
// where the views are), and a page that overrides it can't find its layout.

const STATUS_NAMES = {
    reserved: "Reserved",
    picked_up: "Picked up",
    returned: "Returned",
    no_show: "No-show",
    cancelled: "Cancelled",
};
const SOURCE_NAMES = {online: "Online", desk: "Booked at the desk", walk_in: "Walk-in"};
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October",
    "November", "December"];

// "June 1 to October 31", or null for year-round
function season_label(museum) {
    if(!museum.season_start) {
        return null;
    }
    const label = month_day => `${MONTHS[Number(month_day.slice(0, 2)) - 1]} ${Number(month_day.slice(3))}`;
    return `${label(museum.season_start)} to ${label(museum.season_end)}`;
}

function museum_view(sqlite, museum, today_date) {
    return {
        ...museum,
        season: season_label(museum),
        coupons_available: museum.is_coupon ? Math.max(Passes.coupons_available(sqlite, museum, today_date), 0) : null,
    };
}

function reservation_view(reservation, today_date = Passes.today()) {
    return {
        ...reservation,
        pickup_label: Passes.label_date(reservation.pickup_date),
        pickup_long: Passes.long_date(reservation.pickup_date),
        due_label: reservation.due_date ? Passes.label_date(reservation.due_date) : null,
        due_long: reservation.due_date ? Passes.long_date(reservation.due_date) : null,
        status_name: STATUS_NAMES[reservation.status],
        source_name: SOURCE_NAMES[reservation.source],
        is_reserved: reservation.status === "reserved",
        is_overdue: reservation.status === "picked_up" && !reservation.is_coupon && reservation.due_date < today_date,
    };
}

// The calendar as weeks of 7 days, Sunday first, with empty cells before the first day
function calendar_weeks(days) {
    const weeks = [];
    let week = new Array(Passes.weekday(days[0].date)).fill(null);
    days.forEach((day, i) => {
        const day_number = Number(day.date.slice(8));
        week.push({
            ...day,
            day_number,
            // The month's name on the first day shown, and on the 1st of a new month
            month: i === 0 || day_number === 1 ? MONTHS[Number(day.date.slice(5, 7)) - 1].slice(0, 3) : null,
        });
        if(week.length === 7) {
            weeks.push(week);
            week = [];
        }
    });
    if(week.length > 0) {
        weeks.push([...week, ...new Array(7 - week.length).fill(null)]);
    }
    return weeks;
}

// Sends the confirmation in the background, so the page doesn't wait on the mail server
function send_confirmation(sqlite, reservation) {
    if(!reservation.email) {
        return;
    }
    PassEmails.send(sqlite, "confirmation", reservation)
        .catch(err => console.error({event: "Passes.CONFIRMATION_FAILED", reservation_id: reservation.reservation_id,
            error: String(err?.message ?? err)}));
}

// A one-time message for the next page
function flash(req, text) {
    req.session.passes_message = text;
}

function take_flash(req) {
    const message = req.session.passes_message ?? null;
    delete req.session.passes_message;
    return message;
}

// ---------- patrons ----------

function home(req, res, next, sqlite) {
    try {
        const today_date = Passes.today();
        res.render("passes/home", {
            title: "Museum passes",
            head: PUBLIC_HEAD,
            museums: Passes.list_museums(sqlite, {active_only: true}).map(m => museum_view(sqlite, m, today_date)),
            rules: SETTINGS,
            message: take_flash(req),
        });
    }
    catch(err) {
        next(err);
    }
}

function show_museum(req, res, next, sqlite) {
    try {
        const museum = Passes.get_museum_by_slug(sqlite, req.params.slug);
        if(museum === null || !museum.is_active) {
            return res.redirect(BASE);
        }
        const today_date = Passes.today();
        const days = Passes.calendar(sqlite, museum, today_date);
        res.render("passes/museum", {
            title: museum.name,
            head: PUBLIC_HEAD,
            museum: museum_view(sqlite, museum, today_date),
            weeks: calendar_weeks(days),
            any_open: days.some(day => day.ok),
            rules: SETTINGS,
            message: take_flash(req),
        });
    }
    catch(err) {
        next(err);
    }
}

function show_reserve_form(res, sqlite, museum, pickup_date, check, locals = {}) {
    res.render("passes/reserve", {
        title: `Reserve: ${museum.name}`,
        head: PUBLIC_HEAD,
        museum: museum_view(sqlite, museum, Passes.today()),
        pickup_date,
        pickup_long: Passes.long_date(pickup_date),
        due_long: check.due_date ? Passes.long_date(check.due_date) : null,
        form_stamp: FormGuard.stamp(),
        form: {},
        ...locals,
    });
}

function reserve_form(req, res, next, sqlite) {
    try {
        const museum = Passes.get_museum_by_slug(sqlite, req.params.slug);
        if(museum === null || !museum.is_active) {
            return res.redirect(BASE);
        }
        const pickup_date = String(req.query.date ?? "");
        const check = Passes.check_pickup(sqlite, museum, pickup_date, Passes.today());
        if(!check.ok) {
            flash(req, check.message);
            return res.redirect(`${BASE}/${museum.slug}`);
        }
        show_reserve_form(res, sqlite, museum, pickup_date, check);
    }
    catch(err) {
        next(err);
    }
}

function reserve(req, res, next, sqlite) {
    try {
        const museum = Passes.get_museum_by_slug(sqlite, req.params.slug);
        if(museum === null || !museum.is_active) {
            return res.redirect(BASE);
        }
        const pickup_date = String(req.body.pickup_date ?? "");
        const today_date = Passes.today();
        const check = Passes.check_pickup(sqlite, museum, pickup_date, today_date);
        if(!check.ok) {
            flash(req, check.message);
            return res.redirect(`${BASE}/${museum.slug}`);
        }
        const {errors, patron} = Passes.parse_patron(req.body);
        const form = {card: req.body.card, name: patron.name, email: patron.email, phone: patron.phone};
        const again = (status, list) => {
            res.status(status);
            show_reserve_form(res, sqlite, museum, pickup_date, check, {errors: list, form});
        };
        const guard = FormGuard.check(req.body);
        if(guard === "honeypot") {
            console.log({event: "Passes.HONEYPOT"});
            return res.redirect(BASE);
        }
        if(guard === "too_fast") {
            return again(400, [FormGuard.TOO_FAST_MESSAGE]);
        }
        if(errors.length > 0) {
            return again(400, errors);
        }
        if(!reserve_per_ip.attempt(req.ip)) {
            console.log({event: "Passes.THROTTLED"});
            return again(429, [`That's a lot of reservations from one place today. Please call the library at ${SETTINGS.library_phone}.`]);
        }
        const result = Passes.reserve(sqlite, {museum, pickup_date, patron, source: "online", today_date});
        if(!result.ok) {
            return again(409, [result.message]);
        }
        console.log({event: "Passes.RESERVED", reservation_id: result.reservation.reservation_id, museum: museum.slug});
        send_confirmation(sqlite, result.reservation);
        res.redirect(`${BASE}/reserved/${Passes.cancel_token(result.reservation)}`);
    }
    catch(err) {
        next(err);
    }
}

// After reserving (mode "reserved") or from the cancel link in an email (mode "cancel")
function show_reservation(req, res, next, sqlite, mode) {
    try {
        const reservation = Passes.reservation_from_cancel_token(sqlite, req.params.token);
        res.render("passes/reservation", {
            title: mode === "reserved" ? "You're set" : "Your reservation",
            head: PUBLIC_HEAD,
            reservation: reservation && reservation_view(reservation),
            museum: reservation && museum_view(sqlite, Passes.get_museum(sqlite, reservation.museum_id), Passes.today()),
            token: req.params.token,
            just_reserved: mode === "reserved",
            asking_to_cancel: mode === "cancel",
            rules: SETTINGS,
        });
    }
    catch(err) {
        next(err);
    }
}

function cancel(req, res, next, sqlite) {
    try {
        const reservation = Passes.reservation_from_cancel_token(sqlite, req.params.token);
        if(reservation === null) {
            return res.redirect(`${BASE}/cancel/${encodeURIComponent(req.params.token)}`);
        }
        const result = Passes.set_status(sqlite, reservation.reservation_id, "cancelled");
        if(result.ok) {
            console.log({event: "Passes.CANCELLED", reservation_id: reservation.reservation_id, by: "patron"});
        }
        res.render("passes/reservation", {
            title: "Reservation cancelled",
            head: PUBLIC_HEAD,
            reservation: reservation_view(result.reservation ?? reservation),
            just_cancelled: result.ok,
            error: result.ok ? null : result.message,
            rules: SETTINGS,
        });
    }
    catch(err) {
        next(err);
    }
}

// ---------- the desk ----------

// Library desk staff, or the Friends' admins
function require_desk(sqlite) {
    return (req, res, next) => {
        try {
            const user_id = req.session.user?.user_id;
            if(User.has_permission(sqlite, user_id, Group.PASSES) || User.has_permission(sqlite, user_id, Group.ADMIN)) {
                return next();
            }
            console.log({event: "Passes.UNAUTHORIZED", url: req.originalUrl, user_id});
            return res.sendStatus(403);
        }
        catch(err) {
            next(err);
        }
    };
}

function desk_page(req, res, view, locals) {
    res.render(`passes/${view}`, {
        head: DESK_HEAD,
        message: take_flash(req),
        rules: SETTINGS,
        ...locals,
    });
}

function desk(req, res, next, sqlite) {
    try {
        const today_date = Passes.today();
        const lists = Passes.desk(sqlite, today_date);
        const view = list => list.map(r => reservation_view(r, today_date));
        const museums = Passes.list_museums(sqlite, {active_only: true}).map(m => museum_view(sqlite, m, today_date));
        desk_page(req, res, "desk", {
            title: "Museum pass desk",
            tab: "today",
            today_long: Passes.long_date(today_date),
            library_open: Passes.is_library_open(sqlite, today_date),
            pickups: view(lists.pickups),
            missed: view(lists.missed),
            out: view(lists.out),
            overdue_count: lists.out.filter(r => r.is_overdue).length,
            upcoming: view(lists.upcoming),
            museums,
            coupons: museums.filter(m => m.is_coupon),
        });
    }
    catch(err) {
        next(err);
    }
}

// Only back to a desk page
function back_url(req) {
    const back = String(req.body.back ?? "");
    return back.startsWith(`${DESK}`) && !back.startsWith("//") ? back : DESK;
}

const ACTION_MESSAGES = {
    picked_up: r => `Marked ${r.museum_name} as picked up${r.name ? ` by ${r.name}` : ""}${r.due_date ? `, due ${Passes.label_date(r.due_date)}` : ""}. Remember to check it out in Atriuum.`,
    returned: r => `Marked ${r.museum_name} as returned. Remember to check it in in Atriuum.`,
    no_show: r => `Marked ${r.name || "that reservation"} as a no-show for ${r.museum_name}.`,
    cancelled: r => `Cancelled ${r.name ? `${r.name}'s` : "the"} ${r.museum_name} reservation.`,
};

function desk_status(req, res, next, sqlite) {
    try {
        const status = String(req.body.status ?? "");
        if(ACTION_MESSAGES[status] === undefined) {
            return res.redirect(back_url(req));
        }
        const result = Passes.set_status(sqlite, Number(req.params.reservation_id), status);
        if(result.ok) {
            console.log({event: "Passes.STATUS", reservation_id: result.reservation.reservation_id, status,
                user_id: req.session.user?.user_id});
        }
        flash(req, result.ok ? ACTION_MESSAGES[status](result.reservation) : result.message);
        res.redirect(back_url(req));
    }
    catch(err) {
        next(err);
    }
}

function desk_walk_in(req, res, next, sqlite) {
    try {
        const museum = Passes.get_museum(sqlite, Number(req.body.museum_id));
        const patron = {card: req.body.card, name: req.body.name};
        const result = Passes.walk_in(sqlite, {museum, patron, staff_note: req.body.staff_note});
        if(result.ok) {
            console.log({event: "Passes.WALK_IN", reservation_id: result.reservation.reservation_id,
                user_id: req.session.user?.user_id});
            const r = result.reservation;
            flash(req, `${r.museum_name} is checked out${r.due_date ? `, due ${Passes.label_date(r.due_date)}` : ""}. Remember to check it out in Atriuum.`);
        }
        else {
            flash(req, `Couldn't check out ${museum?.name ?? "that pass"}: ${result.message}`);
        }
        res.redirect(DESK);
    }
    catch(err) {
        next(err);
    }
}

function show_desk_reserve(req, res, sqlite, locals = {}) {
    const today_date = Passes.today();
    desk_page(req, res, "desk-reserve", {
        title: "Reserve a pass for someone",
        tab: "reserve",
        museums: Passes.list_museums(sqlite, {active_only: true}),
        today_date,
        form: {museum_id: Number(req.query.museum_id) || null, pickup_date: today_date},
        ...locals,
    });
}

function desk_reserve_form(req, res, next, sqlite) {
    try {
        show_desk_reserve(req, res, sqlite);
    }
    catch(err) {
        next(err);
    }
}

function desk_reserve(req, res, next, sqlite) {
    try {
        const museum = Passes.get_museum(sqlite, Number(req.body.museum_id));
        const pickup_date = String(req.body.pickup_date ?? "");
        const {errors, patron} = Passes.parse_patron(req.body, SETTINGS, {email_required: false});
        const form = {...req.body, museum_id: museum?.museum_id ?? null, override_limits: !!req.body.override_limits};
        if(museum === null) {
            errors.unshift("Pick a museum.");
        }
        if(errors.length === 0) {
            const result = Passes.reserve(sqlite, {
                museum, pickup_date, patron, source: "desk", override_limits: !!req.body.override_limits,
                staff_note: req.body.staff_note,
            });
            if(result.ok) {
                const r = result.reservation;
                console.log({event: "Passes.RESERVED", reservation_id: r.reservation_id, museum: museum.slug, source: "desk",
                    user_id: req.session.user?.user_id});
                send_confirmation(sqlite, r);
                flash(req, `Reserved ${r.museum_name} for ${r.name}, pickup ${Passes.label_date(r.pickup_date)}.${r.email ? " A confirmation email is on its way." : ""}`);
                return res.redirect(DESK);
            }
            errors.push(result.message);
        }
        res.status(400);
        show_desk_reserve(req, res, sqlite, {errors, form});
    }
    catch(err) {
        next(err);
    }
}

function desk_museums(req, res, next, sqlite) {
    try {
        const today_date = Passes.today();
        desk_page(req, res, "desk-museums", {
            title: "Museums",
            tab: "museums",
            museums: Passes.list_museums(sqlite).map(m => museum_view(sqlite, m, today_date)),
        });
    }
    catch(err) {
        next(err);
    }
}

function show_desk_museum(req, res, sqlite, museum, locals = {}) {
    desk_page(req, res, "desk-museum", {
        title: museum.name,
        tab: "museums",
        museum: museum_view(sqlite, museum, Passes.today()),
        form: museum,
        ...locals,
    });
}

function desk_museum(req, res, next, sqlite) {
    try {
        const museum = Passes.get_museum_by_slug(sqlite, req.params.slug);
        if(museum === null) {
            return res.redirect(`${DESK}/museums`);
        }
        show_desk_museum(req, res, sqlite, museum);
    }
    catch(err) {
        next(err);
    }
}

function desk_save_museum(req, res, next, sqlite) {
    try {
        const museum = Passes.get_museum_by_slug(sqlite, req.params.slug);
        if(museum === null) {
            return res.redirect(`${DESK}/museums`);
        }
        const {errors, fields} = Passes.parse_museum(req.body);
        let coupons = {ok: true};
        if(errors.length === 0 && museum.is_coupon) {
            coupons = Passes.set_coupons_left(sqlite, museum.museum_id, req.body.coupons_left);
        }
        if(!coupons.ok) {
            errors.push(coupons.message);
        }
        if(errors.length > 0) {
            res.status(400);
            return show_desk_museum(req, res, sqlite, museum, {errors, form: {...museum, ...req.body, is_active: !!req.body.is_active}});
        }
        Passes.update_museum(sqlite, museum.museum_id, fields);
        console.log({event: "Passes.MUSEUM_SAVED", museum: museum.slug, user_id: req.session.user?.user_id});
        flash(req, `Saved ${fields.name}.`);
        res.redirect(`${DESK}/museums`);
    }
    catch(err) {
        next(err);
    }
}

function desk_closures(req, res, next, sqlite) {
    try {
        const today_date = Passes.today();
        desk_page(req, res, "desk-closures", {
            title: "Library closures",
            tab: "closures",
            closures: Passes.list_closures(sqlite, today_date).map(c => ({...c, label: Passes.long_date(c.date),
                year: c.date.slice(0, 4)})),
            closed_weekdays: SETTINGS.closed_weekdays.map(d => ["Sundays", "Mondays", "Tuesdays", "Wednesdays",
                "Thursdays", "Fridays", "Saturdays"][d]).join(" and "),
            today_date,
        });
    }
    catch(err) {
        next(err);
    }
}

function desk_add_closure(req, res, next, sqlite) {
    try {
        const date = String(req.body.date ?? "");
        const result = Passes.add_closure(sqlite, date, req.body.note);
        if(result.ok) {
            // Reservations already made for that day aren't moved: say so, so staff can call those patrons
            const affected = Passes.desk(sqlite, Passes.today()).upcoming.concat(Passes.desk(sqlite, Passes.today()).pickups)
                .filter(r => r.pickup_date === date);
            flash(req, `The library is closed ${Passes.long_date(date)}.${affected.length ? ` ${affected.length} reservation${affected.length === 1 ? " is" : "s are"} already set for pickup that day: see Today.` : ""}`);
        }
        else {
            flash(req, result.message);
        }
        res.redirect(`${DESK}/closures`);
    }
    catch(err) {
        next(err);
    }
}

function desk_remove_closure(req, res, next, sqlite) {
    try {
        Passes.remove_closure(sqlite, String(req.body.date ?? ""));
        flash(req, "Removed that closure.");
        res.redirect(`${DESK}/closures`);
    }
    catch(err) {
        next(err);
    }
}

function desk_report(req, res, next, sqlite) {
    try {
        const rows = Passes.monthly_report(sqlite).map(row => ({
            ...row,
            month_label: `${MONTHS[Number(row.month.slice(5)) - 1]} ${row.month.slice(0, 4)}`,
        }));
        // One heading per month
        const months = [];
        for(const row of rows) {
            if(months.at(-1)?.month !== row.month) {
                months.push({month: row.month, label: row.month_label, rows: []});
            }
            months.at(-1).rows.push(row);
        }
        desk_page(req, res, "desk-report", {
            title: "Museum pass report",
            tab: "report",
            months,
            purge_after_days: SETTINGS.purge_after_days,
        });
    }
    catch(err) {
        next(err);
    }
}

function create(sqlite) {
    const router = new Router();

    const desk_router = new Router();
    desk_router.use(middleware.require_authentication);
    desk_router.use(require_desk(sqlite));
    desk_router.get("/", middleware.supply(desk, sqlite));
    desk_router.post("/reservations/:reservation_id", middleware.supply(desk_status, sqlite));
    desk_router.post("/walk-in", middleware.supply(desk_walk_in, sqlite));
    desk_router.get("/reserve", middleware.supply(desk_reserve_form, sqlite));
    desk_router.post("/reserve", middleware.supply(desk_reserve, sqlite));
    desk_router.get("/museums", middleware.supply(desk_museums, sqlite));
    desk_router.get("/museums/:slug", middleware.supply(desk_museum, sqlite));
    desk_router.post("/museums/:slug", middleware.supply(desk_save_museum, sqlite));
    desk_router.get("/closures", middleware.supply(desk_closures, sqlite));
    desk_router.post("/closures", middleware.supply(desk_add_closure, sqlite));
    desk_router.post("/closures/remove", middleware.supply(desk_remove_closure, sqlite));
    desk_router.get("/report", middleware.supply(desk_report, sqlite));
    // Before /:slug, so "desk" isn't taken for a museum
    router.use("/desk", desk_router);

    router.get("/", middleware.supply(home, sqlite));
    router.get("/reserved/:token", middleware.supply(show_reservation, sqlite, "reserved"));
    router.get("/cancel/:token", middleware.supply(show_reservation, sqlite, "cancel"));
    router.post("/cancel/:token", middleware.supply(cancel, sqlite));
    router.get("/:slug", middleware.supply(show_museum, sqlite));
    router.get("/:slug/reserve", middleware.supply(reserve_form, sqlite));
    router.post("/:slug/reserve", middleware.supply(reserve, sqlite));
    return router;
}

exports.calendar_weeks = calendar_weeks;
exports.create = create;
exports.season_label = season_label;
