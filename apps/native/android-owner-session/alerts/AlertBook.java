package dev.klaxon.v2.alerts;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Objects;
import java.util.Set;

/**
 * What rings on this phone and when, apart from any alarm or notification.
 *
 * The planner hands over the open reminders of the signed-in workspace whenever they change. This book keeps them on
 * the phone, so they ring with the app closed and after a restart. It remembers what has already rung, which
 * notifications are up, and the answers given on a notification until the planner has passed them to the server.
 * Until then an answer is applied here as well: a snoozed reminder rings again at its new time and an answered one
 * stays quiet, with or without a connection.
 *
 * The same rules as the Windows app's book, apps/native/src-tauri/src/alert_plan.rs.
 */
final class AlertBook {
    static final int MAX_ITEMS = 200;
    static final int MAX_ACTIONS = 200;
    private static final int MAX_ID = 128;
    private static final int MAX_TITLE = 2048;
    private static final int MAX_DESCRIPTION = 4096;
    private static final long BRIEFING_INTERVAL = 15 * 60_000L;
    private static final long DAY = 24 * 3_600_000L;
    private static final long MAX_INSTANT = 8_640_000_000_000_000L;
    private static final Set<String> PRIORITIES = Set.of("none", "low", "normal", "high", "urgent");
    private static final Set<String> KINDS = Set.of("snooze", "done", "dismiss", "open");
    private static final ObjectMapper JSON = new ObjectMapper();

    enum Level {
        QUIET, NORMAL, URGENT;

        static Level of(String priority) {
            return switch (priority) {
                case "high", "urgent" -> URGENT;
                case "normal" -> NORMAL;
                default -> QUIET;
            };
        }
    }

    record Item(String id, String reminder, long revision, String title, String description, String priority, long at,
                boolean repeats) {
        Item at(long time) {
            return new Item(id, reminder, revision, title, description, priority, time, repeats);
        }
    }

    /** An answer given on a notification. The planner sends it to the server under key, so one answer applies once. */
    record Action(String key, String scope, String reminder, String occurrence, long revision, long at, boolean repeats,
                  String kind, Long until) {}

    /** One reminder and one ring time. A reminder rings once for each time it comes due on this phone. */
    record Rung(String reminder, long at) {}

    /** A notification that was posted and not answered: what its buttons act on, also in a later process. */
    record Shown(String scope, Item item) {}

    /**
     * Where this phone reads its plan again while the planner is closed, and the read-only key that lets it. It belongs
     * to the plan's scope and goes with it.
     */
    record Check(String url, String key) {}

    // A briefing is a single tap to Dot. It has no reminder, text, revision,
    // snooze or completion action. Edits to the same day never ring twice.
    record Briefing(String day, boolean ready, long notBefore, long expiresAt, long nextMorning) {}
    Briefing briefing;
    boolean briefings = true;
    private long briefingReadAt = -1;
    private String postedDay;
    private String openBriefing;

    private static Briefing briefing(JsonNode value) {
        requireFields(value, Set.of("day", "ready", "notBefore", "expiresAt", "nextMorning"));
        String day = id(value.get("day"));
        long start = instant(value.get("notBefore"));
        long end = instant(value.get("expiresAt"));
        long next = instant(value.get("nextMorning"));
        if (!day.matches("[0-9]{4}-[0-9]{2}-[0-9]{2}") || start < 0 || end <= start || next <= end
                || next - start > 26 * 3_600_000L) throw new IllegalArgumentException("briefing");
        return new Briefing(day, flag(value.get("ready")), start, end, next);
    }

    private void updateBriefing(Briefing next) {
        if (next == null) return;
        if (briefing == null || !next.day().equals(briefing.day())) openBriefing = null;
        briefing = next;
    }

    // Once a brief is published, its text may change but its notification
    // cannot. Regular background reads can skip the day plan until tomorrow.
    boolean needsBriefing(long now) {
        return briefings && (briefing == null || !briefing.ready() || now >= briefing.expiresAt());
    }

    record Pull(String scope, Check check, String briefingMode, Briefing previous) {}

    // Called under the store lock before doing any network I/O. A plan read and
    // a morning wake can arrive together, including just after a process restart.
    Pull beginPull(long now, boolean briefingOnly, boolean available) {
        if (!checking()) return null;
        boolean include = available && needsBriefing(now) && claimBriefingRead(now, briefingOnly);
        if (briefingOnly && !include) return null;
        String mode = include ? (briefingOnly ? "only" : "include") : null;
        return new Pull(scope, check, mode, briefing);
    }

