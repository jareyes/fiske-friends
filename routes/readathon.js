// January 2027 Read-a-thon pages. Mounted at /readathon.
const config = require("config");
const Books = require("../lib/readathon-books");
const Catalog = require("../lib/catalog");
const content = require("../lib/readathon-content");
const FormGuard = require("../lib/form-guard");
const Emails = require("../lib/readathon-emails");
const Events = require("../lib/readathon-events");
const Gifts = require("../lib/readathon-gifts");
const Prizes = require("../lib/readathon-prizes");
const Reports = require("../lib/readathon-reports");
const Shelf = require("../lib/readathon-shelf");
const gift_routes = require("./readathon-gifts");
const team_routes = require("./readathon-teams");
const Teams = require("../lib/readathon-teams");
const Mailer = require("../lib/mailer");
const OgImages = require("../lib/readathon-og");
const middleware = require("../lib/middleware");
const Readathon = require("../lib/readathon");
const {Router} = require("express");
const SignIn = require("../lib/sign-in");
const Throttle = require("../lib/throttle");
const Token = require("../lib/token");
const User = require("../lib/user");

const APP = config.get("app");
const MOUNTS = config.get("app.mounts");
const SETTINGS = config.get("readathon");
const BASE = `/${MOUNTS.readathon}`;
const SITE_URL = `${APP.protocol}://${APP.domain}`;
const SESSION_DAYS = 60;
const SIGN_IN_LINK_DAYS = 7;

const DATE_RANGE_LABEL = "January 1 to 31, 2027";
// Bump when the sharing images change, so sites that saved the old picture fetch the new one
const OG_VERSION = 2;

// At most one sign-in email per address every few minutes, and a handful a day, so nobody can use
// the sign-in form to flood someone's inbox. Settings: readathon.sign_in_email_limits.
const SIGN_IN_LIMITS = SETTINGS.sign_in_email_limits ?? {};
const sign_in_throttle = new Throttle({
    min_gap_ms: (SIGN_IN_LIMITS.minutes_between ?? 0) * 60 * 1000,
    per_day: SIGN_IN_LIMITS.per_day ?? 0,
});

function page(res, view, locals = {}) {
    res.render(`readathon/${view}`, {
        layout: "readathon",
        body_class: "theme-readathon",
        base: BASE,
        friends_url: SITE_URL,
        // For the bot check on public forms (partials/readathon-form-guard)
        form_stamp: FormGuard.stamp(),
        date_range: DATE_RANGE_LABEL,
        // "January" from the read-a-thon's dates (the dry run's own month, so its calendar makes sense)
        month: Readathon.event_month(),
        demo_today: SETTINGS.today_override
            ? `${Readathon.label_day(SETTINGS.today_override)}, ${SETTINGS.today_override.slice(0, 4)}`
            : null,
        // A banner for test sites, like the dry run
        banner: SETTINGS.banner ?? null,
        // "Report a problem" in the footer, with the page it was on
        report_url: SETTINGS.show_report_link
            ? `${BASE}/report?from=${encodeURIComponent(res.req?.originalUrl ?? "")}`
            : null,
        ...locals,
        og: {
            title: "Resolve to Read: the Fiske Free Library Read-a-thon",
            description: `A month-long read-a-thon for every age, ${DATE_RANGE_LABEL}. No rules, just read.`,
            url: `${SITE_URL}${BASE}`,
            image: `${SITE_URL}${BASE}/og/site.png?v=${OG_VERSION}`,
            image_alt: "Resolve to Read: a snowy library with lit windows and a stack of books tied with a bow",
            ...locals.og,
        },
        title: locals.title ? `${locals.title} | Read-a-thon` : "Resolve to Read",
    });
}

function household_id(req) {
    return req.session.readathon?.household_id ?? null;
}

function sign_in_session(req, id) {
    req.session.readathon = {household_id: id};
    req.session.cookie.maxAge = SESSION_DAYS * 24 * 60 * 60 * 1000;
}

function format_number(n) {
    return Number(n).toLocaleString("en-US");
}

// Loads the reader in the URL and checks it belongs to whoever is signed in
function load_reader(sqlite) {
    return (req, res, next) => {
        const reader = Readathon.get_reader(sqlite, Number(req.params.reader_id));
        if(reader === null || reader.household_id !== household_id(req)) {
            return res.redirect(`${BASE}/sign-in`);
        }
        res.locals.reader = reader;
        res.locals.readers = Readathon.list_readers(sqlite, reader.household_id);
        res.locals.reader_url = `${BASE}/r/${reader.reader_id}`;
        next();
    };
}

function reader_context(sqlite, reader) {
    const today = Readathon.today();
    const entries = Readathon.list_entries(sqlite, reader.reader_id);
    const reader_stats = Readathon.stats(entries, today);
    return {today, entries, stats: reader_stats};
}

// ---------- landing, join, sign in ----------

function home(req, res, sqlite) {
    const today = Readathon.today();
    const totals = Readathon.community(sqlite);
    const upcoming = Events.upcoming(sqlite, today, 3);
    const phase = Readathon.phase(today);
    page(res, "home", {
        body_class: "theme-readathon ra-home",
        fundraising: Gifts.totals(sqlite, totals.minutes),
        purpose: content.FUNDRAISING_PURPOSE,
        phase,
        days_to_go: Readathon.days_between(today, SETTINGS.starts),
        // The countdown's number, a tile per digit like a flip clock
        countdown: (() => {
            const days = Readathon.days_between(today, SETTINGS.starts);
            return {digits: String(days).split(""), unit: days === 1 ? "day" : "days", tomorrow: days === 1};
        })(),
        signed_in: household_id(req) !== null,
        get_ready: phase === "before" ? get_ready_home(sqlite, household_id(req)) : null,
        start_label: Readathon.long_day(SETTINGS.starts),
        totals: {
            ...totals,
            minutes_label: format_number(totals.minutes),
            goal_label: format_number(totals.goal),
            readers_label: format_number(totals.readers),
        },
        upcoming,
    });
}

const BLANK_JOIN_FORM = {goal: String(content.DEFAULT_GOAL_MINUTES), city: SETTINGS.default_city, state: SETTINGS.default_state};

function show_join(req, res, rows = [{name: "", last_name: "", age_group: "adult", birth_year: ""}], form = BLANK_JOIN_FORM, errors = [], sqlite = null) {
    const team_code = Readathon.clean(req.body?.team ?? req.query.team, 16);
    const team = sqlite && team_code ? Teams.get_by_code(sqlite, team_code) : null;
    page(res, "join", {
        team: team ? {name: team.name, code: team.code} : null,
        title: "Join",
        errors,
        form,
        rows: rows.map((row, i) => ({...row, i, number: i + 1, removable: i > 0})),
        can_add: rows.length < Readathon.MAX_READERS,
        goals: Readathon.goal_choices(Readathon.today(), Number(form.goal), undefined, form),
        ages: content.AGE_GROUPS,
        states: content.STATES,
        latest_birth_year: Readathon.today().slice(0, 4),
    });
}

function join(req, res, sqlite) {
    const {errors, rows, household} = Readathon.parse_join(req.body);
    const form = {
        goal: String(req.body.goal ?? ""),
        goal_hours: Readathon.clean(req.body.goal_hours, 8),
        email: Readathon.clean(req.body.email, 200),
        city: Readathon.clean(req.body.city, 60),
        state: Readathon.clean(req.body.state, 2).toUpperCase(),
        wants_updates: !!req.body.wants_updates,
    };
    // Without JavaScript, "Add another reader" submits the form and comes back with one more row
    if(req.body.add_reader !== undefined) {
        // (starting with the first reader's last name, which most homes share)
        return show_join(req, res, [...rows, {name: "", last_name: rows[0]?.last_name ?? "", age_group: "kid", birth_year: ""}].slice(0, Readathon.MAX_READERS), form, [], sqlite);
    }
    const guard = FormGuard.check(req.body);
    if(guard === "honeypot") {
        // A bot: act as if it worked, but save nothing
        console.log({event: "Readathon.BOT_BLOCKED", form: "join"});
        return res.redirect(BASE);
    }
    if(guard === "too_fast") {
        res.status(400);
        return show_join(req, res, rows, form, [FormGuard.TOO_FAST_MESSAGE], sqlite);
    }
    if(errors.length > 0) {
        res.status(400);
        return show_join(req, res, rows, form, errors, sqlite);
    }
    if(Readathon.find_household_by_email(sqlite, household.email) !== null) {
        res.status(400);
        return show_join(req, res, rows, form, [
            `${household.email} is already signed up. Use "Sign in" below and we'll send you a link.`,
        ], sqlite);
    }
    const id = Readathon.create_household(sqlite, household);
    sign_in_session(req, id);
    console.log({event: "Readathon.JOINED", household_id: id, readers: household.readers.length});
    Mailer.deliver(sqlite, () => Emails.welcome_for(sqlite, Readathon.get_household(sqlite, id)));
    req.session.readathon_welcome = true;
    // Came from a team invite? Go back to the team so they can join it
    const team = Teams.get_by_code(sqlite, Readathon.clean(req.body.team, 16));
    res.redirect(team ? `${BASE}/teams/${team.code}` : `${BASE}/me`);
}

// ---------- my household: details and readers, after joining ----------

const AGE_NAMES = Object.fromEntries(content.AGE_GROUPS.map(age => [age.id, age.name]));

// Household pages need someone signed in
function signed_in_household(sqlite) {
    return (req, res, next) => {
        const id = household_id(req);
        const household = id === null ? null : Readathon.get_household(sqlite, id);
        if(household === null) {
            return res.redirect(`${BASE}/sign-in`);
        }
        res.locals.household = household;
        res.locals.readers = Readathon.list_readers(sqlite, id);
        next();
    };
}

