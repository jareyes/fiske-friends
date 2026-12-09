const auth = require("./auth");
const config = require("config");
const donations = require("./donations");
const Event = require("../lib/event");
const events = require("./events");
const {Router} = require("express");
const members = require("./members");
const middleware = require("../lib/middleware");
const passes = require("./passes");
const planning = require("./planning");
const readathon = require("./readathon");
const Readathon = require("../lib/readathon");
const ReadathonArt = require("../lib/readathon-art");

const MOUNTS = config.get("app.mounts");
// Hide the Adopt a Zombie banner once the dance is over (midnight Eastern, Oct 25)
const ZOMBIE_PROMO_ENDS_MS = Date.parse("2026-10-25T00:00:00-04:00");
const READATHON = config.get("readathon");

// "January 1 to 31, 2027" (or "November 23 to December 4, 2026" for a dry run's dates)
function date_range(starts, ends) {
    const day = text => new Date(`${text}T12:00:00Z`);
    const month = text => day(text).toLocaleString("en-US", {month: "long", timeZone: "UTC"});
    const same_month = starts.slice(0, 7) === ends.slice(0, 7);
    return `${month(starts)} ${day(starts).getUTCDate()} to ${same_month ? "" : `${month(ends)} `}${day(ends).getUTCDate()}, ${ends.slice(0, 4)}`;
}

// The read-a-thon's banner on the home page: a countdown before it starts, the community's minutes
// while it's on, and gone once it's over
function readathon_promo(sqlite) {
    const today = Readathon.today();
    const phase = Readathon.phase(today);
    if(phase === "after") {
        return null;
    }
    const days = Readathon.days_between(today, READATHON.starts);
    const totals = Readathon.community(sqlite);
    return {
        url: `/${MOUNTS.readathon}`,
        join_url: `/${MOUNTS.readathon}/join`,
        logo: "/img/readathon/logo.svg",
        before: phase === "before",
        days,
        days_word: days === 1 ? "day" : "days",
        minutes_label: totals.minutes.toLocaleString("en-US"),
        readers: totals.readers,
        date_range: date_range(READATHON.starts, READATHON.ends),
        art: ReadathonArt.scene_svg({width: 900, height: 320, ground_gap: 72, sky: false, id: "home-rtr-art"}),
    };
}

function home(req, res, next, sqlite) {
    try {
        const now_ms = Date.now();
        const events = Event.list_published(
            sqlite,
            now_ms,
        );
        const show_zombie_promo = now_ms < ZOMBIE_PROMO_ENDS_MS;
        const promo = readathon_promo(sqlite);
        const context = {
            events,
            show_zombie_promo,
            readathon: promo,
            // The read-a-thon's rounded title font, only when its banner shows
            head: promo ? '<link href="https://fonts.googleapis.com/css2?family=Fredoka:wght@600&display=swap" rel="stylesheet">' : null,
        };
        res.render("home", context);
    }
    catch(err) {
        next(err);
    }
}

function create(sqlite) {
    const router = new Router();
    router .get(
        "/",
        middleware.supply(home, sqlite),
    );
    router.get(
        "/minutes",
        (req, res, next) => res.render("minutes"),
    );
    router.use(`/${MOUNTS.auth}`, auth.create(sqlite));
    router.use(`/${MOUNTS.donations}`, donations);
    router.use(`/${MOUNTS.events}`, events.create());
    router.use(
        `/${MOUNTS.members}`,
        members.create(sqlite),
    );
    router.use(
        `/${MOUNTS.planning}`,
        planning.create(sqlite),
    );
    router.use(
        `/${MOUNTS.passes}`,
        passes.create(sqlite),
    );
    router.use(
        `/${MOUNTS.readathon}`,
        readathon.create(sqlite),
    );
    return router;
}

module.exports = create;

