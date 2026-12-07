// Resolve to Read: small enhancements. Every page also works without JavaScript.
(() => {
    "use strict";

    function storage() {
        try {
            const key = "__ra";
            window.localStorage.setItem(key, "1");
            window.localStorage.removeItem(key);
            return window.localStorage;
        }
        catch(err) {
            return null;
        }
    }

    // ---------- join: add another reader without reloading ----------
    function setup_join(form) {
        const button = form.querySelector("[data-add-reader]");
        const list = form.querySelector("[data-readers]");
        const template = document.getElementById("ra-reader-template");
        if(!button || !list || !template) {
            return;
        }
        const MAX = 6;
        button.addEventListener("click", event => {
            event.preventDefault();
            const count = list.querySelectorAll("[data-reader-row]").length;
            if(count >= MAX) {
                return;
            }
            const html = template.innerHTML
                .replaceAll("__I__", String(count))
                .replaceAll("__N__", String(count + 1));
            list.insertAdjacentHTML("beforeend", html);
            const rows = list.querySelectorAll("[data-reader-row]");
            // Most homes share a last name: start the new reader with the first reader's
            const first_last = rows[0].querySelector("[data-last-name]")?.value ?? "";
            const new_last = rows[rows.length - 1].querySelector("[data-last-name]");
            if(new_last && first_last) {
                new_last.value = first_last;
            }
            rows[rows.length - 1].querySelector("input[type=text]").focus();
            if(count + 1 >= MAX) {
                button.hidden = true;
            }
        });
    }

    // ---------- log: only show the "other" box when it's picked ----------
    function setup_other_minutes(form) {
        const field = form.querySelector("[data-other-field]");
        if(!field) {
            return;
        }
        const update = () => {
            const other = form.querySelector("[data-other-toggle]");
            field.hidden = !other.checked;
            if(other.checked) {
                field.querySelector("input").focus();
            }
        };
        form.querySelectorAll("input[name=minutes]").forEach(input => input.addEventListener("change", update));
        const other = form.querySelector("[data-other-toggle]");
        field.hidden = !other.checked;
    }

    // ---------- timer ----------
    // Saves the start time rather than counting ticks, so it survives a sleeping
    // phone or a closed tab. Stops counting at 4 hours.
    function setup_timer(root) {
        const store = storage();
        const reader = root.dataset.reader;
        const day = root.dataset.day;
        const key = `ra-timer-${reader}`;
        const face = root.querySelector("[data-face]");
        const note = root.querySelector("[data-note]");
        const toggle = root.querySelector("[data-toggle]");
        const save = root.querySelector("[data-save]");
        const minutes_input = root.querySelector("[data-minutes]");
        const controls = root.querySelector("[data-controls]");
        const tip = root.querySelector("[data-tip]");
        const cancel = root.querySelector("[data-cancel]");
        const cancel_ask = root.querySelector("[data-cancel-ask]");
        const cancel_confirm = root.querySelector("[data-cancel-confirm]");
        const long_check = root.querySelector("[data-long-check]");
        const long_fix = root.querySelector("[data-long-fix]");
        if(!face || !toggle) {
            return;
        }
        let long_ok = false;
        const LIMIT_MS = 4 * 60 * 60 * 1000;
        const NUDGE_MS = 2 * 60 * 60 * 1000;

        let state = {running: false, started_at: 0, banked: 0, day};
        try {
            const saved = JSON.parse(store?.getItem(key) ?? "null");
            if(saved && saved.day === day) {
                state = saved;
            }
        }
        catch(err) {
            // Start fresh
        }

        const elapsed = () => Math.min(LIMIT_MS, state.banked + (state.running ? Date.now() - state.started_at : 0));
        const persist = () => {
            try {
                store?.setItem(key, JSON.stringify(state));
            }
            catch(err) {
                // Private browsing: the timer still works while the page is open
            }
        };
        const pad = n => String(n).padStart(2, "0");
        const minutes_read = () => Math.max(1, Math.min(240, Math.round(elapsed() / 60000)));
        // "45 min", "3 hr 12 min"
        const minutes_label = () => {
            const minutes = minutes_read();
            const h = Math.floor(minutes / 60);
            const m = minutes % 60;
            return h === 0 ? `${m} min` : (m === 0 ? `${h} hr` : `${h} hr ${m} min`);
        };
        const forget = () => {
            try {
                store?.removeItem(key);
            }
            catch(err) {
                // Nothing to clear
            }
        };

        function render() {
            const ms = elapsed();
            const total_seconds = Math.floor(ms / 1000);
            const h = Math.floor(total_seconds / 3600);
            const m = Math.floor(total_seconds / 60) % 60;
            const s = total_seconds % 60;
            face.textContent = h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
            root.classList.toggle("is-running", state.running);
            toggle.textContent = state.running ? "Pause" : (ms > 0 ? "Keep reading" : "Start");
            save.hidden = ms < 1000;
            if(cancel) {
                cancel.hidden = ms < 1000 || !long_check.hidden;
                cancel.querySelector("[data-cancel-time]").textContent = face.textContent;
            }
            if(ms >= LIMIT_MS && state.running) {
                pause();
                note.textContent = "We stopped at 4 hours. Tap I'm done to save it!";
            }
            else if(long_check && !long_check.hidden) {
                note.textContent = "Paused.";
            }
            else if(state.running && ms >= NUDGE_MS) {
                note.textContent = "Still reading? Wow! Tap I'm done whenever you finish.";
            }
            else if(state.running) {
                note.textContent = "Happy reading! Tap pause for a break.";
            }
            else if(ms > 0) {
                note.textContent = "Paused. Keep reading, or tap I'm done to save.";
            }
        }
        function start() {
            state.running = true;
            state.started_at = Date.now();
            persist();
            render();
        }
        function pause() {
            state.banked = elapsed();
            state.running = false;
            persist();
            render();
        }

        // The book they're reading is remembered for next time (and survives closing the page)
        const book_key = `ra-timer-book-${reader}`;
        const choices = [...root.querySelectorAll("[data-book-choice]")];
        const title_input = root.querySelector("[data-book-title]");
        const kind_input = root.querySelector("[data-book-kind]");
        try {
            const saved = JSON.parse(store?.getItem(book_key) ?? "null");
            const match = saved && choices.find(choice => choice.value === saved.book);
            if(match) {
                match.checked = true;
                // (An early version saved the page's own title here by mistake: skip that)
                if(saved.book === "new" && title_input && saved.title !== document.title) {
                    title_input.value = saved.title ?? "";
                    if(kind_input) {
                        kind_input.value = saved.kind ?? "";
                    }
                }
            }
        }
        catch(err) {
            // Use the book the page picked
        }
        const remember_book = () => {
            const picked = choices.find(choice => choice.checked);
            try {
                store?.setItem(book_key, JSON.stringify({book: picked?.value ?? "new", title: title_input?.value ?? "", kind: kind_input?.value ?? ""}));
            }
            catch(err) {
                // Private browsing
            }
        };
        choices.forEach(choice => choice.addEventListener("change", remember_book));
        title_input?.addEventListener("input", remember_book);
        kind_input?.addEventListener("change", remember_book);
        const picked_book = () => choices.find(choice => choice.checked)?.value ?? "";

        controls.hidden = false;
        tip.hidden = false;
        toggle.addEventListener("click", () => (state.running ? pause() : start()));
        save.addEventListener("submit", event => {
            // A long session might be a timer someone forgot about: check before saving
            if(elapsed() >= NUDGE_MS && !long_ok && long_check) {
                event.preventDefault();
                if(state.running) {
                    pause();
                }
                long_check.querySelector("[data-long-time]").textContent = minutes_label();
                long_fix.href = `${long_fix.getAttribute("href").split("?")[0]}?minutes=${minutes_read()}${picked_book() && picked_book() !== "new" ? `&book=${encodeURIComponent(picked_book())}` : ""}`;
                long_check.hidden = false;
                controls.hidden = true;
                cancel.hidden = true;
                long_check.querySelector("[data-long-yes]").focus();
                return;
            }
            minutes_input.value = String(minutes_read());
            forget();
        });
        if(long_check) {
            long_check.querySelector("[data-long-yes]").addEventListener("click", () => {
                long_ok = true;
                save.requestSubmit();
            });
            // Fixing the time happens on the add-reading form, so this timer is done
            long_fix.addEventListener("click", forget);
            long_check.querySelector("[data-long-back]").addEventListener("click", () => {
                long_check.hidden = true;
                controls.hidden = false;
                render();
                toggle.focus();
            });
        }

        // Backing out: "Don't save this time", then confirm, so a stray tap doesn't lose real reading
        if(cancel) {
            const close_confirm = () => {
                cancel_confirm.hidden = true;
                cancel_ask.hidden = false;
            };
            cancel_ask.addEventListener("click", () => {
                cancel_ask.hidden = true;
                cancel_confirm.hidden = false;
                cancel_confirm.querySelector("[data-cancel-no]").focus();
            });
            cancel_confirm.querySelector("[data-cancel-no]").addEventListener("click", close_confirm);
            cancel_confirm.querySelector("[data-cancel-yes]").addEventListener("click", () => {
                forget();
                state = {running: false, started_at: 0, banked: 0, day};
                close_confirm();
                render();
                note.textContent = "OK, nothing was saved. Press start whenever you're ready.";
            });
        }
        // Demo helper for the planning meeting: add ?demo to the URL to skip ahead
        if(new URLSearchParams(window.location.search).has("demo")) {
            const skip = document.createElement("button");
            skip.type = "button";
            skip.className = "ra-btn ra-btn-snow";
            skip.textContent = "Demo: skip 15 min";
            skip.addEventListener("click", () => {
                state.banked += 15 * 60 * 1000;
                persist();
                render();
            });
            controls.appendChild(skip);
        }
        render();
        window.setInterval(render, 1000);
        document.addEventListener("visibilitychange", render);
    }

    // ---------- gifts: card field, live button label, friendly checks ----------
    function setup_gift(form) {
        const submit = form.querySelector("[data-gift-submit]");
        const errors = form.querySelector("[data-card-errors]");
        const other_field = form.querySelector("[data-amount-other-field]");
        const other_input = other_field.querySelector("input");
        const who = form.dataset.who;
        const fake = form.dataset.fake === "1";
        const checked = name => form.querySelector(`input[name='${name}']:checked`);

        function amount_usd() {
            const choice = checked("amount");
            if(choice === null) {
                return null;
            }
            const value = Number.parseFloat(choice.value === "other" ? other_input.value : choice.value);
            return Number.isFinite(value) ? value : null;
        }
        function format_usd(amount) {
            return amount.toLocaleString("en-US", {
                style: "currency",
                currency: "USD",
                minimumFractionDigits: Math.round(amount * 100) % 100 === 0 ? 0 : 2,
            });
        }
        function update() {
            const other = checked("amount")?.value === "other";
            other_field.hidden = !other;
            const amount = amount_usd();
            const how_much = amount !== null && amount > 0 ? ` with ${format_usd(amount)}` : "";
            submit.textContent = who ? `Cheer on ${who}${how_much}` : `Give${how_much ? ` ${format_usd(amount)}` : ""}`;
        }
        form.addEventListener("change", event => {
            update();
            if(event.target.name === "amount" && event.target.value === "other") {
                other_input.focus();
            }
        });
        form.addEventListener("input", update);
        update();
        form.querySelector(".ra-errors")?.focus();

        let stripe = null;
        let card = null;
        if(!fake) {
            try {
                stripe = window.Stripe(form.dataset.stripeKey);
                card = stripe.elements().create("card", {
                    style: {
                        base: {
                            color: "#1c1f3f",
                            fontSize: "17px",
                            fontFamily: "Nunito, system-ui, sans-serif",
                            "::placeholder": {color: "#8a8fae"},
                        },
                        invalid: {color: "#b9332c"},
                    },
                });
                card.mount(form.querySelector("[data-card]"));
                card.on("change", event => {
                    errors.textContent = event.error?.message ?? "";
                });
            }
            catch(err) {
                errors.textContent = "Card payments aren't working right now. Please try again later.";
                submit.disabled = true;
                return;
            }
        }

        function problems() {
            const list = [];
            const amount = amount_usd();
            const minimum = Number.parseFloat(other_input.min);
            if(amount === null || amount < minimum) {
                list.push(`The smallest gift is $${minimum}.`);
            }
            for(const name of ["first_name", "last_name"]) {
                if(form.elements[name].value.trim() === "") {
                    list.push("Please enter your first and last name for the receipt.");
                }
            }
            if(!form.elements.email.checkValidity() || form.elements.email.value.trim() === "") {
                list.push("Please enter a valid email for your receipt.");
            }
            return [...new Set(list)];
        }

        window.addEventListener("pageshow", () => {
            submit.disabled = false;
            update();
        });

        form.addEventListener("submit", async event => {
            event.preventDefault();
            const found = problems();
            if(found.length > 0) {
                errors.textContent = found.join(" ");
                return;
            }
            submit.disabled = true;
            const label = submit.textContent;
            submit.textContent = "Sending your cheer...";
            errors.textContent = "";
            let hidden = form.querySelector("input[name='payment_method_id']");
            if(hidden === null) {
                hidden = document.createElement("input");
                hidden.type = "hidden";
                hidden.name = "payment_method_id";
                form.appendChild(hidden);
            }
            if(fake) {
                hidden.value = "";
                form.submit();
                return;
            }
            try {
                const {paymentMethod: payment_method, error} = await stripe.createPaymentMethod({
                    type: "card",
                    card,
                    billing_details: {
                        name: `${form.elements.first_name.value.trim()} ${form.elements.last_name.value.trim()}`,
                        email: form.elements.email.value.trim(),
                    },
                });
                if(error !== undefined) {
                    throw error;
                }
                hidden.value = payment_method.id;
                form.submit();
            }
            catch(err) {
                errors.textContent = err.message ?? "Something went wrong. Please try again.";
                submit.disabled = false;
                submit.textContent = label;
            }
        });
    }

    // ---------- goals: "My own goal" picks itself when you type, and shows the daily pace ----------
    // Same wording as friendly_minutes in lib/readathon.js
    function friendly_minutes(minutes) {
        if(minutes < 7.5) {
            return "about 5 minutes";
        }
        if(minutes < 52.5) {
            return `about ${Math.round(minutes / 5) * 5} minutes`;
        }
        const quarters = Math.round(minutes / 15);
        const hours = Math.floor(quarters / 4);
        const rest = (quarters % 4) * 15;
        const hour_words = hours === 1 ? "an hour" : `${hours} hours`;
        if(rest === 0) {
            return `about ${hour_words}`;
        }
        if(rest === 30) {
            return hours === 1 ? "about an hour and a half" : `about ${hours} and a half hours`;
        }
        return `about ${hours} ${hours === 1 ? "hour" : "hours"} ${rest} minutes`;
    }

    function setup_goal_choices(root) {
        const radio = root.querySelector("[data-own-goal]");
        const hours = root.querySelector("[data-own-hours]");
        const hint = root.querySelector("[data-own-hint]");
        if(!radio || !hours || !hint) {
            return;
        }
        const days = Number(root.dataset.days) || 31;
        const rest = root.dataset.rest || "";
        const blank = "Any number of hours, 1 or more";
        const update = () => {
            const value = Number(String(hours.value).replace(",", "."));
            hint.textContent = value >= 1 ? `${friendly_minutes(value * 60 / days)} a day${rest}` : blank;
        };
        hours.addEventListener("focus", () => { radio.checked = true; });
        hours.addEventListener("input", () => { radio.checked = true; update(); });
        radio.addEventListener("change", () => hours.focus());
        update();
    }

    // ---------- book lists: save for later and recommend, without reloading ----------
    function setup_book_action(form) {
        const button = form.querySelector("button");
        const label = form.querySelector("[data-label]");
        const on_field = form.querySelector("input[name=on]");
        form.addEventListener("submit", async event => {
            event.preventDefault();
            if(button.getAttribute("aria-busy") === "true") {
                return;
            }
            button.setAttribute("aria-busy", "true");
            try {
                const response = await fetch(form.action, {
                    method: "POST",
                    headers: {"Accept": "application/json"},
                    body: new URLSearchParams(new FormData(form)),
                    credentials: "same-origin",
                });
                if(!response.ok) {
                    throw new Error(String(response.status));
                }
                const result = await response.json();
                const is_save = form.action.endsWith("/save");
                const on = is_save ? result.saved : result.voted;
                button.setAttribute("aria-pressed", on ? "true" : "false");
                label.textContent = on ? button.dataset.on : button.dataset.off;
                on_field.value = on ? "0" : "1";
                const count = form.closest(".ra-book-card")?.querySelector("[data-recommend-count]");
                if(count && !is_save) {
                    count.hidden = !result.recommend_label;
                    count.lastElementChild.textContent = result.recommend_label ?? "";
                }
            }
            catch(err) {
                // Fall back to the plain form, which reloads the page
                form.submit();
            }
            finally {
                button.removeAttribute("aria-busy");
            }
        });
    }

    // ---------- book lists on phones: a new age or sort shows right away ----------
    function setup_filter_selects(form) {
        form.querySelectorAll("select").forEach(select => {
            select.addEventListener("change", () => form.submit());
        });
    }

    // ---------- copy the cheer link ----------
    function setup_copy(button) {
        const input = document.querySelector("[data-share-url]");
        const status = document.querySelector("[data-copy-status]");
        button.addEventListener("click", async () => {
            try {
                await navigator.clipboard.writeText(input.value);
                status.textContent = "Copied! Paste it into a text or email.";
            }
            catch(err) {
                input.select();
                status.textContent = "Select the link and copy it.";
            }
        });
    }

    document.addEventListener("DOMContentLoaded", () => {
        document.querySelectorAll("form[data-gift]").forEach(setup_gift);
        document.querySelectorAll("[data-copy]").forEach(setup_copy);
        document.querySelectorAll("form[data-join]").forEach(setup_join);
        document.querySelectorAll("form").forEach(setup_other_minutes);
        document.querySelectorAll("[data-timer]").forEach(setup_timer);
        document.querySelectorAll("[data-goal-choices]").forEach(setup_goal_choices);
        document.querySelectorAll("form[data-book-action]").forEach(setup_book_action);
        document.querySelectorAll("form[data-filter-selects]").forEach(setup_filter_selects);
    });
})();