function household_message(req) {
    const text = req.session.readathon_household_message ?? null;
    delete req.session.readathon_household_message;
    return text;
}

function household_back(req, res, text) {
    req.session.readathon_household_message = text;
    res.redirect(`${BASE}/household`);
}

function show_household(req, res, sqlite, form = null, errors = []) {
    const {household, readers} = res.locals;
    page(res, "household", {
        title: "My household",
        nav: "me",
        errors,
        message: household_message(req),
        form: form ?? {email: household.email ?? "", city: household.city ?? "", state: household.state ?? "", wants_updates: !!household.wants_updates},
        states: content.STATES,
        household_readers: readers.map(r => ({
            ...r,
            initial: r.name.charAt(0).toUpperCase(),
            age_name: AGE_NAMES[r.age_group] ?? r.age_group,
        })),
        can_add: readers.length < Readathon.MAX_READERS,
        max_readers: Readathon.MAX_READERS,
    });
}

function save_household(req, res, sqlite) {
    const {household} = res.locals;
    const {errors, form, household: changes} = Readathon.parse_household(sqlite, household.household_id, req.body);
    if(errors.length > 0) {
        res.status(400);
        return show_household(req, res, sqlite, form, errors);
    }
    Readathon.update_household(sqlite, household.household_id, changes);
    const new_email = changes.email !== (household.email ?? "").toLowerCase();
    household_back(req, res, new_email ? `Saved. From now on, sign in with ${changes.email}.` : "Saved.");
}

// The add-a-reader form, or the edit form when reader is given
function show_reader_form(req, res, sqlite, form = {}, errors = [], reader = null, confirm_age = null) {
    page(res, "household-reader", {
        title: reader ? `Change ${reader.name}` : "Add a reader",
        nav: "me",
        errors,
        reader,
        form,
        confirm_age,
        ages: content.AGE_GROUPS.map(age => ({...age, checked: age.id === (form.age_group ?? (reader ? reader.age_group : "kid"))})),
        goals: reader ? null : Readathon.goal_choices(Readathon.today(), Number(form.goal ?? content.DEFAULT_GOAL_MINUTES), undefined, form),
        cannot_remove: reader ? Readathon.why_not_remove(sqlite, reader) : null,
        latest_birth_year: Readathon.today().slice(0, 4),
    });
}

function household_reader(req, res, sqlite) {
    const reader = Readathon.get_reader(sqlite, Number(req.params.reader_id));
    return reader !== null && reader.household_id === res.locals.household.household_id ? reader : null;
}

function add_household_reader(req, res, sqlite) {
    const {household, readers} = res.locals;
    if(readers.length >= Readathon.MAX_READERS) {
        return household_back(req, res, `A household can have up to ${Readathon.MAX_READERS} readers.`);
    }
    const {errors, form, reader} = Readathon.parse_reader(req.body);
    if(errors.length > 0) {
        res.status(400);
        return show_reader_form(req, res, sqlite, form, errors);
    }
    const reader_id = Readathon.add_reader(sqlite, household.household_id, reader);
    console.log({event: "Readathon.READER_ADDED", household_id: household.household_id, reader_id});
    household_back(req, res, `Added ${reader.name}!`);
}

function edit_household_reader(req, res, sqlite) {
    const reader = household_reader(req, res, sqlite);
    if(reader === null) {
        return res.redirect(`${BASE}/household`);
    }
    show_reader_form(req, res, sqlite, {name: reader.name, last_name: reader.last_name ?? "", age_group: reader.age_group, birth_year: reader.birth_year ? String(reader.birth_year) : ""}, [], reader);
}

function save_household_reader(req, res, sqlite) {
    const reader = household_reader(req, res, sqlite);
    if(reader === null) {
        return res.redirect(`${BASE}/household`);
    }
    const {errors, form, reader: changes} = Readathon.parse_reader(req.body);
    if(errors.length > 0) {
        res.status(400);
        return show_reader_form(req, res, sqlite, form, errors, reader);
    }
    // A new age group means a new bingo card: check before clearing any squares they marked
    const marked = Readathon.list_marks(sqlite, reader.reader_id).length;
    if(changes.age_group !== reader.age_group && marked > 0 && req.body.confirm_age !== "1") {
        return show_reader_form(req, res, sqlite, form, [], reader, {
            name: changes.name,
            age_name: AGE_NAMES[changes.age_group],
            card_name: AGE_NAMES[changes.age_group].toLowerCase(),
            marked,
            plural: marked !== 1,
        });
    }
    Readathon.update_reader(sqlite, reader.reader_id, changes);
    household_back(req, res, `Saved ${changes.name}.`);
}

function remove_household_reader(req, res, sqlite) {
    const reader = household_reader(req, res, sqlite);
    if(reader === null) {
        return res.redirect(`${BASE}/household`);
    }
    const reason = Readathon.why_not_remove(sqlite, reader);
    if(reason !== null) {
        return household_back(req, res, reason);
    }
    Readathon.remove_reader(sqlite, reader);
    console.log({event: "Readathon.READER_REMOVED", household_id: reader.household_id, reader_id: reader.reader_id});
    household_back(req, res, `Removed ${reader.name}.`);
}

function show_sign_in(req, res, locals = {}) {
    page(res, "sign-in", {title: "Sign in", ...locals});
}

function sign_in(req, res, sqlite) {
    const email = Readathon.clean(req.body.email, 200).toLowerCase();
    const guard = FormGuard.check(req.body);
    if(guard === "too_fast") {
        res.status(400);
        return show_sign_in(req, res, {error: FormGuard.TOO_FAST_MESSAGE, email});
    }
    const household = guard === "honeypot" ? null : Readathon.find_household_by_email(sqlite, email);
    if(guard === "honeypot") {
        console.log({event: "Readathon.BOT_BLOCKED", form: "sign-in"});
    }
    let link = null;
    if(household !== null && !sign_in_throttle.attempt(email)) {
        // Too many links for this address lately. Say the same thing, but don't send another.
        console.log({event: "Readathon.SIGN_IN_THROTTLED", household_id: household.household_id});
    }
    else if(household !== null) {
        // In the background, so the page takes just as long whether or not the address is signed up
        Mailer.deliver(sqlite, () => Emails.sign_in_for(sqlite, household));
        console.log({event: "Readathon.SIGN_IN_EMAILED", household_id: household.household_id});
        if(SETTINGS.show_sign_in_links) {
            link = `${BASE}/sign-in/${Token.sign(`readathon:${household.household_id}`, SIGN_IN_LINK_DAYS * 24 * 60 * 60 * 1000)}`;
        }
    }
    // Same message whether or not the email exists, so addresses can't be guessed
    show_sign_in(req, res, {
        sent: true,
        email,
        demo_link: SETTINGS.show_sign_in_links ? link : null,
    });
}

function sign_in_with_token(req, res) {
    try {
        const [payload] = Token.validate(req.params.token);
        const id = Number(String(payload).split(":")[1]);
        if(!String(payload).startsWith("readathon:") || !Number.isInteger(id)) {
            throw new Error("Not a read-a-thon link");
        }
        sign_in_session(req, id);
        res.redirect(`${BASE}/me`);
    }
    catch(err) {
        show_sign_in(req, res, {expired: true});
    }
}

function sign_out(req, res) {
    delete req.session.readathon;
    res.redirect(BASE);
}

function me(req, res, sqlite) {
    const id = household_id(req);
    if(id === null) {
        return res.redirect(`${BASE}/join`);
    }
    const readers = Readathon.list_readers(sqlite, id);
    if(readers.length === 0) {
        delete req.session.readathon;
        return res.redirect(`${BASE}/join`);
    }
    const welcome = !!req.session.readathon_welcome;
    delete req.session.readathon_welcome;
    if(readers.length === 1) {
        if(welcome) {
            req.session.readathon_welcome = true;
        }
        return res.redirect(`${BASE}/r/${readers[0].reader_id}`);
    }
    const today = Readathon.today();
    page(res, "who", {
        title: "Who's reading?",
        welcome,
        readers: readers.map(reader => {
            const reader_stats = Readathon.stats(Readathon.list_entries(sqlite, reader.reader_id), today);
            return {
                ...reader,
                initial: reader.name.charAt(0).toUpperCase(),
                minutes_today: reader_stats.today_minutes,
            };
        }),
    });
}

// ---------- a reader's pages ----------

// Before the read-a-thon starts, the landing page shows ways to get a head start instead of totals
// that are still near zero. A signed-in household sees what it has already done.
function get_ready_home(sqlite, id) {
    const readers = id === null ? [] : Readathon.list_readers(sqlite, id);
    const on_team = readers.some(r => Teams.team_ids_for_reader(sqlite, r.reader_id).length > 0);
    const sponsors = readers.reduce((sum, r) => sum + Gifts.reader_cheers(sqlite, r.reader_id).count, 0);
    const signed_up = readers.length > 0;
    // One reader: straight to their sponsor page. Several: pick who first.
    const sponsor_href = !signed_up ? `${BASE}/join` : (readers.length === 1 ? `${BASE}/r/${readers[0].reader_id}/cheers` : `${BASE}/me`);
    return {
        checklist: [
            {
                label: signed_up ? "You're signed up!" : "Sign up your household",
                note: signed_up ? `${readers.length} ${readers.length === 1 ? "reader" : "readers"}. Add more any time.` : "It's free and takes a minute. Add everyone who wants to read.",
                href: signed_up ? `${BASE}/household` : `${BASE}/join`,
                done: signed_up,
            },
            {
                label: "Start or join a team",
                note: on_team ? "You're on a team." : "Classmates, coworkers, friends: read toward a goal together.",
                href: `${BASE}/teams`,
                done: on_team,
            },
            {
                label: "Ask family to sponsor you",
                note: sponsors > 0 ? `${sponsors} ${sponsors === 1 ? "sponsor" : "sponsors"} so far. Thank you!` : (signed_up ? "Share your link. Every gift supports the library." : "Once you've signed up, share your link. Every gift supports the library."),
                href: sponsor_href,
                done: sponsors > 0,
            },
            {
                label: "Find your first book",
                note: "Lists for every age, picked by library staff.",
                href: `${BASE}/books`,
                done: false,
            },
        ],
    };
}