    private long briefingMorning(long now) {
        return now < briefing.expiresAt() ? briefing.notBefore() : briefing.nextMorning();
    }

    private boolean claimBriefingRead(long now, boolean briefingOnly) {
        // Routine plan reads can discover a new window or cache a brief overnight.
        if (briefing == null) return !briefingOnly;
        long morning = briefingMorning(now);
        if (now < morning) return !briefingOnly;
        long slot = morning + (now - morning) / BRIEFING_INTERVAL * BRIEFING_INTERVAL;
        if (briefingReadAt >= slot && briefingReadAt <= now) return false;
        briefingReadAt = now;
        return true;
    }

    boolean hasBriefing(long now) {
        return enabled && briefings && scope != null && briefing != null && briefing.ready()
            && now >= briefing.notBefore() && now < briefing.expiresAt();
    }

    Briefing takeBriefing(long now) {
        if (!hasBriefing(now) || briefing.day().equals(postedDay)) return null;
        postedDay = briefing.day();
        return briefing;
    }

    void missedBriefing(String day) {
        if (day.equals(postedDay)) postedDay = null;
    }

    boolean openBriefing(String account, String day, long now, String key) {
        if (!hasBriefing(now) || !scope.equals(account) || !briefing.day().equals(day) || !day.equals(postedDay)) return false;
        openBriefing = key;
        return true;
    }

    // One morning wake for a saved brief. While waiting for publication,
    // use small quarter-hour checks for at most three hours. The usual
    // background plan checks still see a briefing published later in the day.
    long nextBriefingCheck(long now) {
        if (!enabled || !briefings || scope == null || briefing == null) return -1;
        if (now < briefing.notBefore() && briefing.ready()) return briefing.notBefore();
        if (!checking()) return -1;
        long morning = briefingMorning(now);
        if (now < morning) return morning;
        if (now < morning + 3 * 3_600_000L && (now >= briefing.expiresAt() || !briefing.ready())) {
            return morning + ((now - morning) / BRIEFING_INTERVAL + 1) * BRIEFING_INTERVAL;
        }
        if (now < briefing.nextMorning()) return briefing.nextMorning();
        // Both mornings passed offline. Keep one daily opportunity to fetch a fresh
        // planner window, even when the phone sleeps through non-waking plan reads.
        // This estimate is only for a read. It must never advance the delivery window.
        return morning + ((now - morning) / DAY + 1) * DAY;
    }

    /** The account and workspace the plan belongs to. Null: signed out, or nothing handed over yet. */
    String scope;
    String workspace;
    Check check;
    List<Item> items = new ArrayList<>();
    final List<Rung> rung = new ArrayList<>();
    final List<Action> actions = new ArrayList<>();
    final List<Shown> shown = new ArrayList<>();
    boolean enabled = true;
    /** The notification permission has been asked for once; Android decides whether it may be asked again. */
    boolean asked;

    // ---- The planner's plan ----

    /**
     * Takes the planner's current plan, or {"scope":null} once the owner is known to be signed out. Returns the
     * notifications that are up for reminders which no longer ring (answered or moved elsewhere), to be taken down.
     * Answers still waiting stay, each under its own scope, for the planner to apply or drop when it next signs in.
     * A plan without a check keeps the one already held for the same scope: the planner hands its key over a moment
     * after the first plan of a session.
     */
    List<Shown> sync(String payload) {
        JsonNode plan = plan(payload);
        String nextScope = null;
        String nextWorkspace = null;
        Check nextCheck = null;
        Briefing window = null;
        List<Item> next = new ArrayList<>();
        if (plan.size() == 1 && plan.path("scope").isNull()) {
            // Signed out.
        } else {
            requireFields(plan, Set.of("scope", "workspace", "items", "check", "briefing"));
            if (plan.has("briefing")) window = briefing(plan.get("briefing"));
            nextScope = id(plan.get("scope"));
            nextWorkspace = id(plan.get("workspace"));
            next = items(plan.get("items"));
            if (plan.has("check")) nextCheck = check(plan.get("check"));
            else if (nextScope.equals(scope)) nextCheck = check;
        }
        if (!Objects.equals(check, nextCheck)) briefingReadAt = -1;
        check = nextCheck;
        List<Shown> gone = apply(nextScope, nextWorkspace, next);
        updateBriefing(window);
        return gone;
    }

