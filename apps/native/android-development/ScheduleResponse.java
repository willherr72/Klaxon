package dev.klaxon.v2.androiddevelopment;

import com.fasterxml.jackson.core.JsonFactory;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.core.StreamReadConstraints;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.math.BigDecimal;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.regex.Pattern;
import static dev.klaxon.v2.androiddevelopment.ReminderSchedule.*;

/** Result value of nativeReminders:schedule. Jackson 2.15.3 is used by Tauri on Android. */
record ScheduleResponse(Scope scope, Grant grant, boolean complete, List<Occurrence> rows) {
    private static final int MAX_ROWS = 64;
    private static final long MAX_SAFE_INTEGER = 9_007_199_254_740_991L;
    private static final long MAX_DATE_MS = 8_640_000_000_000_000L;
    private static final Pattern PUBLIC_ID = Pattern.compile("[^\\p{Z}\\s\\x00-\\x1f\\x7f\\ufeff]+");
    private static final ObjectMapper JSON = new ObjectMapper(JsonFactory.builder()
            .streamReadConstraints(StreamReadConstraints.builder()
                    .maxNestingDepth(4).maxStringLength(128).maxNumberLength(64).build())
            .build())
            .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS,
                    DeserializationFeature.FAIL_ON_READING_DUP_TREE_KEY,
                    DeserializationFeature.USE_BIG_DECIMAL_FOR_FLOATS);

    static ScheduleResponse decode(String json) throws JsonProcessingException {
        if (json == null || json.length() > 65_536) throw new IllegalArgumentException("response size");
        return decodeValue(JSON.readTree(json), false);
    }

    static ScheduleResponse decodeObservation(String json) throws JsonProcessingException {
        if (json == null || json.length() > 65_536) throw new IllegalArgumentException("observation size");
        return decodeValue(JSON.readTree(json), true);
    }

    static ScheduleResponse decodeQuery(byte[] body) throws java.io.IOException {
        if (body.length > 131_072) throw new IllegalArgumentException("response size");
        JsonNode envelope = JSON.readTree(body);
        if (envelope == null || !"success".equals(text(envelope, "status"))) throw new IllegalArgumentException("query failed");
        return decodeValue(envelope.required("value"), true);
    }

    private static ScheduleResponse decodeValue(JsonNode root, boolean requireVersion2) {
        boolean versioned = root != null && root.has("scheduleVersion");
        if (requireVersion2 && !versioned) throw new IllegalArgumentException("missing schedule version");
        object(root, versioned ? 5 : 4);
        if (versioned) integer(root, "scheduleVersion", 2, 2);
        JsonNode source = object(root.required("scope"), 3);
        Scope scope = new Scope(text(source, "workspaceId"), text(source, "userId"), text(source, "deviceId"));
        JsonNode evidence = object(root.required("grant"), 4);
        Grant grant = new Grant(bool(evidence, "enabled"), integer(evidence, "grantRevision", 0, MAX_SAFE_INTEGER),
                bool(evidence, "active"), integer(evidence, "deviceRevision", 0, MAX_SAFE_INTEGER));
        boolean complete = bool(root, "complete");
        JsonNode rows = root.required("rows");
        if (!rows.isArray() || rows.size() > MAX_ROWS) throw new IllegalArgumentException("rows");
        List<Occurrence> occurrences = new ArrayList<>(rows.size());
        var ids = new HashSet<String>();
        for (JsonNode row : rows) {
            object(row, 7);
            String publicId = text(row, "publicId");
            if (publicId.length() > 128 || !PUBLIC_ID.matcher(publicId).matches() || !ids.add(publicId)) {
                throw new IllegalArgumentException("publicId");
            }
            State state = switch (text(row, "state")) {
                case "pending" -> State.PENDING;
                case "snoozed" -> State.SNOOZED;
                case "retain_armed" -> {
                    if (!versioned) throw new IllegalArgumentException("unversioned retain_armed");
                    yield State.RETAIN_ARMED;
                }
                case "fired" -> State.FIRED;
                default -> throw new IllegalArgumentException("state");
            };
            if (!"native".equals(text(row, "route")) || bool(row, "dormant")) {
                throw new IllegalArgumentException("unexpected assignment");
            }
            occurrences.add(new Occurrence(publicId, integer(row, "reminderRevision", 1, MAX_SAFE_INTEGER),
                    integer(row, "triggerAt", -MAX_DATE_MS, MAX_DATE_MS), state, false, Route.NATIVE,
                    integer(row, "routeRevision", 1, MAX_SAFE_INTEGER)));
        }
        return new ScheduleResponse(scope, grant, complete, occurrences);
    }

    private static JsonNode object(JsonNode node, int fields) {
        if (node == null || !node.isObject() || node.size() != fields) throw new IllegalArgumentException("object");
        return node;
    }

    private static String text(JsonNode node, String field) {
        JsonNode value = node.required(field);
        if (!value.isTextual()) throw new IllegalArgumentException(field);
        return value.textValue();
    }

    private static boolean bool(JsonNode node, String field) {
        JsonNode value = node.required(field);
        if (!value.isBoolean()) throw new IllegalArgumentException(field);
        return value.booleanValue();
    }

    private static long integer(JsonNode node, String field, long min, long max) {
        JsonNode value = node.required(field);
        if (!value.isNumber()) throw new IllegalArgumentException(field);
        BigDecimal number = value.decimalValue();
        if (number.compareTo(BigDecimal.valueOf(min)) < 0 || number.compareTo(BigDecimal.valueOf(max)) > 0
                || number.stripTrailingZeros().scale() > 0) {
            throw new IllegalArgumentException(field);
        }
        return number.longValueExact();
    }
}
