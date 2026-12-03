#!/usr/bin/env node
// The museum passes' background chores, run as a long-running systemd service:
//   - reservations nobody picked up by the end of their pickup day become no-shows
//   - pickup and due-date reminder emails go out (from passes.reminder_hour on, once each)
//   - finished reservations are deleted purge_after_days after pickup, leaving only monthly counts
//
// Every pass of the loop logs a line, so `journalctl -u <service>` shows it's still alive.
// `node bin/passes-worker.js --once` does one pass and exits (handy for trying it out).
const config = require("config");
const Emails = require("../lib/passes-emails");
const Passes = require("../lib/passes");
const process = require("node:process");
const {DatabaseSync} = require("node:sqlite");
const {setTimeout} = require("node:timers/promises");

const SETTINGS = config.get("passes");
const SQLITE_FILEPATH = config.get("sqlite.filepath");
const TIMEZONE = config.get("app.timezone");
const WAIT_MS = 10 * 60 * 1000;

// The hour (0 to 23) in the library's time zone
function local_hour(now_ms, timezone = TIMEZONE) {
    return Number(new Intl.DateTimeFormat("en-US", {timeZone: timezone, hour: "numeric", hourCycle: "h23"})
        .format(new Date(now_ms)));
}

// One pass of chores. Returns what it did, for the log line and tests.
async function run_once(sqlite, now_ms = Date.now(), settings = SETTINGS) {
    const today_date = Passes.today(now_ms);
    const done = {today: today_date, no_shows: 0, pickup_reminders: 0, due_reminders: 0, failed: 0, purged: 0};
    done.no_shows = Passes.expire_missed(sqlite, today_date, now_ms);
    if(local_hour(now_ms) >= settings.reminder_hour) {
        const batches = [
            ["pickup_reminder", "pickup_reminders", Passes.pickup_reminders_due(sqlite, today_date)],
            ["due_reminder", "due_reminders", Passes.due_reminders_due(sqlite, today_date)],
        ];
        for(const [which, counter, reservations] of batches) {
            for(const reservation of reservations) {
                const result = await Emails.send(sqlite, which, reservation, now_ms);
                if(result.status === "failed") {
                    done.failed++;
                }
                else {
                    done[counter]++;
                }
            }
        }
    }
    done.purged = Passes.purge(sqlite, today_date, settings);
    return done;
}

async function main() {
    const sqlite = new DatabaseSync(SQLITE_FILEPATH);
    const once = process.argv.includes("--once");
    console.log({event: "PassesWorker.START", wait_ms: WAIT_MS, once});
    while(true) {
        try {
            console.log({event: "PassesWorker.RAN", ...await run_once(sqlite)});
        }
        catch(err) {
            console.error({event: "PassesWorker.ERROR", error: String(err?.stack ?? err)});
        }
        finally {
            if(!once) {
                await setTimeout(WAIT_MS);
            }
        }
        if(once) {
            break;
        }
    }
    sqlite.close();
    // The mailer keeps a pool of SMTP connections open; don't wait for them to time out
    process.exit(0);
}

if(require.main === module) {
    main();
}

exports.local_hour = local_hour;
exports.run_once = run_once;