    /**
     * Takes a plan this phone read from the server with its check, in the same form without a check. A plan for
     * another account or workspace than the one held is ignored: the planner has moved on since. Returns the
     * notifications to take down, as sync does.
     */
    List<Shown> pulled(Pull pull, String payload) {
        if (!pull.scope().equals(scope) || !pull.check().equals(check)) return List.of();
        JsonNode plan = plan(payload);
        // A foreground sync may have announced publication or a new planner zone
        // while the request was in flight. Keep that window and still take reminders.
        boolean current = checking() && briefings && pull.briefingMode() != null && Objects.equals(pull.previous(), briefing);
        if ("only".equals(pull.briefingMode())) {
            requireFields(plan, Set.of("scope", "briefing"));
            if (current && scope.equals(id(plan.get("scope")))) updateBriefing(briefing(plan.path("briefing")));
            return List.of();
        }
        requireFields(plan, Set.of("scope", "workspace", "items", "briefing"));
        Briefing window = plan.has("briefing") ? briefing(plan.get("briefing")) : null;
        String pulledScope = id(plan.get("scope"));
        String pulledWorkspace = id(plan.get("workspace"));
        List<Item> next = items(plan.get("items"));
        if (!scope.equals(pulledScope)) return List.of();
        if (current) updateBriefing(window);
        return apply(pulledScope, pulledWorkspace, next);
    }

    /** The phone can read its plan again by itself: signed in, alerts on, and holding a key. */
    boolean checking() {
        return scope != null && check != null && enabled;
    }

    private static JsonNode plan(String payload) {
        JsonNode plan;
        try {
            plan = JSON.readTree(payload);
        } catch (Exception error) {
            throw new IllegalArgumentException("plan");
        }
        if (plan == null || !plan.isObject()) throw new IllegalArgumentException("plan");
        return plan;
    }

    private static List<Item> items(JsonNode list) {
        if (list == null || !list.isArray() || list.size() > MAX_ITEMS) throw new IllegalArgumentException("items");
        List<Item> next = new ArrayList<>();
        for (JsonNode node : list) next.add(item(node));
        return next;
    }

    private static Check check(JsonNode node) {
        requireFields(node, Set.of("url", "key"));
        JsonNode url = node.get("url");
        JsonNode key = node.get("key");
        if (url == null || !url.isTextual() || !url.textValue().startsWith("https://") || url.textValue().length() > 512
                || url.textValue().chars().anyMatch(c -> c <= ' ' || c > '~')
                || key == null || !key.isTextual() || !key.textValue().matches("kla_[A-Za-z0-9_-]{43}")) {
            throw new IllegalArgumentException("check");
        }
        return new Check(url.textValue(), key.textValue());
    }

    private List<Shown> apply(String nextScope, String nextWorkspace, List<Item> next) {
        boolean sameScope = nextScope != null && nextScope.equals(scope);
        scope = nextScope;
        workspace = nextWorkspace;
        items = next;
        if (!sameScope) {
            rung.clear();
            briefing = null;
            briefingReadAt = -1;
            postedDay = null;
            openBriefing = null;
        }
        List<Item> live = ringing();
        // A reminder that was answered or moved no longer needs its ring remembered.
        rung.removeIf(entry -> live.stream().noneMatch(item -> item.reminder().equals(entry.reminder()) && item.at() == entry.at()));
        List<Shown> gone = new ArrayList<>();
        shown.removeIf(entry -> {
            boolean rings = entry.scope().equals(scope) && live.stream().anyMatch(item ->
                item.reminder().equals(entry.item().reminder()) && item.at() == entry.item().at());
            if (!rings) gone.add(entry);
            return !rings;
        });
        return gone;
    }

    private static void requireFields(JsonNode node, Set<String> allowed) {
        if (!node.isObject()) throw new IllegalArgumentException("object");
        node.fieldNames().forEachRemaining(name -> {
            if (!allowed.contains(name)) throw new IllegalArgumentException("field");
        });
    }

    private static String id(JsonNode node) {
        if (node == null || !node.isTextual()) throw new IllegalArgumentException("id");
        String value = node.textValue();
        if (value.isEmpty() || value.length() > MAX_ID || value.chars().anyMatch(Character::isISOControl)) {
            throw new IllegalArgumentException("id");
        }
        return value;
    }

    private static long whole(JsonNode node) {
        if (node == null || !node.isIntegralNumber() || !node.canConvertToLong()) throw new IllegalArgumentException("number");
        return node.longValue();
    }

    private static long instant(JsonNode node) {
        long value = whole(node);
        if (Math.abs(value) > MAX_INSTANT) throw new IllegalArgumentException("instant");
        return value;
    }

    private static boolean flag(JsonNode node) {
        if (node == null || !node.isBoolean()) throw new IllegalArgumentException("flag");
        return node.booleanValue();
    }