// Before the read-a-thon starts: a countdown, the reader's goal, and things to do now
function get_ready(sqlite, reader, {readers, teams, cheers, today}) {
    const days = Readathon.days_between(today, SETTINGS.starts);
    const choices = Readathon.goal_choices(today, reader.goal_minutes);
    const preset = choices.presets.find(g => g.current);
    const goal = preset ?? {name: "My own goal", label: Readathon.goal_label(reader.goal_minutes), hint: choices.own.hint};
    const team_names = teams.map(team => team.name);
    const [next_event = null] = Events.upcoming(sqlite, today, 1);
    return {
        days_to_go: days,
        countdown: days === 1 ? "Starts tomorrow!" : `Starts in ${days} days`,
        start_label: Readathon.long_day(SETTINGS.starts),
        goal: {name: goal.name, label: goal.label, hint: goal.hint},
        checklist: [
            {
                label: "Add everyone in your home",
                note: readers.length > 1 ? `${readers.length} readers so far` : "Grown-ups, kids, grandparents: everyone can join in.",
                href: `${BASE}/household`,
                done: readers.length > 1,
            },
            {
                label: "Join or start a team",
                note: team_names.length > 0 ? `On ${team_names.join(", ")}` : "Classmates, coworkers, friends: read toward a goal together.",
                href: `${BASE}/teams`,
                done: team_names.length > 0,
            },
            {
                label: "Ask family to sponsor you",
                note: cheers.count > 0 ? `${cheers.count} ${cheers.count === 1 ? "sponsor" : "sponsors"} so far, ${cheers.total}` : "Share your link. Every gift supports the library.",
                href: `${BASE}/r/${reader.reader_id}/cheers`,
                done: cheers.count > 0,
            },
            {
                label: "Find your first book",
                note: "Lists for every age, picked by library staff.",
                href: `${BASE}/books`,
                done: false,
            },
        ],
        next_event,
    };
}

// ---------- what I'm reading (the reader's shelf) ----------

// A book on the shelf, ready for the page
function book_view(book, reader, today) {
    const reader_url = `${BASE}/r/${reader.reader_id}`;
    const little = day => Readathon.label_day(day, today).replace(/^(Today|Yesterday)$/, word => word.toLowerCase());
    return {
        ...book,
        minutes_label: book.minutes > 0 ? Readathon.duration_short(book.minutes) : null,
        days_count: book.days.length,
        days_plural: book.days.length !== 1,
        last_label: book.last_day ? little(book.last_day) : null,
        finished_label: book.finished_day ? little(book.finished_day) : null,
        catalog_url: Catalog.book_url(book),
        days_url: `${reader_url}/reading-log?book=${book.shelf_id}#calendar`,
        recommend_url: `${BASE}/books/recommend?${new URLSearchParams({title: book.title, author: book.author ?? ""})}`,
        removable: book.minutes === 0,
        formats: content.FORMATS.map(name => ({name, checked: name === book.format})),
    };
}

// The books to pick from on the timer and the add-reading form: the ones they're reading, newest
// reading first, plus extra (a finished book an entry being changed is about)
function book_choices(sqlite, reader, entries, checked_id, extra = null) {
    const choices = Shelf.current(sqlite, reader.reader_id, entries);
    if(extra && !choices.some(book => book.shelf_id === extra.shelf_id)) {
        choices.push(extra);
    }
    return choices.map(book => ({shelf_id: book.shelf_id, title: book.title, author: book.author, checked: String(book.shelf_id) === String(checked_id)}));
}

// The book picked on the timer or the add-reading form: a book on their shelf, or one typed in
function picked_book(sqlite, reader, body) {
    const choice = String(body.book ?? "");
    if(choice !== "" && choice !== "new") {
        const book = Shelf.get(sqlite, reader.reader_id, choice);
        if(book) {
            return {title: book.title, author: book.author, format: book.format, from_shelf: true};
        }
    }
    return {
        title: Readathon.clean(body.title, Shelf.TITLE_MAX) || null,
        author: Readathon.clean(body.author, Shelf.AUTHOR_MAX) || null,
        format: null,
    };
}

// Where a shelf change goes back to: the reader page, the log page, or the timer
function shelf_back(req, res, text, error = false) {
    const {reader} = res.locals;
    const reader_url = `${BASE}/r/${reader.reader_id}`;
    const back = {
        log: `${reader_url}/reading-log#books`,
        timer: `${reader_url}/timer`,
        cheers: `${reader_url}/cheers#books`,
    }[req.body.back] ?? `${reader_url}#reading-now`;
    if(text) {
        req.session.readathon_shelf_message = {text, error, where: req.body.back ?? "reader"};
    }
    res.redirect(back);
}

function shelf_message(req, where) {
    const message = req.session.readathon_shelf_message ?? null;
    if(message && (message.where === where || (where === "reader" && !["log", "timer", "cheers"].includes(message.where)))) {
        delete req.session.readathon_shelf_message;
        return message;
    }
    return null;
}

function add_book(req, res, sqlite) {
    const {reader} = res.locals;
    const {errors, book} = Shelf.parse_book(req.body);
    if(errors.length > 0) {
        return shelf_back(req, res, errors[0], true);
    }
    const existing = Shelf.by_title(sqlite, reader.reader_id, book.title);
    const row = Shelf.ensure(sqlite, reader.reader_id, book);
    // Adding a finished book again means they're reading it again
    if(existing?.finished_day) {
        Shelf.set_finished(sqlite, reader.reader_id, row.shelf_id, null);
    }
    shelf_back(req, res, existing && !existing.finished_day ? `"${row.title}" was already on your list.` : `Added "${row.title}".`);
}

function save_book(req, res, sqlite) {
    const {reader} = res.locals;
    const {errors, book} = Shelf.parse_book(req.body);
    if(errors.length > 0) {
        return shelf_back(req, res, errors[0], true);
    }
    const error = Shelf.update(sqlite, reader.reader_id, req.params.shelf_id, book);
    shelf_back(req, res, error ?? `Saved "${book.title}".`, Boolean(error));
}

function finish_book(req, res, sqlite) {
    const {reader} = res.locals;
    const book = Shelf.get(sqlite, reader.reader_id, req.params.shelf_id);
    if(book === null) {
        return shelf_back(req, res, null);
    }
    const finished = req.body.finished === "1";
    Shelf.set_finished(sqlite, reader.reader_id, book.shelf_id, finished ? Readathon.today() : null);
    shelf_back(req, res, finished ? `You finished "${book.title}"! Nice work.` : `"${book.title}" is back on your list.`);
}

function private_book(req, res, sqlite) {
    const {reader} = res.locals;
    const book = Shelf.get(sqlite, reader.reader_id, req.params.shelf_id);
    if(book === null) {
        return shelf_back(req, res, null);
    }
    const hide = req.body.private === "1";
    Shelf.set_private(sqlite, reader.reader_id, book.shelf_id, hide);
    shelf_back(req, res, hide ? `"${book.title}" is private now. Only you see it.` : `"${book.title}" isn't private anymore.`);
}

// Show (or hide) their books to teammates (team=1/0) or on their cheer page (cheer=1/0)
function save_sharing(req, res, sqlite) {
    const {reader} = res.locals;
    const flag = value => (value === undefined ? undefined : value === "1");
    const team = flag(req.body.team);
    const cheer = flag(req.body.cheer);
    Shelf.set_sharing(sqlite, reader.reader_id, {team, cheer});
    const text = team !== undefined
        ? (team ? "Your teammates can see your books now (but not private ones)." : "Your books are hidden from your teammates.")
        : (cheer ? "Your books are on your cheer page now (but not private ones)." : "Your books are off your cheer page.");
    shelf_back(req, res, text);
}

// ---------- a reader's profile, for their teammates ----------

// Someone signed in can see a reader's profile if they're from the same home or share a team
function teams_in_common(sqlite, req, reader) {
    const id = household_id(req);
    if(id === null) {
        return null;
    }
    const theirs = Teams.team_ids_for_reader(sqlite, reader.reader_id);
    const ours = new Set(Readathon.list_readers(sqlite, id).flatMap(r => Teams.team_ids_for_reader(sqlite, r.reader_id)));
    const common = theirs.filter(team_id => ours.has(team_id));
    if(reader.household_id !== id && common.length === 0) {
        return null;
    }
    return common.map(team_id => Teams.get_team(sqlite, team_id)).filter(Boolean);
}

function profile(req, res, sqlite) {
    const reader = Readathon.get_reader(sqlite, Number(req.params.reader_id));
    const teams = reader ? teams_in_common(sqlite, req, reader) : null;
    if(teams === null) {
        return res.redirect(household_id(req) === null ? `${BASE}/sign-in` : `${BASE}/teams`);
    }
    const today = Readathon.today();
    const entries = Readathon.list_entries(sqlite, reader.reader_id);
    const stats = Readathon.stats(entries, today);
    const shares = Shelf.shares_with_team(reader);
    const books = Shelf.shared_books(sqlite, reader, entries, "team").map(book => book_view(book, reader, today));
    const week = Readathon.week_and_streaks(entries, today);
    const progress = Readathon.goal_progress(stats.total, reader.goal_minutes, Readathon.reader_start_day(reader, entries), today);
    // Their page says "you"; a teammate's says it about them
    const progress_note = {reached: "Goal reached!", on_track: "Right on track.", keep_going: "Still plenty of time.", over: null}[progress.status];
    page(res, "profile", {
        title: Readathon.display_name(reader),
        nav: "teams",
        reader: {name: reader.name, display_name: Readathon.display_name(reader), color: reader.color, initial: reader.name.charAt(0).toUpperCase()},
        is_mine: reader.household_id === household_id(req),
        my_books_url: `${BASE}/r/${reader.reader_id}/reading-log#books`,
        teams: teams.map(team => ({name: team.name, url: `${BASE}/teams/${team.code}`})),
        total_label: Readathon.duration_short(stats.total),
        days_read: stats.days_read,
        week,
        progress: {...progress, note: progress_note},
        calendar: Readathon.month_calendar(stats.by_day, today),
        shares,
        reading: books.filter(book => !book.finished),
        finished: books.filter(book => book.finished),
    });
}

