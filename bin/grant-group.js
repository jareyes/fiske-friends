#!/usr/bin/env node
// Puts someone in a group, or takes them out of it. For library desk staff, the group is "passes".
//
//   node bin/grant-group.js pat@example.com passes                       someone who already has an account
//   node bin/grant-group.js --create pat@example.com passes Pat Reader   a new account (not an admin), plus a
//                                                                        link for them to choose a password
//   node bin/grant-group.js pat@example.com passes --remove              when they leave
//   node bin/grant-group.js --list passes                                who's in the group
const config = require("config");
const crypto = require("node:crypto");
const process = require("node:process");
const {DatabaseSync} = require("node:sqlite");
const User = require("../lib/user");

const APP = config.get("app");
const SQLITE_FILEPATH = config.get("sqlite.filepath");
const LINK_DAYS = 7;

function group_id(sqlite, name) {
    const row = sqlite.prepare("SELECT group_id FROM groups WHERE name = :name").get({name});
    return row?.group_id ?? null;
}

function grant(sqlite, email, group_name) {
    const user = User.get_by_email(sqlite, email);
    const group = group_id(sqlite, group_name);
    if(user === null) {
        return `There's no account for ${email}.`;
    }
    if(group === null) {
        return `There's no group named ${group_name}.`;
    }
    const {changes} = sqlite.prepare(
        "INSERT OR IGNORE INTO permissions (user_id, group_id) VALUES (:user_id, :group_id)",
    ).run({user_id: user.user_id, group_id: group});
    return changes > 0 ? `Added ${email} to ${group_name}.` : `${email} was already in ${group_name}.`;
}

function revoke(sqlite, email, group_name) {
    const user = User.get_by_email(sqlite, email);
    const group = group_id(sqlite, group_name);
    if(user === null || group === null) {
        return user === null ? `There's no account for ${email}.` : `There's no group named ${group_name}.`;
    }
    const {changes} = sqlite.prepare(
        "DELETE FROM permissions WHERE user_id = :user_id AND group_id = :group_id",
    ).run({user_id: user.user_id, group_id: group});
    return changes > 0 ? `Took ${email} out of ${group_name}.` : `${email} wasn't in ${group_name}.`;
}

// A new account with a random password nobody knows, and a link to choose a real one (good for a week)
async function create(sqlite, email, first_name, last_name) {
    if(User.get_by_email(sqlite, email) !== null) {
        return {message: `${email} already has an account.`};
    }
    const password_hash = await User.hash_password(crypto.randomBytes(32).toString("hex"));
    const user = User.create(sqlite, {first_name, last_name, email, password_hash});
    const token = User.reset_token(user, LINK_DAYS * 24 * 60 * 60 * 1000);
    return {user, link: `${APP.protocol}://${APP.domain}/${APP.mounts.auth}/reset/${token}`};
}

function members(sqlite, group_name) {
    return sqlite.prepare(
        `SELECT u.email, u.first_name, u.last_name FROM permissions p
         JOIN groups g ON g.group_id = p.group_id JOIN users u ON u.user_id = p.user_id
         WHERE g.name = :group_name ORDER BY u.last_name, u.first_name`,
    ).all({group_name});
}

async function main(args) {
    const sqlite = new DatabaseSync(SQLITE_FILEPATH);
    try {
        if(args[0] === "--create") {
            const [, email, group_name, first_name, ...last] = args;
            if(!email || !group_name || !first_name || last.length === 0) {
                console.log("Usage: grant-group.js --create <email> <group> <first name> <last name>");
                return 1;
            }
            const {message, link} = await create(sqlite, email, first_name, last.join(" "));
            if(!link) {
                console.log(message);
                return 1;
            }
            console.log(grant(sqlite, email, group_name));
            console.log(`Send them this link to choose a password (it works once, for ${LINK_DAYS} days):\n${link}`);
            return 0;
        }
        if(args[0] === "--list" && args[1]) {
            const list = members(sqlite, args[1]);
            console.log(list.length ? list.map(u => `${u.first_name} ${u.last_name} <${u.email}>`).join("\n") : `Nobody is in ${args[1]}.`);
            return 0;
        }
        const [email, group_name, flag] = args;
        if(!email || !group_name || (flag && flag !== "--remove")) {
            console.log("Usage: grant-group.js <email> <group> [--remove]\n       grant-group.js --create <email> <group> <first name> <last name>\n       grant-group.js --list <group>");
            return 1;
        }
        console.log(flag === "--remove" ? revoke(sqlite, email, group_name) : grant(sqlite, email, group_name));
        return 0;
    }
    finally {
        sqlite.close();
    }
}

if(require.main === module) {
    main(process.argv.slice(2)).then(code => {
        process.exitCode = code;
    });
}

exports.create = create;
exports.grant = grant;
exports.members = members;
exports.revoke = revoke;