    private static Item item(JsonNode node) {
        requireFields(node, Set.of("id", "reminder", "revision", "title", "description", "priority", "at", "repeats"));
        JsonNode title = node.get("title");
        JsonNode description = node.get("description");
        JsonNode priority = node.get("priority");
        long revision = whole(node.get("revision"));
        if (title == null || !title.isTextual() || title.textValue().isEmpty() || title.textValue().length() > MAX_TITLE
                || (description != null && (!description.isTextual() || description.textValue().length() > MAX_DESCRIPTION))
                || priority == null || !priority.isTextual() || !PRIORITIES.contains(priority.textValue()) || revision < 1) {
            throw new IllegalArgumentException("item");
        }
        return new Item(id(node.get("id")), id(node.get("reminder")), revision, title.textValue(),
            description == null ? null : description.textValue(), priority.textValue(), instant(node.get("at")),
            flag(node.get("repeats")));
    }

    // ---- What rings ----

    /** The plan as this phone rings it: the server's reminders with the answers it has not yet received applied. */
    List<Item> ringing() {
        List<Item> live = new ArrayList<>(items);
        if (scope == null) return live;
        for (Action action : actions) {
            if (!action.scope().equals(scope)) continue;
            // An answer belongs to the ring it was given on. Once the server has moved the reminder, it no longer applies.
            int index = -1;
            for (int i = 0; i < live.size(); i++) {
                if (live.get(i).reminder().equals(action.reminder()) && live.get(i).at() == action.at()) {
                    index = i;
                    break;
                }
            }
            if (index < 0) continue;
            if (action.kind().equals("snooze") && action.until() != null) live.set(index, live.get(index).at(action.until()));
            else if (action.kind().equals("done") || action.kind().equals("dismiss")) live.remove(index);
        }
        return live;
    }

    private boolean hasRung(Item item) {
        return rung.stream().anyMatch(entry -> entry.reminder().equals(item.reminder()) && entry.at() == item.at());
    }

    /**
     * Everything that should ring now and has not: due reminders, earliest first. Each is recorded as rung, so it
     * rings once however often the phone restarts, and as shown, so its notification can be answered.
     */
    List<Item> takeDue(long now) {
        List<Item> due = new ArrayList<>();
        if (!enabled) return due;
        for (Item item : ringing()) {
            if (item.at() <= now && !hasRung(item)) due.add(item);
        }
        due.sort(Comparator.<Item>comparingLong(Item::at).thenComparing(Item::reminder));
        for (Item item : due) {
            rung.add(new Rung(item.reminder(), item.at()));
            // A reminder has one notification: a later ring replaces the earlier one.
            shown.removeIf(entry -> entry.scope().equals(scope) && entry.item().reminder().equals(item.reminder()));
            shown.add(new Shown(scope, item));
        }
        return due;
    }

    /** When the next reminder rings, or -1 when none is still to come. */
    long nextAt(long now) {
        long next = -1;
        if (!enabled) return next;
        for (Item item : ringing()) {
            if (item.at() > now && !hasRung(item) && (next < 0 || item.at() < next)) next = item.at();
        }
        return next;
    }

    // ---- Answers ----

    /**
     * Records the answer given on a notification, for the planner to send: snooze (with its new time), done, dismiss
     * or open. Null when that notification is no longer one of this book's, so nothing is recorded.
     */
    Action answer(String shownScope, String reminder, long at, String kind, Long until, String key) {
        if (!KINDS.contains(kind) || (kind.equals("snooze") == (until == null))) throw new IllegalArgumentException("answer");
        Shown match = null;
        for (Shown entry : shown) {
            if (entry.scope().equals(shownScope) && entry.item().reminder().equals(reminder) && entry.item().at() == at) match = entry;
        }
        if (match == null) return null;
        shown.remove(match);
        if (actions.size() >= MAX_ACTIONS) actions.remove(0);
        Item item = match.item();
        Action action = new Action(key, match.scope(), item.reminder(), item.id(), item.revision(), item.at(), item.repeats(), kind, until);
        actions.add(action);
        return action;
    }

    /** The planner has finished with these answers: sent, or found no longer to apply. */
    void settle(List<String> keys) {
        actions.removeIf(action -> keys.contains(action.key()));
        if (openBriefing != null && keys.contains(openBriefing)) openBriefing = null;
    }

    // ---- The saved form ----