function remove_book(req, res, sqlite) {
    const {reader} = res.locals;
    const book = Shelf.get(sqlite, reader.reader_id, req.params.shelf_id);
    const removed = Shelf.remove(sqlite, reader.reader_id, req.params.shelf_id);
    shelf_back(req, res, removed ? `Took "${book.title}" off your list.` : "Books with reading logged stay, so their time still counts. Mark it finished instead.", !removed);
}

function reader_home(req, res, sqlite) {
    const {reader} = res.locals;
    const {today, entries, stats} = reader_context(sqlite, reader);
    const welcome = !!req.session.readathon_welcome;
    delete req.session.readathon_welcome;
    const board = Readathon.bingo_board(
        Readathon.bingo_card(reader.age_group),
        Readathon.list_marks(sqlite, reader.reader_id),
        Readathon.auto_squares(sqlite, reader, stats),
    );
    const phase = Readathon.phase(today);
    const cheers = Gifts.reader_cheers(sqlite, reader.reader_id);
    const teams = Teams.for_reader(sqlite, reader.reader_id, today);
    const goal_message = req.session.readathon_goal_message ?? null;
    delete req.session.readathon_goal_message;
    page(res, "reader", {
        title: reader.name,
        nav: "me",
        welcome,
        phase,
        get_ready: phase === "before" ? get_ready(sqlite, reader, {readers: res.locals.readers, teams, cheers, today}) : null,
        start_short: Readathon.label_day(SETTINGS.starts).replace(/^\w+, /, ""),
        today_label: Readathon.label_day(today),
        initial: reader.name.charAt(0).toUpperCase(),
        several_readers: res.locals.readers.length > 1,
        stats,
        progress: Readathon.goal_progress(stats.total, reader.goal_minutes, Readathon.reader_start_day(reader, entries), today),
        today_plan: Readathon.today_plan(stats.total, stats.today_minutes, reader.goal_minutes, today),
        goals: Readathon.goal_choices(today, reader.goal_minutes, undefined, goal_message?.form ?? {}),
        goal_error: goal_message?.error ?? null,
        reading_list: (() => {
            const saved = Books.reading_list(sqlite, reader.reader_id);
            return {
                books: saved.slice(0, 5),
                count: saved.length,
                more: saved.length > 5,
                url: `${BASE}/books?mine=1&reader=${reader.reader_id}`,
                browse_url: `${BASE}/books?reader=${reader.reader_id}`,
            };
        })(),
        board,
        prizes: Prizes.bingo_prizes(board, Prizes.list_pickups(sqlite, reader.reader_id)),
        raffle: Prizes.raffle(sqlite, reader.reader_id),
        cheers,
        teams,
        week: Readathon.week_strip(stats.by_day, today),
        // Only shown for a run of two or more, so nobody sees a zero
        streak_note: stats.streak >= 2 ? `${stats.streak} days in a row!` : null,
        recent: entries.slice(0, 3).map(entry => ({...entry, day_label: Readathon.label_day(entry.day, today)})),
        reading_now: Shelf.current(sqlite, reader.reader_id, entries).map(book => book_view(book, reader, today)),
        finished_count: Shelf.finished_count(sqlite, reader.reader_id),
        shelf_message: shelf_message(req, "reader"),
        formats: content.FORMATS.map(name => ({name})),
        entry_count: entries.length,
        more_entries: entries.length > 3,
    });
}

// The whole reading log: a summary, a January calendar, every entry by week, and the books they named
function reading_log(req, res, sqlite) {
    const {reader} = res.locals;
    const {today, entries, stats} = reader_context(sqlite, reader);
    const books = Shelf.books(sqlite, reader.reader_id, entries);
    // ?book= highlights the days they read that book
    const filter_book = books.find(book => String(book.shelf_id) === String(req.query.book ?? "")) ?? null;
    const book_days = new Set(filter_book?.days ?? []);
    const calendar = Readathon.month_calendar(stats.by_day, today).map(week => week.map(day => ({
        ...day,
        book_day: book_days.has(day.day),
        dim: filter_book !== null && !book_days.has(day.day),
    })));
    page(res, "reading-log", {
        title: `${reader.name}'s reading log`,
        nav: "me",
        body_class: "theme-readathon ra-wide",
        message: log_message(req),
        phase: Readathon.phase(today),
        stats,
        total_label: Readathon.duration_short(stats.total),
        calendar,
        weeks: Readathon.log_by_week(entries, today),
        book_filter: filter_book ? {title: filter_book.title, days_count: filter_book.days.length, days_plural: filter_book.days.length !== 1, clear_url: `${BASE}/r/${reader.reader_id}/reading-log#calendar`} : null,
        reading: books.filter(book => !book.finished).map(book => ({...book_view(book, reader, today), is_filter: book === filter_book})),
        finished: books.filter(book => book.finished).map(book => ({...book_view(book, reader, today), is_filter: book === filter_book})),
        finished_count: books.filter(book => book.finished).length,
        shelf_message: shelf_message(req, "log"),
        formats: content.FORMATS.map(name => ({name})),
        sharing: {
            team: Shelf.shares_with_team(reader),
            on_team: Teams.team_ids_for_reader(sqlite, reader.reader_id).length > 0,
            profile_url: `${BASE}/readers/${reader.reader_id}`,
        },
    });
}

function update_goal(req, res, sqlite) {
    const {reader} = res.locals;
    const goal = Readathon.parse_goal(req.body);
    if(goal.error) {
        // Back to the reader's page with the goal form open and what they typed
        req.session.readathon_goal_message = {error: goal.error, form: {goal: String(req.body.goal ?? ""), goal_hours: Readathon.clean(req.body.goal_hours, 8)}};
        return res.redirect(`${BASE}/r/${reader.reader_id}#change-goal`);
    }
    Readathon.set_goal(sqlite, reader.reader_id, goal.minutes);
    // A smaller goal might already be reached, for them or their teams
    Prizes.update_awards(sqlite, reader.reader_id);
    res.redirect(`${BASE}/r/${reader.reader_id}`);
}

function timer(req, res, sqlite) {
    const {reader} = res.locals;
    const today = Readathon.today();
    page(res, "timer", {
        title: "Reading timer",
        body_class: "theme-readathon theme-readathon-night",
        bare: true,
        is_open: Readathon.phase(today) === "during",
        today,
        books: (() => {
            const entries = Readathon.list_entries(sqlite, reader.reader_id);
            const current = Shelf.current(sqlite, reader.reader_id, entries);
            return book_choices(sqlite, reader, entries, current[0]?.shelf_id);
        })(),
        kinds: content.FORMATS.map(name => ({name})),
    });
}

const MINUTE_CHOICES = [10, 15, 20, 30, 45, 60];

// A note shown once at the top of the reading log, after editing or removing an entry
function log_message(req) {
    const text = req.session.readathon_log_message ?? null;
    delete req.session.readathon_log_message;
    return text;
}

// "Fix the time" from the timer opens the add-reading form with its minutes filled in
function prefill_minutes(value) {
    const minutes = Number.parseInt(value, 10);
    if(!Number.isInteger(minutes) || minutes < 1 || minutes > 600) {
        return {};
    }
    return MINUTE_CHOICES.includes(minutes) ? {minutes: String(minutes)} : {minutes: "other", minutes_other: String(minutes)};
}

// The add-reading form, or the same form for changing an entry when entry is given
function show_log(req, res, sqlite, form = {}, errors = [], entry = null) {
    const {reader} = res.locals;
    const today = Readathon.today();
    const entries = Readathon.list_entries(sqlite, reader.reader_id);
    // The book picked: what they chose before, the entry's book, or the one they read most recently
    const entry_book = entry?.title ? Shelf.by_title(sqlite, reader.reader_id, entry.title) : null;
    const current = Shelf.current(sqlite, reader.reader_id, entries);
    const book = form.book ?? (entry ? (entry_book?.shelf_id ?? "new") : (current[0]?.shelf_id ?? "new"));
    const books = book_choices(sqlite, reader, entries, book, entry_book);
    const minutes = String(form.minutes ?? "20");
    // Adding offers the last two weeks; changing an entry offers every day so far
    const days = Readathon.loggable_days(today).slice(0, entry ? undefined : 14);
    page(res, "log", {
        title: entry ? "Change reading" : "Add reading",
        nav: "me",
        errors,
        entry,
        action: entry ? `${BASE}/r/${reader.reader_id}/entries/${entry.entry_id}` : `${BASE}/r/${reader.reader_id}/log`,
        is_open: Readathon.phase(today) !== "before",
        form: {...form, minutes, title: book === "new" ? (form.title ?? "") : "", author: form.author ?? ""},
        books,
        new_book: !books.some(choice => choice.checked),
        minute_choices: MINUTE_CHOICES.map(n => ({n, checked: String(n) === minutes})),
        other_checked: minutes === "other",
        days: days.map(day => ({
            day,
            label: Readathon.label_day(day, today),
            selected: day === (form.day ?? today),
        })),
        formats: content.FORMATS.map(name => ({name, checked: name === form.format})),
    });
}

