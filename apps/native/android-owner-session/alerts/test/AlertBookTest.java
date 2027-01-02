package dev.klaxon.v2.alerts;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Objects;

/** Offline host test of what the phone rings and when. Run by smoke/alert_book_host.py. */
public final class AlertBookTest {
    private static int checks;

    private static void same(Object expected, Object actual, String what) {
        checks++;
        if (!Objects.equals(expected, actual)) throw new AssertionError(what + ": expected " + expected + " but got " + actual);
    }

    private static void refused(Runnable work, String what) {
        checks++;
        try {
            work.run();
        } catch (IllegalArgumentException expected) {
            return;
        }
        throw new AssertionError(what + " was accepted");
    }

    private static String item(String reminder, long at, String more) {
        return "{\"id\":\"o-" + reminder + "-" + at + "\",\"reminder\":\"" + reminder + "\",\"revision\":3,\"title\":\"Title of " + reminder
            + "\",\"priority\":\"normal\",\"at\":" + at + ",\"repeats\":false" + more + "}";
    }

    private static String plan(String scope, String... items) {
        return "{\"scope\":\"" + scope + "\",\"workspace\":\"public\",\"items\":[" + String.join(",", items) + "]}";
    }

    private static List<String> names(List<AlertBook.Item> items) {
        List<String> names = new ArrayList<>();
        for (AlertBook.Item item : items) names.add(item.reminder() + "@" + item.at());
        return names;
    }

    private static List<String> shown(AlertBook book) {
        List<String> names = new ArrayList<>();
        for (AlertBook.Shown entry : book.shown) names.add(entry.item().reminder() + "@" + entry.item().at());
        return names;
    }

    private static void ringsOnceAndNotAgainAfterARestart() {
        AlertBook book = new AlertBook();
        same(List.of(), book.sync(plan("u/w", item("late", 100, ""), item("soon", 500, ""), item("later", 900, ""))), "nothing to take down");
        same(500L, book.nextAt(200), "the next ring");
        same(List.of("late@100"), names(book.takeDue(200)), "the overdue reminder rings");
        same(List.of(), names(book.takeDue(200)), "and only once");
        // The phone restarts: the book comes back from its file, and later the planner sends the same plan.
        AlertBook restarted = AlertBook.parse(book.json());
        same(book.json(), restarted.json(), "the saved book reads back the same");
        same(List.of(), names(restarted.takeDue(300)), "nothing rings again after a restart");
        restarted.sync(plan("u/w", item("late", 100, ""), item("soon", 500, ""), item("later", 900, "")));
        same(List.of(), names(restarted.takeDue(300)), "nor after the planner's next hand-over");
        // Two that came due while the phone was off ring together, earliest first.
        same(List.of("soon@500", "later@900"), names(restarted.takeDue(1000)), "what came due meanwhile");
        same(-1L, restarted.nextAt(1000), "nothing is left to ring");
        same(List.of("late@100", "soon@500", "later@900"), shown(restarted), "three notifications are up");
    }

    private static void aChangedTimeRingsAgain() {
        AlertBook book = new AlertBook();
        book.sync(plan("u/w", item("a", 100, "")));
        same(1, book.takeDue(100).size(), "rings");
        // Renamed on another device: a new occurrence at the same time does not ring again, and its notification stays.
        same(List.of(), book.sync(plan("u/w", item("a", 100, "").replace("o-a-100", "o-a-renamed").replace("Title of a", "Renamed"))), "kept");
        same(List.of(), names(book.takeDue(150)), "an edit that keeps the time is quiet");
        // Snoozed on another device: the notification comes down and it rings at the new time.
        List<AlertBook.Shown> gone = book.sync(plan("u/w", item("a", 400, "")));
        same(1, gone.size(), "the old notification is taken down");
        same(List.of(), book.rung, "the old ring is forgotten");
        same(400L, book.nextAt(150), "the new time");
        same(List.of("a@400"), names(book.takeDue(400)), "rings at the new time");
        // Answered elsewhere: nothing rings and the notification comes down.
        same(1, book.sync(plan("u/w")).size(), "taken down once answered elsewhere");
        same(-1L, book.nextAt(0), "nothing rings");
    }