    private static ObjectNode write(Item item) {
        ObjectNode node = JSON.createObjectNode();
        node.put("id", item.id()).put("reminder", item.reminder()).put("revision", item.revision()).put("title", item.title());
        if (item.description() != null) node.put("description", item.description());
        node.put("priority", item.priority()).put("at", item.at()).put("repeats", item.repeats());
        return node;
    }

    static ObjectNode write(Action action) {
        ObjectNode node = JSON.createObjectNode();
        node.put("key", action.key()).put("scope", action.scope()).put("reminder", action.reminder())
            .put("occurrence", action.occurrence()).put("revision", action.revision()).put("at", action.at())
            .put("repeats", action.repeats()).put("kind", action.kind());
        if (action.until() != null) node.put("until", action.until());
        return node;
    }

    /** The answers waiting for the planner, as it reads them. */
    String actionsJson() {
        ObjectNode reply = JSON.createObjectNode();
        ArrayNode list = reply.putArray("actions");
        for (Action action : actions) list.add(write(action));
        if (openBriefing != null && scope != null && briefing != null) {
            reply.putObject("openBriefing").put("key", openBriefing).put("scope", scope).put("expiresAt", briefing.expiresAt());
        }
        return reply.toString();
    }

    String json() {
        ObjectNode root = JSON.createObjectNode();
        if (scope == null) root.putNull("plan");
        else {
            ObjectNode plan = root.putObject("plan");
            plan.put("scope", scope).put("workspace", workspace);
            ArrayNode list = plan.putArray("items");
            for (Item item : items) list.add(write(item));
            if (check != null) plan.putObject("check").put("url", check.url()).put("key", check.key());
        }
        ArrayNode rang = root.putArray("rung");
        for (Rung entry : rung) rang.addObject().put("reminder", entry.reminder()).put("at", entry.at());
        ArrayNode answers = root.putArray("actions");
        for (Action action : actions) answers.add(write(action));
        ArrayNode up = root.putArray("shown");
        for (Shown entry : shown) up.addObject().put("scope", entry.scope()).set("item", write(entry.item()));
        root.putObject("settings").put("enabled", enabled).put("briefings", briefings);
        if (briefing != null) root.putObject("briefing").put("day", briefing.day()).put("ready", briefing.ready())
            .put("notBefore", briefing.notBefore()).put("expiresAt", briefing.expiresAt()).put("nextMorning", briefing.nextMorning());
        if (check != null && briefingReadAt >= 0) root.put("briefingReadAt", briefingReadAt);
        if (postedDay != null) root.put("postedDay", postedDay);
        if (openBriefing != null) root.put("openBriefing", openBriefing);
        root.put("asked", asked);
        return root.toString();
    }

    /** Reads a saved book. A file that cannot be read is an empty book: the planner hands the plan over again. */
    static AlertBook parse(String saved) {
        AlertBook book = new AlertBook();
        try {
            JsonNode root = JSON.readTree(saved);
            JsonNode plan = root.path("plan");
            if (plan.isObject()) {
                book.scope = id(plan.get("scope"));
                book.workspace = id(plan.get("workspace"));
                for (JsonNode node : plan.path("items")) book.items.add(item(node));
                if (plan.has("check")) book.check = check(plan.get("check"));
            }
            for (JsonNode node : root.path("rung")) book.rung.add(new Rung(id(node.get("reminder")), instant(node.get("at"))));
            for (JsonNode node : root.path("actions")) {
                JsonNode until = node.get("until");
                String kind = node.path("kind").asText();
                if (!KINDS.contains(kind)) throw new IllegalArgumentException("kind");
                book.actions.add(new Action(id(node.get("key")), id(node.get("scope")), id(node.get("reminder")), id(node.get("occurrence")),
                    whole(node.get("revision")), instant(node.get("at")), flag(node.get("repeats")), kind,
                    until == null ? null : Long.valueOf(instant(until))));
            }
            for (JsonNode node : root.path("shown")) book.shown.add(new Shown(id(node.get("scope")), item(node.get("item"))));
            book.enabled = root.path("settings").path("enabled").asBoolean(true);
            book.asked = root.path("asked").asBoolean(false);
            book.briefings = root.path("settings").path("briefings").asBoolean(true);
            if (book.scope != null && root.has("postedDay")) book.postedDay = id(root.get("postedDay"));
            if (book.scope != null && root.has("briefing")) {
                book.briefing = briefing(root.get("briefing"));
                if (book.check != null) book.briefingReadAt = root.path("briefingReadAt").asLong(-1);
                if (root.has("openBriefing")) book.openBriefing = id(root.get("openBriefing"));
            }
            return book;
        } catch (Exception error) {
            return new AlertBook();
        }
    }
}