function save_log(req, res, sqlite) {
    const {reader} = res.locals;
    const source = req.body.source === "timer" ? "timer" : "manual";
    const today = Readathon.today();
    const {errors, entry} = Readathon.parse_log(req.body, today, source);
    if(errors.length > 0) {
        res.status(400);
        return show_log(req, res, sqlite, req.body, errors);
    }
    // On the timer, the kind box belongs to a typed-in book; a book from their list brings its own
    const book = picked_book(sqlite, reader, req.body);
    if(source === "timer" && book.from_shelf) {
        entry.format = null;
    }
    with_book(entry, book);
    const before_stats = Readathon.stats(Readathon.list_entries(sqlite, reader.reader_id), today);
    const before_auto = Readathon.auto_squares(sqlite, reader, before_stats);
    Readathon.add_entry(sqlite, reader.reader_id, entry);
    const earned = Prizes.update_awards(sqlite, reader.reader_id);
    req.session.readathon_yay = {reader_id: reader.reader_id, added: entry.minutes, before: before_stats.total, before_auto, earned};
    res.redirect(`${BASE}/r/${reader.reader_id}/yay`);
}

// The picked book's title (and author, for the shelf) on an entry; a format they chose wins
function with_book(entry, book) {
    entry.title = book.title;
    entry.author = book.author;
    entry.format = entry.format ?? book.format;
}

function yay(req, res, sqlite) {
    const {reader} = res.locals;
    const flash = req.session.readathon_yay;
    delete req.session.readathon_yay;
    if(!flash || flash.reader_id !== reader.reader_id) {
        return res.redirect(`${BASE}/r/${reader.reader_id}`);
    }
    const {stats} = reader_context(sqlite, reader);
    const goal = reader.goal_minutes;
    const goal_reached = flash.before < goal && stats.total >= goal;
    const halfway = !goal_reached && flash.before < goal / 2 && stats.total >= goal / 2;
    // Bingo squares this reading just earned, and whether they finished a line
    const before_auto = flash.before_auto ?? {};
    const after_auto = Readathon.auto_squares(sqlite, reader, stats);
    const marks = Readathon.list_marks(sqlite, reader.reader_id);
    const card = Readathon.bingo_card(reader.age_group);
    const new_squares = Readathon.newly_earned_squares(card, before_auto, after_auto);
    const before_board = Readathon.bingo_board(card, marks, before_auto);
    const after_board = Readathon.bingo_board(card, marks, after_auto);
    const new_bingo = after_board.bingos > before_board.bingos;
    const earned = flash.earned ?? {goal: false, teams: []};
    page(res, "yay", {
        title: "Nice reading!",
        added: flash.added,
        total_label: Readathon.duration_label(stats.total),
        new_squares,
        new_bingo,
        first_bingo: before_board.bingos === 0 && after_board.bingos > 0,
        new_blackout: !before_board.blackout && after_board.blackout,
        raffle_goal: earned.goal,
        raffle_teams: earned.teams,
        goal_reached,
        halfway,
        goal_label: Readathon.goal_label(goal),
        stats,
        confetti: Array.from({length: 20}),
        teams: Teams.for_reader(sqlite, reader.reader_id, Readathon.today()),
    });
}

// "today", "yesterday", or "on Mon, Jan 11" (or "from ..." for removing)
function on_day(day, today, preposition = "on") {
    const label = Readathon.label_day(day, today);
    return ["Today", "Yesterday"].includes(label) ? (preposition === "on" ? label.toLowerCase() : `from ${label.toLowerCase()}`) : `${preposition} ${label}`;
}

function load_entry(req, res, sqlite) {
    return Readathon.get_entry(sqlite, res.locals.reader.reader_id, Number(req.params.entry_id));
}

function edit_entry(req, res, sqlite) {
    const entry = load_entry(req, res, sqlite);
    if(entry === null) {
        return res.redirect(`${BASE}/r/${res.locals.reader.reader_id}/reading-log`);
    }
    const preset = MINUTE_CHOICES.includes(entry.minutes);
    show_log(req, res, sqlite, {
        minutes: preset ? String(entry.minutes) : "other",
        minutes_other: preset ? "" : String(entry.minutes),
        day: entry.day,
        title: entry.title ?? "",
        format: entry.format ?? "",
    }, [], entry);
}

function save_entry(req, res, sqlite) {
    const {reader} = res.locals;
    const entry = load_entry(req, res, sqlite);
    if(entry === null) {
        return res.redirect(`${BASE}/r/${reader.reader_id}/reading-log`);
    }
    const today = Readathon.today();
    // Changes are checked like typed-in reading, even for timer sessions (up to 10 hours)
    const {errors, entry: changes} = Readathon.parse_log(req.body, today, "manual");
    if(errors.length > 0) {
        res.status(400);
        return show_log(req, res, sqlite, req.body, errors, entry);
    }
    with_book(changes, picked_book(sqlite, reader, req.body));
    Readathon.update_entry(sqlite, reader.reader_id, entry.entry_id, changes);
    // More minutes might reach a goal. Fewer never takes back a raffle entry.
    Prizes.update_awards(sqlite, reader.reader_id);
    req.session.readathon_log_message = `Updated: ${changes.minutes} min ${on_day(changes.day, today)}.`;
    res.redirect(`${BASE}/r/${reader.reader_id}/reading-log`);
}

function remove_entry(req, res, sqlite) {
    const {reader} = res.locals;
    const entry = load_entry(req, res, sqlite);
    if(entry !== null) {
        Readathon.delete_entry(sqlite, reader.reader_id, entry.entry_id);
        req.session.readathon_log_message = `Removed ${entry.minutes} min ${on_day(entry.day, Readathon.today(), "from")}.`;
    }
    res.redirect(`${BASE}/r/${reader.reader_id}/reading-log`);
}

function bingo(req, res, sqlite, message = null) {
    const {reader} = res.locals;
    const {stats} = reader_context(sqlite, reader);
    const board = Readathon.bingo_board(
        Readathon.bingo_card(reader.age_group),
        Readathon.list_marks(sqlite, reader.reader_id),
        Readathon.auto_squares(sqlite, reader, stats),
    );
    // Before the start, the card can be seen but not marked
    const locked = Readathon.phase(Readathon.today()) === "before";
    page(res, "bingo", {
        title: "Bingo",
        nav: "bingo",
        locked,
        start_label: Readathon.long_day(SETTINGS.starts),
        board: locked ? {...board, squares: board.squares.map(square => ({...square, tappable: false}))} : board,
        message: message ?? req.session.readathon_bingo_message ?? null,
        rows: [0, 1, 2, 3, 4].map(r => board.squares.slice(r * 5, r * 5 + 5)),
    });
    delete req.session.readathon_bingo_message;
}

function toggle_square(req, res, sqlite) {
    const {reader} = res.locals;
    const square = Number.parseInt(req.body.square, 10);
    const definition = Readathon.bingo_card(reader.age_group).squares[square];
    if(Readathon.phase(Readathon.today()) === "before") {
        return res.redirect(`${BASE}/r/${reader.reader_id}/bingo`);
    }
    if(definition && definition.kind !== "free" && definition.kind !== "auto") {
        const marked = Readathon.list_marks(sqlite, reader.reader_id).includes(square);
        Readathon.set_mark(sqlite, reader.reader_id, square, !marked);
    }
    res.redirect(`${BASE}/r/${reader.reader_id}/bingo`);
}

function bingo_code(req, res, sqlite) {
    const {reader} = res.locals;
    const card = Readathon.bingo_card(reader.age_group);
    const square = Readathon.event_code_square(card, req.body.code);
    if(Readathon.phase(Readathon.today()) === "before") {
        req.session.readathon_bingo_message = {text: `Event codes work once the read-a-thon starts on ${Readathon.long_day(SETTINGS.starts)}.`};
    }
    else if(square < 0 && Readathon.is_event_code(req.body.code)) {
        // A real event, just not one on this reader's card (say, teen night on a kid's card)
        req.session.readathon_bingo_message = {
            text: `Thanks for coming! That event isn't on ${reader.name}'s card, but every minute you read there still counts.`,
        };
    }
    else if(square < 0) {
        req.session.readathon_bingo_message = {
            bad: true,
            text: "We don't know that code. Check the screen at the event, or ask a volunteer.",
        };
    }
    else {
        Readathon.set_mark(sqlite, reader.reader_id, square, true, "code");
        req.session.readathon_bingo_message = {
            text: `Checked in! "${card.squares[square].label}" is marked.`,
        };
    }
    res.redirect(`${BASE}/r/${reader.reader_id}/bingo`);
}

// ---------- books ----------

// Which of the household's readers is browsing the book lists: ?reader= picks one (and it's remembered),
// otherwise the last one picked, otherwise the first
function browsing_reader(req, sqlite) {
    const id = household_id(req);
    if(id === null) {
        return {readers: [], reader: null};
    }
    const readers = Readathon.list_readers(sqlite, id);
    const wanted = Number(req.query.reader ?? req.session.readathon_books_reader);
    const reader = readers.find(r => r.reader_id === wanted) ?? readers[0] ?? null;
    if(reader && req.query.reader) {
        req.session.readathon_books_reader = reader.reader_id;
    }
    return {readers, reader};
}

// The book lists address for these filters
function books_url({list = null, age = null, sort = "popular", mine = false} = {}) {
    const params = new URLSearchParams();
    if(mine) {
        params.set("mine", "1");
    }
    if(list) {
        params.set("list", list);
    }
    if(age) {
        params.set("for", age);
    }
    if(sort === "title") {
        params.set("sort", "title");
    }
    const query = params.toString();
    return `${BASE}/books${query ? `?${query}` : ""}`;
}