    private static void aSnoozeRingsAgainBeforeTheServerHearsOfIt() {
        AlertBook book = new AlertBook();
        book.sync(plan("u/w", item("a", 100, ""), item("b", 100, ",\"description\":\"Bring notes\"")));
        same(2, book.takeDue(100).size(), "both ring");
        AlertBook.Action snooze = book.answer("u/w", "a", 100, "snooze", 400L, "key-1");
        same("o-a-100", snooze.occurrence(), "the answer names the occurrence it was given on");
        book.answer("u/w", "b", 100, "done", null, "key-2");
        same(List.of("a@400"), names(book.ringing()), "the snooze moves it and done removes it, here");
        same(List.of(), shown(book), "both notifications are answered");
        // The process dies and the phone restarts before the app is opened again.
        book = AlertBook.parse(book.json());
        same(400L, book.nextAt(100), "the snooze survives a restart");
        same(List.of(), names(book.takeDue(399)), "not before its time");
        same(List.of("a@400"), names(book.takeDue(400)), "the snoozed reminder rings again");
        // Snoozed a second time, still without the app: the second answer follows from the first.
        book.answer("u/w", "a", 400, "snooze", 700L, "key-3");
        same(List.of("a@700"), names(book.ringing()), "twice snoozed");
        same("{\"actions\":[{\"key\":\"key-1\",\"scope\":\"u/w\",\"reminder\":\"a\",\"occurrence\":\"o-a-100\",\"revision\":3,\"at\":100,"
            + "\"repeats\":false,\"kind\":\"snooze\",\"until\":400},{\"key\":\"key-2\",\"scope\":\"u/w\",\"reminder\":\"b\",\"occurrence\":\"o-b-100\","
            + "\"revision\":3,\"at\":100,\"repeats\":false,\"kind\":\"done\"},{\"key\":\"key-3\",\"scope\":\"u/w\",\"reminder\":\"a\","
            + "\"occurrence\":\"o-a-100\",\"revision\":3,\"at\":400,\"repeats\":false,\"kind\":\"snooze\",\"until\":700}]}",
            book.actionsJson(), "what the planner is given to send");
        // The app opens: the server takes the first two answers. The third still applies to what the server now has.
        book.sync(plan("u/w", item("a", 400, "")));
        book.settle(List.of("key-1", "key-2"));
        same(List.of("a@700"), names(book.ringing()), "the waiting answer still holds");
        same(List.of("a@700"), names(book.takeDue(700)), "and it rings then");
    }

    private static void anAnswerStopsApplyingOnceTheReminderHasMovedOn() {
        AlertBook book = new AlertBook();
        book.sync(plan("u/w", item("w", 100, "").replace("\"repeats\":false", "\"repeats\":true")));
        book.takeDue(100);
        same(true, book.answer("u/w", "w", 100, "done", null, "key-1").repeats(), "the answer says it repeats");
        same(List.of(), names(book.ringing()), "answered");
        // The server moved it to next week before the planner settled the answer: next week still rings.
        book.sync(plan("u/w", item("w", 7000, "")));
        same(List.of("w@7000"), names(book.ringing()), "its next time rings");
    }

    private static void aNotificationThatIsNoLongerTheBooksAnswersNothing() {
        AlertBook book = new AlertBook();
        book.sync(plan("u/w", item("a", 100, "")));
        book.takeDue(100);
        same(null, book.answer("u/w", "a", 999, "done", null, "key-1"), "another time");
        same(null, book.answer("other", "a", 100, "done", null, "key-1"), "another account");
        same(null, book.answer("u/w", "b", 100, "done", null, "key-1"), "another reminder");
        same(0, book.actions.size(), "nothing was recorded");
        book.answer("u/w", "a", 100, "open", null, "key-1");
        same(null, book.answer("u/w", "a", 100, "done", null, "key-2"), "a second tap on the same notification");
        // Opening changes nothing about what rings.
        same(List.of("a@100"), names(book.ringing()), "open leaves it due");
        refused(() -> new AlertBook().answer("u/w", "a", 100, "snooze", null, "k"), "a snooze without a time");
        refused(() -> new AlertBook().answer("u/w", "a", 100, "done", 5L, "k"), "a done with a time");
        refused(() -> new AlertBook().answer("u/w", "a", 100, "explode", null, "k"), "an unknown answer");
    }