function books(req, res, sqlite) {
    const {readers, reader} = browsing_reader(req, sqlite);
    // Lists with nothing on them yet (say, a new one) don't get a chip
    const with_books = Books.lists_with_books(sqlite);
    const shown_lists = Books.lists(sqlite).filter(l => with_books.has(l.id));
    const filters = {
        list: shown_lists.some(l => l.id === req.query.list) ? req.query.list : null,
        age: Books.AGES.includes(req.query.for) ? req.query.for : null,
        sort: req.query.sort === "title" ? "title" : "popular",
        mine: reader !== null && req.query.mine === "1",
    };
    const url = changes => books_url({...filters, ...changes});
    const here = url({});
    page(res, "books", {
        title: "Book lists",
        nav: "books",
        signed_in: household_id(req) !== null,
        reader,
        // Only asked when there's more than one reader in the home
        readers: readers.length > 1 ? readers.map(r => ({
            name: r.name,
            url: `${here}${here.includes("?") ? "&" : "?"}reader=${r.reader_id}`,
            current: r.reader_id === reader?.reader_id,
        })) : null,
        list: shown_lists.find(l => l.id === filters.list) ?? null,
        mine: filters.mine,
        all: {url: url({list: null, mine: false}), current: !filters.list && !filters.mine},
        my_list: reader ? {url: url({mine: true, list: null}), current: filters.mine, count: Books.reading_list(sqlite, reader.reader_id).length} : null,
        lists: shown_lists.map(l => ({...l, url: url({list: l.id, mine: false}), current: l.id === filters.list})),
        // value is for the dropdowns shown instead of chips on phones
        ages: [{name: "All ages", value: "", url: url({age: null}), current: !filters.age},
            ...Books.AGES.map(age => ({name: age, value: age, url: url({age}), current: age === filters.age}))],
        sorts: [{name: "Most recommended", value: "popular", url: url({sort: "popular"}), current: filters.sort === "popular"},
            {name: "A to Z", value: "title", url: url({sort: "title"}), current: filters.sort === "title"}],
        back: here,
        books: Books.browse(sqlite, {...filters, reader_id: reader?.reader_id ?? null}),
    });
}

// Star a book for a reader's list, or recommend it too. The page's script asks for JSON so the button
// changes in place; without JavaScript it's a form, and this goes back to the list.
function book_mark(kind) {
    return (req, res, sqlite) => {
        const id = household_id(req);
        const reader = Readathon.get_reader(sqlite, Number(req.body.reader_id));
        const wants_json = String(req.get("Accept") ?? "").includes("application/json");
        if(id === null || reader === null || reader.household_id !== id) {
            return wants_json ? res.status(403).json({error: "Sign in first."}) : res.redirect(`${BASE}/sign-in`);
        }
        const key = String(req.body.key ?? "").slice(0, 200);
        if(Books.find(sqlite, key)) {
            (kind === "save" ? Books.save : Books.vote)(sqlite, reader.reader_id, key, req.body.on === "1");
        }
        if(wants_json) {
            const book = Books.browse(sqlite, {reader_id: reader.reader_id}).find(b => b.key === key);
            return res.json({saved: book?.saved ?? false, voted: book?.voted ?? false, recommend_label: book?.recommend_label ?? null});
        }
        const back = String(req.body.back ?? "");
        res.redirect(back.startsWith(`${BASE}/books`) && !back.startsWith("//") ? back : `${BASE}/books`);
    };
}

function show_recommend(req, res, sqlite, form = {}, errors = []) {
    const list = form.list ?? "community";
    const audience = form.audience ?? "All ages";
    page(res, "recommend", {
        title: "Recommend a book",
        nav: "books",
        errors,
        form: {...form, read_during: form.read_during ?? true},
        lists: Books.lists(sqlite).map(l => ({...l, checked: l.id === list})),
        audiences: content.AUDIENCES.map(name => ({name, checked: name === audience})),
    });
}

function recommend(req, res, sqlite) {
    const {errors, recommendation} = Readathon.parse_recommendation(req.body, Books.lists(sqlite).map(l => l.id));
    const guard = FormGuard.check(req.body);
    if(guard === "honeypot") {
        console.log({event: "Readathon.BOT_BLOCKED", form: "recommend"});
        return res.redirect(`${BASE}/books`);
    }
    if(guard === "too_fast") {
        res.status(400);
        return show_recommend(req, res, sqlite, {...req.body, read_during: !!req.body.read_during}, [FormGuard.TOO_FAST_MESSAGE]);
    }
    if(errors.length > 0) {
        res.status(400);
        return show_recommend(req, res, sqlite, {...req.body, read_during: !!req.body.read_during}, errors);
    }
    Readathon.create_recommendation(sqlite, household_id(req), recommendation);
    req.session.readathon_recommended = recommendation;
    res.redirect(`${BASE}/books/recommend/thanks`);
}

function recommend_thanks(req, res) {
    const recommendation = req.session.readathon_recommended;
    if(!recommendation) {
        return res.redirect(`${BASE}/books`);
    }
    delete req.session.readathon_recommended;
    page(res, "recommend-thanks", {
        title: "Thanks!",
        nav: "books",
        recommendation,
        initial: recommendation.title.replace(/^(The|A|An) /, "").charAt(0).toUpperCase(),
        signed_in: household_id(req) !== null,
    });
}

// ---------- how it works ----------

function how(req, res) {
    page(res, "how", {title: "How it works", nav: "how", signed_in: household_id(req) !== null});
}

function privacy(req, res) {
    page(res, "privacy", {title: "Privacy", contact_email: SETTINGS.contact_email ?? null});
}

// ---------- events ----------

function events_page(req, res, sqlite) {
    const today = Readathon.today();
    const audience = Readathon.clean(req.query.for, 40);
    const all = Events.upcoming(sqlite, today);
    const audiences = [...new Map(all.flatMap(e => e.audiences).map(t => [t.slug, t])).values()]
        .sort((a, b) => a.sort - b.sort);
    // "All ages" events are for everyone, so they show under every audience
    const shown = audience ? all.filter(e => e.audiences.some(t => t.slug === audience || t.slug === "all-ages")) : all;
    page(res, "events", {
        title: "Events",
        nav: "events",
        weeks: Events.by_week(shown, today),
        audiences: audiences.filter(t => t.slug !== "all-ages").map(t => ({...t, current: t.slug === audience})),
        audience_name: audiences.find(t => t.slug === audience)?.name ?? null,
    });
}

function event_page(req, res, sqlite) {
    const event = Events.get(sqlite, req.params.slug);
    if(event === null) {
        return res.redirect(`${BASE}/events`);
    }
    const view = Events.view(sqlite, event);
    page(res, "event", {
        title: view.title,
        nav: "events",
        event: view,
        ics_url: `${BASE}/events/${view.slug}.ics`,
        og: {
            // Events can be away from the library now: name the library only when it's there
            title: `${view.title}: ${view.long_day}${view.at_library ? " at the Fiske Free Library" : (view.location ? ` at ${view.location}` : "")}`,
            description: view.summary || `Part of the Fiske Free Library read-a-thon, ${DATE_RANGE_LABEL}.`,
            url: `${SITE_URL}${BASE}/events/${view.slug}`,
        },
    });
}

function event_calendar_file(req, res, sqlite) {
    const event = Events.get(sqlite, req.params.slug);
    if(event === null) {
        return res.sendStatus(404);
    }
    const view = Events.view(sqlite, event);
    res.set("Content-Type", "text/calendar; charset=utf-8");
    res.set("Content-Disposition", `attachment; filename="${view.slug}.ics"`);
    res.send(Events.ics(view, view.address, `${req.protocol}://${req.get("host")}${BASE}/events/${view.slug}`));
}

// ---------- report a problem ----------

function show_report(req, res, form = {}, errors = []) {
    page(res, "report", {
        title: "Report a problem",
        errors,
        form,
        from: Reports.clean_page(form.from ?? req.query.from),
        report_url: null,
    });
}

function report(req, res, sqlite) {
    const guard = FormGuard.check(req.body);
    if(guard === "honeypot") {
        console.log({event: "Readathon.BOT_BLOCKED", form: "report"});
        return res.redirect(BASE);
    }
    const {errors, report: details} = Reports.parse_report(req.body);
    if(guard === "too_fast") {
        errors.unshift(FormGuard.TOO_FAST_MESSAGE);
    }
    if(errors.length > 0) {
        res.status(400);
        return show_report(req, res, req.body, errors);
    }
    Reports.create_report(sqlite, details, household_id(req), req.get("user-agent"));
    console.log({event: "Readathon.REPORT", page: details.page});
    page(res, "report", {title: "Thank you", sent: true, from: details.page, report_url: null});
}

function desk_resolve_report(req, res, sqlite) {
    Reports.resolve(sqlite, Number(req.params.report_id));
    desk_back(req, res, "Marked that report as done.");
}

// ---------- volunteer desk (admins only) ----------

function desk(req, res, sqlite, message = null) {
    const today = Readathon.today();
    const query = Readathon.clean(req.query.q, 60);
    const totals = Readathon.community(sqlite);
    page(res, "desk", {
        title: "Volunteer desk",
        tab: "desk",
        message: message ?? req.session.readathon_desk_message ?? null,
        query,
        totals: {...totals, minutes_label: format_number(totals.minutes)},
        // With a catalog link, so a volunteer can see if the library has it before approving
        pending: Readathon.list_recommendations(sqlite, "pending").map(rec => ({...rec, catalog_url: Catalog.book_url(rec)})),
        reports: Reports.list_open(sqlite).map(report => ({
            ...report,
            when: new Date(report.created_ms).toLocaleString("en-US", {timeZone: APP.timezone, month: "short", day: "numeric", hour: "numeric", minute: "2-digit"}),
        })),
        fundraising: Gifts.totals(sqlite, totals.minutes),
        gifts: Gifts.recent_gifts(sqlite),
        teams: Teams.list_all(sqlite),
        results: Readathon.search_readers(sqlite, query).map(reader => {
            const reader_stats = Readathon.stats(Readathon.list_entries(sqlite, reader.reader_id), today);
            const board = Readathon.bingo_board(
                Readathon.bingo_card(reader.age_group),
                Readathon.list_marks(sqlite, reader.reader_id),
                Readathon.auto_squares(sqlite, reader, reader_stats),
            );
            return {...reader, full_name: Readathon.full_name(reader), total: reader_stats.total, prizes: Prizes.bingo_prizes(board, Prizes.list_pickups(sqlite, reader.reader_id))};
        }),
        days: Readathon.loggable_days(today).slice(0, 14).map(day => ({day, label: Readathon.label_day(day, today)})),
        ages: content.AGE_GROUPS,
        states: content.STATES,
        latest_birth_year: today.slice(0, 4),
    });
    delete req.session.readathon_desk_message;
}

function desk_back(req, res, text, query = "") {
    req.session.readathon_desk_message = text;
    res.redirect(`${BASE}/desk${query ? `?q=${encodeURIComponent(query)}` : ""}`);
}

function desk_add_minutes(req, res, sqlite) {
    const reader = Readathon.get_reader(sqlite, Number(req.body.reader_id));
    const query = Readathon.clean(req.body.q, 60);
    if(reader === null) {
        return desk_back(req, res, "Couldn't find that reader.", query);
    }
    const {errors, entry} = Readathon.parse_log(req.body, Readathon.today(), "desk");
    if(errors.length > 0) {
        return desk_back(req, res, errors[0], query);
    }
    Readathon.add_entry(sqlite, reader.reader_id, entry);
    Prizes.update_awards(sqlite, reader.reader_id);
    desk_back(req, res, `Added ${entry.minutes} minutes for ${Readathon.full_name(reader)}.`, query);
}

// Record (or undo) a pin or tote bag handed over at the desk
function desk_pickup(req, res, sqlite) {
    const reader = Readathon.get_reader(sqlite, Number(req.body.reader_id));
    const query = Readathon.clean(req.body.q, 60);
    const prize = req.body.prize;
    if(reader === null || !Prizes.PRIZES.includes(prize)) {
        return desk_back(req, res, "Couldn't find that reader.", query);
    }
    const picked_up = req.body.picked_up === "1";
    Prizes.set_pickup(sqlite, reader.reader_id, prize, picked_up);
    const name = prize === "pin" ? "enamel pin" : "tote bag";
    const who = Readathon.full_name(reader);
    desk_back(req, res, picked_up ? `Marked ${who}'s ${name} as picked up.` : `Undid ${who}'s ${name} pickup.`, query);
}

function desk_add_reader(req, res, sqlite) {
    const name = Readathon.clean(req.body.name, 40);
    const last_name = Readathon.clean(req.body.last_name, 40);
    const email = Readathon.clean(req.body.email, 200).toLowerCase();
    if(name === "") {
        return desk_back(req, res, "Enter the reader's first name.");
    }
    if(email && Readathon.find_household_by_email(sqlite, email)) {
        return desk_back(req, res, `${email} is already signed up. Search for them instead.`, email);
    }
    const age_group = content.AGE_GROUPS.some(a => a.id === req.body.age_group) ? req.body.age_group : "adult";
    // Birth year, town and state are optional here; paper forms aren't always filled in
    const birth_year_text = Readathon.clean(req.body.birth_year, 4);
    const birth_year = Readathon.parse_birth_year(birth_year_text);
    if(birth_year_text !== "" && birth_year === null) {
        return desk_back(req, res, "Birth year should be four digits, like 1958. Leave it blank if you don't know.");
    }
    const household_id = Readathon.create_household(sqlite, {
        email: email || null,
        city: Readathon.clean(req.body.city, 60) || null,
        state: Readathon.parse_state(req.body.state),
        source: "desk",
        goal_minutes: content.DEFAULT_GOAL_MINUTES,
        readers: [{name, last_name, age_group, birth_year}],
    });
    if(email) {
        Mailer.deliver(sqlite, () => Emails.welcome_for(sqlite, Readathon.get_household(sqlite, household_id)));
    }
    const full = Readathon.full_name({name, last_name});
    desk_back(req, res, `Signed up ${full}. Give them a paper kit!${email ? ` We emailed ${email} a welcome.` : ""}`, full);
}

// ---------- the desk's Book lists tab: the lists and the books on them ----------

const DESK_BOOKS = `${BASE}/desk/books`;

function books_back(req, res, text, to = DESK_BOOKS) {
    req.session.readathon_books_message = text;
    res.redirect(to);
}

function desk_books(req, res, sqlite) {
    const message = req.session.readathon_books_message ?? null;
    delete req.session.readathon_books_message;
    const all_lists = Books.lists(sqlite, {include_hidden: true});
    const filter = req.query.show === "hidden" ? "hidden" : (all_lists.some(l => l.id === req.query.list) ? req.query.list : null);
    const {books, picks: all_picks} = Books.for_editor(sqlite);
    // Search: every word has to be in the title or author, ignoring capitals and punctuation
    const query = Readathon.clean(req.query.q, 80);
    const words = Books.search_words(query);
    const matches = book => words.every(word => Books.search_words(`${book.title} ${book.author ?? ""}`).some(w => w.startsWith(word)));
    // Hidden books are under their own chip, not in "All books"
    const matching = books.filter(book => filter === "hidden" ? book.is_hidden
        : filter ? Books.get_book(sqlite, book.book_id).lists.includes(filter) : !book.is_hidden).filter(matches);
    // With no search or list picked, just the few changed most recently, so the page stays short
    const showing_all = Boolean(filter || query || req.query.show === "all");
    const RECENT = 5;
    const shown = showing_all ? matching
        : [...matching].sort((a, b) => b.updated_ms - a.updated_ms).slice(0, RECENT);
    const picks = all_picks;
    const counts = new Map(all_lists.map(l => [l.id, 0]));
    for(const book of books.filter(b => !b.is_hidden)) {
        for(const id of Books.get_book(sqlite, book.book_id).lists) {
            counts.set(id, (counts.get(id) ?? 0) + 1);
        }
    }
    // (Reader picks have their own section and count, so the Books counts are books from the desk)
    // The filter chips keep the search, and the search keeps the filter
    const with_query = url => query ? `${url}${url.includes("?") ? "&" : "?"}q=${encodeURIComponent(query)}` : url;
    page(res, "desk-books", {
        title: "Book lists",
        tab: "books",
        message,
        query,
        filter_list: filter && filter !== "hidden" ? filter : null,
        filter_hidden: filter === "hidden",
        filters: [
            {name: "All books", url: with_query(DESK_BOOKS), current: filter === null, count: books.filter(b => !b.is_hidden).length},
            ...all_lists.map(l => ({name: l.name, url: with_query(`${DESK_BOOKS}?list=${l.id}`), current: filter === l.id, count: counts.get(l.id)})),
            {name: "Hidden", url: with_query(`${DESK_BOOKS}?show=hidden`), current: filter === "hidden", count: books.filter(b => b.is_hidden).length},
        ],
        books: shown,
        showing_recent: !showing_all,
        all_count: matching.length,
        all_url: `${DESK_BOOKS}?show=all`,
        more: !showing_all && matching.length > RECENT,
        picks: picks.filter(matches),
        // How many books families see on each list (reader picks included)
        lists: (() => {
            const seen = Books.list_counts(sqlite);
            return all_lists.map((l, i) => ({...l, first: i === 0, last: i === all_lists.length - 1, count: seen.get(l.id) ?? 0}));
        })(),
    });
}

function show_desk_book(req, res, sqlite, {book = null, form = null, errors = []} = {}) {
    const values = form ?? book ?? {audience: "All ages", lists: []};
    const chosen = new Set(values.lists ?? []);
    page(res, "desk-book", {
        title: book ? `Edit ${book.title}` : "Add a book",
        tab: "books",
        book,
        errors,
        form: values,
        lists: Books.lists(sqlite, {include_hidden: true}).map(l => ({...l, checked: chosen.has(l.id)})),
        audiences: content.AUDIENCES.map(name => ({name, checked: name === (values.audience || "All ages")})),
        catalog_url: book ? Catalog.book_url(book) : null,
    });
}

function desk_book(req, res, sqlite) {
    if(req.params.book_id === undefined) {
        return show_desk_book(req, res, sqlite);
    }
    const book = Books.get_book(sqlite, req.params.book_id);
    if(book === null) {
        return books_back(req, res, "That book isn't on the lists anymore.");
    }
    show_desk_book(req, res, sqlite, {book});
}

function desk_save_book(req, res, sqlite) {
    const existing = req.body.book_id ? Books.get_book(sqlite, req.body.book_id) : null;
    const valid = Books.lists(sqlite, {include_hidden: true}).map(l => l.id);
    const {errors, book, list_ids} = Books.parse_book(req.body, valid);
    // Keep "read in January" as it was; it's only set by readers who recommend a book
    book.read_during = existing ? (existing.read_during ? 1 : 0) : 0;
    const twin = book.title ? Books.same_book(sqlite, book.title, book.author, existing?.book_id) : null;
    if(twin) {
        errors.push({
            text: `"${twin.title}"${twin.author ? ` by ${twin.author}` : ""} is already on the lists.`,
            link: {url: `${DESK_BOOKS}/${twin.book_id}`, label: "Edit that one instead"},
        });
    }
    if(errors.length > 0) {
        res.status(400);
        return show_desk_book(req, res, sqlite, {book: existing, form: {...book, lists: list_ids}, errors});
    }
    if(existing) {
        Books.update_book(sqlite, existing.book_id, book, list_ids);
        console.log({event: "Readathon.BOOK_UPDATED", book_id: existing.book_id});
    }
    else {
        const book_id = Books.create_book(sqlite, book, list_ids);
        console.log({event: "Readathon.BOOK_ADDED", book_id});
    }
    books_back(req, res, book.is_hidden ? `Saved "${book.title}". It's hidden, so families won't see it.` : `Saved "${book.title}".`);
}