    private static void signingOutSilencesThePhone() {
        AlertBook book = new AlertBook();
        book.sync(plan("u/w", item("a", 100, ""), item("b", 900, "")));
        book.takeDue(100);
        book.answer("u/w", "a", 100, "dismiss", null, "key-1");
        book.takeDue(900);
        List<AlertBook.Shown> gone = book.sync("{\"scope\":null}");
        same(1, gone.size(), "the notification still up is taken down");
        same(List.of(), names(book.takeDue(5000)), "nothing rings signed out");
        same(-1L, book.nextAt(0), "nothing is armed signed out");
        same(1, book.actions.size(), "the answer waits for its own account");
        same(null, AlertBook.parse(book.json()).scope, "signed out is saved");
        // Another account signs in: the first account's answer does not hide this account's reminder.
        book.sync(plan("other/w2", item("a", 100, "")));
        same(List.of("a@100"), names(book.takeDue(1000)), "the other account's reminder rings");
        // The first account again: its waiting answer still applies, so only the other reminder rings.
        book.sync(plan("u/w", item("a", 100, ""), item("b", 900, "")));
        same(List.of("b@900"), names(book.takeDue(1000)), "the answered reminder stays quiet");
    }

    private static void alertsTurnedOffRingNothing() {
        AlertBook book = new AlertBook();
        book.enabled = false;
        book.sync(plan("u/w", item("a", 100, ""), item("b", 900, "")));
        same(List.of(), names(book.takeDue(500)), "off");
        same(-1L, book.nextAt(500), "nothing armed");
        same(false, AlertBook.parse(book.json()).enabled, "off is saved");
        book.enabled = true;
        same(List.of("a@100"), names(book.takeDue(500)), "catches up once when turned on");
        same(900L, book.nextAt(500), "and arms the next");
    }

    private static void thePlanIsReadStrictly() {
        AlertBook book = new AlertBook();
        book.sync(plan("u/w", item("r", 1_700_000_000_000L, ",\"description\":\"Bring notes\"").replace("normal", "urgent")));
        same("Bring notes", book.items.get(0).description(), "the description");
        same(AlertBook.Level.URGENT, AlertBook.Level.of(book.items.get(0).priority()), "urgent");
        same(AlertBook.Level.URGENT, AlertBook.Level.of("high"), "high is urgent");
        same(AlertBook.Level.NORMAL, AlertBook.Level.of("normal"), "normal");
        same(AlertBook.Level.QUIET, AlertBook.Level.of("low"), "low is quiet");
        same(AlertBook.Level.QUIET, AlertBook.Level.of("none"), "none is quiet");
        String good = item("r", 1, "");
        for (String invalid : new String[] {
            "null", "[]", "not json", "{\"scope\":null,\"items\":[]}", "{\"scope\":\"\",\"workspace\":\"p\",\"items\":[]}",
            "{\"scope\":\"u/w\",\"workspace\":\"p\",\"items\":[],\"extra\":1}", "{\"scope\":\"u/w\",\"workspace\":\"p\"}",
            plan("u/w", good.replace("\"revision\":3", "\"revision\":0")), plan("u/w", good.replace("Title of r", "")),
            plan("u/w", good.replace("normal", "loud")), plan("u/w", good.replace("\"at\":1", "\"at\":9000000000000000")),
            plan("u/w", good.replace("\"at\":1", "\"at\":1.5")), plan("u/w", good.replace("\"repeats\":false", "\"repeats\":0")),
            plan("u/w", good.replace("\"repeats\":false", "\"repeats\":false,\"extra\":1")),
            plan("u/w", good.replace("\"reminder\":\"r\"", "\"reminder\":\"" + "r".repeat(129) + "\"")),
        }) {
            refused(() -> new AlertBook().sync(invalid), invalid);
        }
        String[] many = new String[AlertBook.MAX_ITEMS + 1];
        java.util.Arrays.fill(many, good);
        refused(() -> new AlertBook().sync(plan("u/w", many)), "too many reminders");
        // A refused plan changes nothing.
        AlertBook kept = new AlertBook();
        kept.sync(plan("u/w", good));
        refused(() -> kept.sync("{\"scope\":7}"), "a number for a scope");
        same(List.of("r@1"), names(kept.ringing()), "the previous plan stays");
        // A file that cannot be read is an empty book, not a crash.
        same(new AlertBook().json(), AlertBook.parse("{\"plan\":{\"scope\":5}}").json(), "a damaged file");
        same(new AlertBook().json(), AlertBook.parse("garbage").json(), "garbage");
    }

    private static final String KEY = "kla_" + "k".repeat(43);
    private static final String CHECK = ",\"check\":{\"url\":\"https://site.test/alerts/plan\",\"key\":\"" + KEY + "\"}";

    private static String checked(String plan) {
        return plan.substring(0, plan.length() - 1) + CHECK + "}";
    }

    private static void aPlanReadWhileClosedTakesDownWhatWasAnsweredElsewhere() {
        AlertBook book = new AlertBook();
        same(false, book.checking(), "no key, no reading");
        book.sync(plan("u/w", item("a", 100, ""), item("b", 200, "")));
        same(false, book.checking(), "a plan without a key");
        same(null, book.beginPull(0, false, true), "no request without a key");
        same(List.of("a@100", "b@200"), names(book.ringing()), "the planner's plan stays");

        book.sync(checked(plan("u/w", item("a", 100, ""), item("b", 200, ""))));
        same(true, book.checking(), "holds the key");
        same(List.of("a@100"), names(book.takeDue(150)), "a rings");
        // The next hand-over without a key keeps it; the key survives a restart.
        book.sync(plan("u/w", item("a", 100, ""), item("b", 200, "")));
        same(new AlertBook.Check("https://site.test/alerts/plan", KEY), book.check, "kept for the same scope");
        AlertBook restarted = AlertBook.parse(book.json());
        same(book.check, restarted.check, "the key reads back");

        // Done on the computer while the planner is closed, and a reminder added there: the read takes a down and adds c.
        AlertBook.Pull read = restarted.beginPull(150, false, true);
        List<AlertBook.Shown> gone = restarted.pulled(read, plan("u/w", item("b", 200, ""), item("c", 300, "")));
        same(1, gone.size(), "a's notification comes down");
        same("a", gone.get(0).item().reminder(), "it is a's");
        same(List.of("b@200", "c@300"), names(restarted.ringing()), "b and the new c ring");
        same(true, restarted.checking(), "the read keeps the key");
        // A read for another account or workspace is ignored.
        same(List.of(), restarted.pulled(read, plan("u/other")), "another scope");
        same(List.of("b@200", "c@300"), names(restarted.ringing()), "unchanged");
        refused(() -> restarted.pulled(read, checked(plan("u/w"))), "a read that carries a key");
        refused(() -> restarted.pulled(read, "{\"scope\":null}"), "a read that is a sign-out");

        // Another account, alerts turned off, or signing out end the reading.
        AlertBook other = AlertBook.parse(restarted.json());
        other.sync(plan("u/other"));
        same(false, other.checking(), "a new scope does not inherit the key");
        same(List.of(), other.pulled(read, plan("u/w")), "ignore a reply after changing workspace");
        other.sync(checked(plan("u/w")).replace(KEY, "kla_" + "n".repeat(43)));
        other.pulled(read, plan("u/w", item("old", 400, "")));
        same(List.of(), other.ringing(), "an old response cannot update reminders after key rotation");
        restarted.enabled = false;
        same(false, restarted.checking(), "alerts off");
        restarted.enabled = true;
        restarted.sync("{\"scope\":null}");
        same(false, restarted.checking(), "signed out");
        same(null, restarted.check, "the key is erased");

        String good = plan("u/w");
        for (String bad : new String[] {
            CHECK.replace("https://", "http://"), CHECK.replace(KEY, "kla_short"), CHECK.replace(KEY, "klx_" + "k".repeat(43)),
            CHECK.replace("\"key\"", "\"extra\":1,\"key\""), CHECK.replace("alerts/plan", "alerts plan"), ",\"check\":null",
        }) {
            String invalid = good.substring(0, good.length() - 1) + bad + "}";
            refused(() -> new AlertBook().sync(invalid), invalid);
        }
    }