// A reader's approved pick becomes a regular book, so it can be edited
function desk_adopt_pick(req, res, sqlite) {
    const book_id = Books.adopt_recommendation(sqlite, Number(req.params.recommendation_id));
    if(book_id === null) {
        return books_back(req, res, "That recommendation isn't approved anymore.");
    }
    res.redirect(`${DESK_BOOKS}/${book_id}`);
}

function desk_save_list(req, res, sqlite) {
    const name = Readathon.clean(req.body.name, 40);
    const blurb = Readathon.clean(req.body.blurb, 160);
    if(name === "") {
        return books_back(req, res, "Give the list a name.", `${DESK_BOOKS}#lists`);
    }
    const all = Books.lists(sqlite, {include_hidden: true});
    if(req.body.list_id && all.some(l => l.id === req.body.list_id)) {
        // Community picks is where readers' recommendations go, so it can't be hidden
        const is_hidden = req.body.list_id !== "community" && !!req.body.is_hidden;
        Books.update_list(sqlite, req.body.list_id, {name, blurb, is_hidden});
        return books_back(req, res, `Saved the "${name}" list.`, `${DESK_BOOKS}#lists`);
    }
    Books.create_list(sqlite, {name, blurb});
    books_back(req, res, `Added the "${name}" list. It shows up for families once a book is on it.`, `${DESK_BOOKS}#lists`);
}

function desk_move_list(req, res, sqlite) {
    Books.move_list(sqlite, req.params.list_id, req.body.direction === "up" ? -1 : 1);
    res.redirect(`${DESK_BOOKS}#lists`);
}

function desk_review(req, res, sqlite) {
    Readathon.review_recommendation(sqlite, Number(req.params.recommendation_id), req.body.status);
    desk_back(req, res, req.body.status === "approved" ? "Approved. It's on the book lists now." : "Declined. It won't be shown.");
}

function desk_team(req, res, sqlite) {
    Teams.set_hidden(sqlite, Number(req.params.team_id), req.body.hidden === "1");
    desk_back(req, res, req.body.hidden === "1" ? "Team hidden from the teams page." : "Team is showing again.");
}

// Volunteers sign in here instead of the main site's login, so the desk stays on the read-a-thon site
function require_volunteer(sqlite) {
    const admin = middleware.require_admin(sqlite);
    return (req, res, next) => {
        if(req.session.user === undefined) {
            return res.redirect(`${BASE}/volunteer?next=${encodeURIComponent(req.originalUrl)}`);
        }
        admin(req, res, next);
    };
}

function safe_next(value) {
    const next = String(value ?? "");
    return next.startsWith(`${BASE}/`) && !next.startsWith("//") ? next : `${BASE}/desk`;
}

const volunteer_failures = new SignIn.FailedSignIns();

function show_volunteer(req, res, locals = {}) {
    page(res, "volunteer", {title: "Volunteer sign-in", next: safe_next(req.query.next), ...locals});
}

async function volunteer_sign_in(req, res, next, sqlite) {
    const email = Readathon.clean(req.body.email, 200);
    try {
        if(volunteer_failures.blocked(email, req.ip)) {
            res.status(429);
            return show_volunteer(req, res, {error: "Too many wrong passwords. Wait 15 minutes, then try again.", email, next: safe_next(req.body.next)});
        }
        const user = await User.authenticate(sqlite, email, String(req.body.password ?? ""));
        volunteer_failures.clear(email);
        await SignIn.start_user_session(req, user);
        res.redirect(safe_next(req.body.next));
    }
    catch(err) {
        if(!(err instanceof User.AuthenticationError)) {
            return next(err);
        }
        volunteer_failures.record(email, req.ip);
        res.status(401);
        show_volunteer(req, res, {error: "That email and password don't match.", email, next: safe_next(req.body.next)});
    }
}

function send_png(res, png) {
    res.set("Cache-Control", "public, max-age=86400");
    res.type("png").send(png);
}

function create(sqlite) {
    const router = Router();
    // Sharing images (og:image), drawn once and then served from memory
    router.get("/og/site.png", (req, res) => send_png(res, OgImages.site_image(DATE_RANGE_LABEL)));
    router.get("/og/give.png", (req, res) => send_png(res, OgImages.give_image(content.FUNDRAISING_PURPOSE)));
    const own = load_reader(sqlite);
    const volunteer = require_volunteer(sqlite);
    const wrap = handler => (req, res, next) => {
        try {
            handler(req, res, sqlite);
        }
        catch(err) {
            next(err);
        }
    };

    router.get("/", wrap(home));
    router.get("/join", (req, res) => show_join(req, res, undefined, undefined, [], sqlite));
    router.post("/join", wrap(join));
    router.get("/sign-in", (req, res) => show_sign_in(req, res));
    router.post("/sign-in", wrap(sign_in));
    router.get("/sign-in/:token", sign_in_with_token);
    router.get("/sign-out", sign_out);
    router.get("/me", wrap(me));

    const household = signed_in_household(sqlite);
    router.get("/household", household, wrap((req, res, db) => show_household(req, res, db)));
    router.post("/household", household, wrap(save_household));
    router.get("/household/readers/new", household, wrap((req, res, db) => show_reader_form(req, res, db)));
    router.post("/household/readers/new", household, wrap(add_household_reader));
    router.get("/household/readers/:reader_id", household, wrap(edit_household_reader));
    router.post("/household/readers/:reader_id", household, wrap(save_household_reader));
    router.post("/household/readers/:reader_id/remove", household, wrap(remove_household_reader));

    router.get("/r/:reader_id", own, wrap(reader_home));
    router.post("/r/:reader_id/goal", own, wrap(update_goal));
    router.get("/r/:reader_id/reading-log", own, wrap(reading_log));
    router.get("/r/:reader_id/timer", own, wrap(timer));
    // "Fix the time" from the timer brings its minutes and book
    router.get("/r/:reader_id/log", own, wrap((req, res, db) => show_log(req, res, db, {
        ...prefill_minutes(req.query.minutes),
        ...(req.query.book ? {book: String(req.query.book)} : {}),
    })));
    router.post("/r/:reader_id/log", own, wrap(save_log));
    router.get("/r/:reader_id/yay", own, wrap(yay));
    router.get("/r/:reader_id/entries/:entry_id", own, wrap(edit_entry));
    router.post("/r/:reader_id/entries/:entry_id", own, wrap(save_entry));
    router.post("/r/:reader_id/entries/:entry_id/delete", own, wrap(remove_entry));
    router.post("/r/:reader_id/books", own, wrap(add_book));
    router.post("/r/:reader_id/books/:shelf_id", own, wrap(save_book));
    router.post("/r/:reader_id/books/:shelf_id/finished", own, wrap(finish_book));
    router.post("/r/:reader_id/books/:shelf_id/remove", own, wrap(remove_book));
    router.post("/r/:reader_id/books/:shelf_id/private", own, wrap(private_book));
    router.post("/r/:reader_id/sharing", own, wrap(save_sharing));
    router.get("/readers/:reader_id", wrap(profile));
    router.get("/r/:reader_id/bingo", own, wrap((req, res, db) => bingo(req, res, db)));
    router.post("/r/:reader_id/bingo", own, wrap(toggle_square));
    router.post("/r/:reader_id/bingo/code", own, wrap(bingo_code));

    router.get("/books", wrap(books));
    router.post("/books/save", wrap(book_mark("save")));
    router.post("/books/vote", wrap(book_mark("vote")));
    // "Recommend it" on a finished book fills in its title and author
    router.get("/books/recommend", wrap((req, res, db) => show_recommend(req, res, db, {
        title: Readathon.clean(req.query.title, 150),
        author: Readathon.clean(req.query.author, 100),
    })));
    router.post("/books/recommend", wrap(recommend));
    router.get("/books/recommend/thanks", recommend_thanks);
    router.get("/how", how);
    router.get("/events", wrap(events_page));
    router.get("/events/:slug.ics", wrap(event_calendar_file));
    router.get("/events/:slug", wrap(event_page));
    router.get("/report", (req, res) => show_report(req, res));
    router.post("/report", wrap(report));
    router.get("/privacy", privacy);

    router.get("/volunteer", (req, res) => show_volunteer(req, res));
    router.post("/volunteer", (req, res, next) => volunteer_sign_in(req, res, next, sqlite));
    router.get("/volunteer/sign-out", (req, res) => {
        delete req.session.user;
        res.redirect(BASE);
    });
    router.use(gift_routes.create(sqlite, {page, own}));
    router.use(team_routes.create(sqlite, {page, household_id}));

    router.get("/desk", volunteer, wrap((req, res, db) => desk(req, res, db)));
    router.post("/desk/minutes", volunteer, wrap(desk_add_minutes));
    router.post("/desk/readers", volunteer, wrap(desk_add_reader));
    router.post("/desk/pickups", volunteer, wrap(desk_pickup));
    router.post("/desk/reports/:report_id", volunteer, wrap(desk_resolve_report));
    router.post("/desk/teams/:team_id", volunteer, wrap(desk_team));
    router.post("/desk/recommendations/:recommendation_id", volunteer, wrap(desk_review));
    router.get("/desk/books", volunteer, wrap(desk_books));
    router.get("/desk/books/new", volunteer, wrap(desk_book));
    router.post("/desk/books/save", volunteer, wrap(desk_save_book));
    router.post("/desk/books/adopt/:recommendation_id", volunteer, wrap(desk_adopt_pick));
    router.get("/desk/books/:book_id", volunteer, wrap(desk_book));
    router.post("/desk/lists/save", volunteer, wrap(desk_save_list));
    router.post("/desk/lists/:list_id/move", volunteer, wrap(desk_move_list));
    return router;
}

exports.create = create;