    private static void answersAreBoundedAndSettledByKey() {
        AlertBook book = new AlertBook();
        book.sync(plan("u/w", item("a", 100, "")));
        for (int index = 0; index <= AlertBook.MAX_ACTIONS; index++) {
            book.shown.add(new AlertBook.Shown("u/w", book.items.get(0)));
            book.answer("u/w", "a", 100, "open", null, "key-" + index);
        }
        same(AlertBook.MAX_ACTIONS, book.actions.size(), "the oldest answer was dropped");
        same("key-1", book.actions.get(0).key(), "oldest first");
        book.settle(List.of("key-1", "key-200", "absent"));
        same(AlertBook.MAX_ACTIONS - 2, book.actions.size(), "settled by key");
    }

    private static void theStoreKeepsTheBookAcrossProcesses() throws Exception {
        Path directory = Files.createTempDirectory("klaxon-alert-book-");
        try {
            File folder = directory.resolve("alerts").toFile();
            AlertStore store = new AlertStore(folder);
            // Reading an empty book writes nothing: a signed-out install keeps no file.
            same(-1L, store.change(book -> book.nextAt(0)), "nothing armed in a new install");
            same(false, folder.exists(), "no file for an empty book");
            store.change(book -> book.sync(plan("u/w", item("private", 100, ""))));
            File file = new File(folder, "alerts.json");
            same(true, new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8).contains("Title of private"), "saved");
            same(false, new File(folder, "alerts.json.staged").exists(), "no staging file is left");
            // Another process: a new store on the same folder.
            same(List.of("private@100"), names(new AlertStore(folder).change(book -> book.takeDue(100))), "a later process rings from the file");
            same(List.of(), names(new AlertStore(folder).change(book -> book.takeDue(100))), "and the next one knows it rang");
            // A damaged file is an empty book; the next hand-over repairs it.
            Files.write(file.toPath(), "{".getBytes(StandardCharsets.UTF_8));
            same(-1L, new AlertStore(folder).change(book -> book.nextAt(0)), "a damaged file rings nothing");
            new AlertStore(folder).change(book -> book.sync(plan("u/w", item("private", 100, ""))));
            same(List.of("private@100"), names(new AlertStore(folder).change(AlertBook::ringing)), "repaired by the next hand-over");
        } finally {
            try (var files = Files.walk(directory)) {
                files.sorted(java.util.Comparator.reverseOrder()).forEach(path -> path.toFile().delete());
            }
        }
    }

    private static void dailyBriefingIsSeparateFromReminderAnswers() {
        AlertBook book = new AlertBook();
        String base = checked(plan("u/w", item("a", 500, "")));
        String window = ",\"briefing\":{\"day\":\"2027-01-01\",\"ready\":true,\"notBefore\":1000,"
            + "\"expiresAt\":61201000,\"nextMorning\":86401000}}";
        String fromServer = "{\"scope\":\"u/w\"" + window;
        String live = base.substring(0, base.length() - 1) + window;
        book.sync(base);
        same(-1L, book.nextBriefingCheck(0), "an old server supplies no briefing clock");
        book.sync(live.replace("true", "false"));
        same(1000L, book.nextBriefingCheck(0), "wake in the morning");
        same(901000L, book.nextBriefingCheck(1000), "retry in fifteen minutes");
        same(86401000L, book.nextBriefingCheck(10801000), "bounded morning reads");
        same(null, book.takeBriefing(1000), "nothing to read yet");
        AlertBook.Pull morning = book.beginPull(1000, true, true);
        book.pulled(morning, fromServer.replace("u/w", "other/w"));
        same(null, book.takeBriefing(1000), "ignore replies for another user");
        refused(() -> book.pulled(morning, fromServer.replace("true", "2")), "malformed flag");
        refused(() -> book.pulled(morning, fromServer.replace("61201000", "1")), "backward clock");
        refused(() -> book.pulled(morning, fromServer.replace("true", "true,\"text\":\"private\"")), "unexpected content");
        book.pulled(morning, fromServer);
        same(false, book.needsBriefing(999), "no further day-plan reads after publication");
        same(true, book.needsBriefing(61201000), "ordinary checks can pick up tomorrow’s briefing");
        same(500L, book.nextAt(0), "morning checks leave the reminder intact");
        same(null, book.takeBriefing(999), "no overnight alert");
        book.briefings = false;
        same(-1L, book.nextBriefingCheck(1), "independent opt out");
        same(false, AlertBook.parse(book.json()).briefings, "saved preference");
        same(null, book.takeBriefing(1000), "no briefing when disabled");
        same(500L, book.nextAt(0), "reminder still armed");
        book.briefings = true;
        book.enabled = false;
        same(null, book.takeBriefing(1000), "master off");
        book.enabled = true;
        same("2027-01-01", book.takeBriefing(1000).day(), "first alert");
        book.missedBriefing("2027-01-01");
        same("2027-01-01", book.takeBriefing(1001).day(), "a failed post can try again");
        same(86401000L, book.nextBriefingCheck(1001), "stop morning checks once ready");
        AlertBook saved = AlertBook.parse(book.json());
        saved.sync(live);
        same(null, saved.takeBriefing(1002), "edits and process restarts do not repeat an alert");
        same(false, saved.openBriefing("u/other", "2027-01-01", 1002, "bad"), "wrong workspace");
        same(false, saved.openBriefing("u/w", "2027-01-01", 61201000, "bad"), "expired tap");
        same(true, saved.openBriefing("u/w", "2027-01-01", 1002, "read"), "open Dot");
        AlertBook restarted = AlertBook.parse(saved.json());
        same("{\"actions\":[],\"openBriefing\":{\"key\":\"read\",\"scope\":\"u/w\",\"expiresAt\":61201000}}",
            restarted.actionsJson(), "a tap survives cold start without a reminder mutation");
        restarted.settle(List.of("read"));
        same("{\"actions\":[]}", restarted.actionsJson(), "consume once");
        same(null, restarted.takeBriefing(61201000), "never notify yesterday");
        String plan = plan("u/w", item("a", 500, ""));
        AlertBook.Pull tomorrow = restarted.beginPull(86401000L, false, true);
        restarted.pulled(tomorrow, withBriefing(plan, "2027-01-02", true, 86401000L, 86401000L + DAY));
        same("2027-01-02", restarted.takeBriefing(86401000L).day(), "next day from the normal reminder check");
        saved.sync(plan("u/other"));
        same("{\"actions\":[]}", saved.actionsJson(), "workspace switch drops pending tap");
        same(null, saved.takeBriefing(1200), "workspace switch drops cached briefing");
        AlertBook offline = new AlertBook();
        offline.sync(live.replace(CHECK, ""));
        same(1000L, offline.nextBriefingCheck(0), "an overnight brief works offline");
        offline.sync("{\"scope\":null}");
        same(-1L, offline.nextBriefingCheck(0), "no check after sign out");
    }

    // Chicago springs forward between these two mornings. The phone's timezone is irrelevant.
    private static final long SATURDAY = Instant.parse("2027-03-13T13:00:00Z").toEpochMilli();
    private static final long SUNDAY = Instant.parse("2027-03-14T12:00:00Z").toEpochMilli();
    private static final long DAY = 86_400_000L;
    private static final String SCOPE = "{\"scope\":\"u/w\"}";
    private static final String SATURDAY_PLAN = withBriefing(checked(plan("u/w")), "2027-03-13", true, SATURDAY, SUNDAY);

    // The fixture dates have 17 hours between 7 AM and midnight in both planner zones.
    private static String withBriefing(String payload, String day, boolean ready, long morning, long nextMorning) {
        return payload.substring(0, payload.length() - 1) + ",\"briefing\":{\"day\":\"" + day + "\",\"ready\":" + ready
            + ",\"notBefore\":" + morning + ",\"expiresAt\":" + (morning + 17 * 3_600_000L) + ",\"nextMorning\":" + nextMorning + "}}";
    }

    private static void briefingRecoversAfterMissingAnEntireMorning() {
        AlertBook book = new AlertBook();
        book.sync(SATURDAY_PLAN);
        same(SUNDAY, book.nextBriefingCheck(SATURDAY), "follow the planner's 23-hour day");
        same(SUNDAY + 900_000L, book.nextBriefingCheck(SUNDAY), "offline on the next morning");
        same(SUNDAY + DAY, book.nextBriefingCheck(SUNDAY + 3 * 3_600_000L), "retry on Monday after missing Sunday");
        AlertBook restarted = AlertBook.parse(book.json());
        same(SUNDAY + 4 * DAY, restarted.nextBriefingCheck(SUNDAY + 4 * DAY - 1), "several missed days, one future check");
        same(SUNDAY + 5 * DAY, restarted.nextBriefingCheck(SUNDAY + 4 * DAY), "no burst of missed checks");
        same(null, restarted.takeBriefing(SUNDAY + 4 * DAY), "a recovery check can never post Saturday's brief");
        restarted.briefings = false;
        same(-1L, restarted.nextBriefingCheck(SUNDAY + 4 * DAY), "opt out cancels recovery");
        restarted.briefings = true;
        restarted.check = null;
        same(-1L, restarted.nextBriefingCheck(SUNDAY + 4 * DAY), "no recovery without a key");
    }

    private static void aRecoveryReadUsesTheCurrentPlannerZone() {
        AlertBook book = new AlertBook();
        book.sync(SATURDAY_PLAN);
        long thursday = SUNDAY + 4 * DAY;
        long losAngeles = Instant.parse("2027-03-18T14:00:00Z").toEpochMilli();
        AlertBook.Pull recovery = book.beginPull(thursday, true, true);
        same("only", recovery.briefingMode(), "a recovery check skips the reminder list");
        book.pulled(recovery, withBriefing(SCOPE, "2027-03-18", true, losAngeles, losAngeles + DAY));
        AlertBook restarted = AlertBook.parse(book.json());
        same(losAngeles, restarted.nextBriefingCheck(thursday), "the new zone sets the real alarm");
        same(null, restarted.takeBriefing(thursday), "the estimated wake cannot post early");
        same(null, restarted.beginPull(losAngeles, true, true), "no extra network request for the saved brief");
        same("2027-03-18", restarted.takeBriefing(losAngeles).day(), "ready offline at the new 7 AM");
        same(null, AlertBook.parse(restarted.json()).takeBriefing(losAngeles + 1), "notify once after recovery");
        same(losAngeles + DAY, restarted.nextBriefingCheck(losAngeles), "return to the planner schedule");
    }

    private static void morningReadsAreSharedAcrossAlarmsAndRestarts() throws Exception {
        Path directory = Files.createTempDirectory("klaxon-briefing-");
        try {
            File folder = directory.toFile();
            AlertStore store = new AlertStore(folder);
            store.change(book -> book.sync(SATURDAY_PLAN));
            same(null, store.change(book -> book.beginPull(SUNDAY - 1, true, true)), "stale alarm before the planner morning");
            same("include", store.change(book -> book.beginPull(SUNDAY - 1, false, true)).briefingMode(), "overnight plan can still cache a brief");
            same(null, store.change(book -> book.beginPull(SUNDAY, true, false)), "blocked channel skips a briefing wake");
            same(null, store.change(book -> book.beginPull(SUNDAY, false, false)).briefingMode(), "blocked channel still checks reminders");

            same("include", store.change(book -> book.beginPull(SUNDAY, false, true)).briefingMode(), "normal plan claims the morning check");
            same(null, store.change(book -> book.beginPull(SUNDAY + 1, true, true)), "no second HTTP request for the morning alarm");
            AlertStore restart = new AlertStore(folder);
            same(null, restart.change(book -> book.beginPull(SUNDAY + 2, true, true)), "a restarted receiver sees the claim");
            same(SUNDAY + 900_000L, restart.change(book -> book.nextBriefingCheck(SUNDAY + 3)), "duplicates do not move the alarm");
            same("only", restart.change(book -> book.beginPull(SUNDAY + 900_000L, true, true)).briefingMode(), "retry after offline read");
            same(null, restart.change(book -> book.beginPull(SUNDAY + 900_001L, false, true)).briefingMode(), "reminder check skips the same day-plan read");

            same("only", restart.change(book -> book.beginPull(SUNDAY, true, true)).briefingMode(), "a corrected clock cannot strand the check");
            String renewed = SATURDAY_PLAN.replace(KEY, "kla_" + "n".repeat(43));
            restart.change(book -> book.sync(renewed));
            same("only", restart.change(book -> book.beginPull(SUNDAY, true, true)).briefingMode(), "a new key does not inherit a failed request");
            restart.change(book -> book.sync(renewed.replace("u/w", "u/other")));
            same("only", restart.change(book -> book.beginPull(SUNDAY, true, true)).briefingMode(), "another workspace checks independently");
            restart.change(book -> book.sync("{\"scope\":null}"));
            same(null, restart.change(book -> book.beginPull(SUNDAY + 900_000L, true, true)), "sign out prevents future reads");
        } finally {
            Files.deleteIfExists(directory.resolve("alerts.json"));
            Files.delete(directory);
        }
    }

    private static void lateReadsCannotReplaceANewerBriefing() {
        String pending = withBriefing(checked(plan("u/w")), "2027-03-13", false, SATURDAY, SUNDAY);
        AlertBook book = new AlertBook();
        book.sync(pending);
        AlertBook.Pull read = book.beginPull(SATURDAY, false, true);
        book.sync(SATURDAY_PLAN);
        book.pulled(read, withBriefing(plan("u/w", item("new", SATURDAY, "")), "2027-03-13", false, SATURDAY, SUNDAY));
        same(SATURDAY, book.nextAt(0), "still accept the reminder from a delayed plan");
        same(true, book.hasBriefing(SATURDAY), "a delayed plan cannot undo foreground publication");

        AlertBook.Pull wake = book.beginPull(SUNDAY, true, true);
        long later = SUNDAY + 2 * 3_600_000L;
        book.sync(withBriefing(plan("u/w"), "2027-03-14", true, later, later + DAY));
        book.pulled(wake, withBriefing(SCOPE, "2027-03-14", true, SUNDAY, SUNDAY + DAY));
        same(null, book.takeBriefing(SUNDAY), "a late morning reply cannot bring back the old zone");
        same(later, book.nextBriefingCheck(SUNDAY), "keep the new zone even for the same calendar day");
    }

    public static void main(String[] args) throws Exception {
        dailyBriefingIsSeparateFromReminderAnswers();
        briefingRecoversAfterMissingAnEntireMorning();
        aRecoveryReadUsesTheCurrentPlannerZone();
        morningReadsAreSharedAcrossAlarmsAndRestarts();
        lateReadsCannotReplaceANewerBriefing();
        ringsOnceAndNotAgainAfterARestart();
        aChangedTimeRingsAgain();
        aSnoozeRingsAgainBeforeTheServerHearsOfIt();
        anAnswerStopsApplyingOnceTheReminderHasMovedOn();
        aNotificationThatIsNoLongerTheBooksAnswersNothing();
        signingOutSilencesThePhone();
        alertsTurnedOffRingNothing();
        thePlanIsReadStrictly();
        aPlanReadWhileClosedTakesDownWhatWasAnsweredElsewhere();
        answersAreBoundedAndSettledByKey();
        theStoreKeepsTheBookAcrossProcesses();
        System.out.println("Passed " + checks + " alert book checks");
    }
}
