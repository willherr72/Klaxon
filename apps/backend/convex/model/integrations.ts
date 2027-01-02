import { defineTable } from "convex/server";
import { v } from "convex/values";
import {
  diagnostic,
  instant,
  localDate,
  notificationChannel,
  provider,
  timezone,
  workspaceMutableFields,
} from "./values";

export const inactiveIssueAction = v.union(v.literal("keep"), v.literal("waiting"));
export const githubChecks = v.union(v.literal("pending"), v.literal("passed"), v.literal("failed"));
export const githubReview = v.union(v.literal("required"), v.literal("approved"), v.literal("changes_requested"));
/** MergeLane lane facts from a direct read. See `GithubPrLaneSignals`. */
export const githubLane = v.object({draft: v.boolean(), queued: v.boolean(), approved: v.boolean(), feedback: v.boolean()});
export const outlookWindow = v.object({ startAt: instant, endAt: instant });
export const cadenceIntervalHours = v.union(v.literal(0), v.literal(0.25), v.literal(1), v.literal(6), v.literal(24));
/** Linear and Outlook keep hourly or slower refresh; only a GitHub repository offers every 15 minutes. */
export const hourlyIntervalHours = v.union(v.literal(0), v.literal(1), v.literal(6), v.literal(24));
const cadence = v.object({
  revision: v.number(), intervalHours: cadenceIntervalHours, ownerId: v.id("users"), connectionRevision: v.number(),
  nextAt: v.optional(instant), wakeJobId: v.optional(v.id("_scheduled_functions")),
  usageDeferred: v.optional(v.literal(true)),
  stopReason: v.optional(v.literal("read_failed")),
});
// One discovery read per automatic repository wake. The job is bound to the cadence and connection revision.
const githubDiscovery = v.object({
  operationId: v.optional(v.string()), jobId: v.optional(v.id("_scheduled_functions")),
  // Legacy: runs queued by the retired hourly schedule carried its revision.
  ownerId: v.id("users"), connectionRevision: v.number(), cadenceRevision: v.optional(v.number()),
  started: v.optional(v.literal(true)), leaseUntil: v.optional(instant),
  lastResult: v.optional(v.union(v.literal("success"), v.literal("rate_limited"), v.literal("transient"),
    v.literal("unavailable"), v.literal("malformed"))),
  lastResultAt: v.optional(instant), lastCreated: v.optional(v.number()),
});
// One batched read of every tracked pull request in a repository, queued when the owner looks at them.
const githubBatch = v.object({
  operationId: v.optional(v.string()), jobId: v.optional(v.id("_scheduled_functions")),
  ownerId: v.id("users"), connectionRevision: v.number(),
  started: v.optional(v.literal(true)), leaseUntil: v.optional(instant),
  // Another read was asked for while this one ran (a newly discovered pull request); queue it on release.
  again: v.optional(v.literal(true)),
  lastResult: v.optional(v.union(v.literal("success"), v.literal("rate_limited"), v.literal("transient"),
    v.literal("unavailable"), v.literal("unauthorized"))),
  lastResultAt: v.optional(instant), lastConfirmedAt: v.optional(instant), lastConfirmedRevision: v.optional(v.number()),
});
const refreshJob = v.object({
  id: v.id("_scheduled_functions"), connectionRevision: v.number(), checkpointRevision: v.number(),
  automatic: v.optional(v.literal(true)),
});

const authorizationAttempt = {
  connectionId: v.id("integrationConnections"), workspaceId: v.id("workspaces"), userId: v.id("users"),
  connectionRevision: v.number(), secretRevision: v.number(), operationId: v.string(),
  nonce: v.string(), stateHash: v.string(), expiresAt: instant, claimedAt: v.optional(instant),
  clientId: v.string(), redirectUri: v.string(),
};

export const captainQuestion = v.object({ id: v.string(), text: v.string(), choices: v.array(v.string()) });
export const t3Observation = v.object({
  question: v.optional(captainQuestion),
  state: v.union(v.literal("running"), v.literal("waiting"), v.literal("needs_input"),
    v.literal("completed"), v.literal("failed"), v.literal("stopped"), v.literal("idle")),
  sourceUpdatedAt: instant,
});

const t3Tracking = v.object({
  // No run key while delivery is uncertain. Once finished, keep the last
  // snapshot but never follow the next task in the same thread.
  assignment: v.optional(v.object({ captainQuestions: v.optional(v.literal(true)), finished: v.boolean(), runKey: v.optional(v.string()) })),
  paused: v.optional(v.literal(true)),
  ownerId: v.id("users"),
});

export const integrationTables = {
  t3Observations: defineTable({
    linkId: v.id("externalLinks"),
    reply: v.optional(v.object({
      choice: v.string(), credentialId: v.optional(v.id("agentCredentials")),
      state: v.union(v.literal("queued"), v.literal("sending"), v.literal("sent"), v.literal("uncertain")),
    })),
    last: v.optional(v.object({ ...t3Observation.fields, checkedAt: instant })),
    unavailableAt: v.optional(instant),
  }).index("by_link", ["linkId"]),
  externalLinks: defineTable({
    ...workspaceMutableFields,
    taskId: v.id("tasks"),
    provider: v.union(provider, v.literal("url")),
    connectionId: v.optional(v.id("integrationConnections")),
    externalObjectId: v.optional(v.string()),
    canonicalUrl: v.optional(v.string()),
    label: v.optional(v.string()),
    relationship: v.union(v.literal("reference"), v.literal("managed_mirror")),
    importedTaskTitleDigest: v.optional(v.string()),
    t3Tracking: v.optional(t3Tracking),
    // A permanent receipt survives handback, link edits and soft deletion.
    autoAssigned: v.optional(v.literal(true)),
    githubPrKey: v.optional(v.string()),
    githubRefreshJob: v.optional(v.object({
      connectionId: v.id("integrationConnections"), connectionRevision: v.number(), linkRevision: v.number(),
      ownerId: v.id("users"), targetKey: v.string(), failures: v.number(),
      automatic: v.optional(v.object({ checkpointId: v.id("syncCheckpoints"), cadenceRevision: v.number() })),
      lastResult: v.optional(v.union(v.literal("confirmed"), v.literal("unavailable"), v.literal("transient"), v.literal("rate_limited"))),
      lastResultAt: v.optional(instant), lastConfirmedAt: v.optional(instant),
      started: v.optional(v.boolean()), operationId: v.optional(v.string()), retryAt: v.optional(instant),
    })),
    githubPullRequest: v.optional(v.object({
      connectionId: v.id("integrationConnections"), repository: v.string(), number: v.number(), sourceUpdatedAt: instant,
      state: v.union(v.literal("open"), v.literal("closed"), v.literal("merged"), v.literal("removed")),
      review: v.optional(githubReview), checks: v.optional(githubChecks),
      directRead: v.optional(v.object({
        ownerId: v.id("users"), connectionRevision: v.number(), review: v.optional(githubReview),
        head: v.optional(v.object({oid: v.string(), checks: v.optional(githubChecks)})),
        lane: v.optional(githubLane),
      })),
    })),
    removedAt: v.optional(instant),
    cached: v.optional(v.object({
      title: v.optional(v.string()),
      status: v.optional(v.string()),
      priority: v.optional(v.string()),
      deadlineDate: v.optional(localDate),
    })),
    refreshedAt: v.optional(instant),
  })
    .index("by_workspace_task", ["workspaceId", "taskId"])
    .index("by_workspace_tracker_updated", ["workspaceId", "t3Tracking.ownerId", "t3Tracking.paused", "updatedAt"])
    .index("by_assigned_task", ["taskId", "autoAssigned"])
    .index("by_workspace_dispatch", ["workspaceId", "t3Tracking.ownerId", "t3Tracking.paused", "t3Tracking.assignment.finished"])
    .index("by_target_dispatch", ["canonicalUrl", "t3Tracking.assignment.finished", "t3Tracking.ownerId"])
    .index("by_workspace_tracker_task", ["workspaceId", "taskId", "t3Tracking.ownerId"])
    .index("by_workspace_removed_task", ["workspaceId", "removedAt", "taskId"])
    .index("by_workspace_url_removed", ["workspaceId", "canonicalUrl", "removedAt"])
    .index("by_workspace_github_pr_removed", ["workspaceId", "githubPrKey", "removedAt"])
    // Workspace-wide PR list: live links first, then only rows that carry a GitHub PR key.
    .index("by_workspace_removed_github_pr", ["workspaceId", "removedAt", "githubPrKey"])
    .index("by_workspace_github_connection", ["workspaceId", "githubPullRequest.connectionId"])
    .index("by_workspace_github_refresh_connection", ["workspaceId", "githubRefreshJob.connectionId"])
    .index("by_workspace_task_reference", ["workspaceId", "taskId", "provider", "relationship", "connectionId", "removedAt"])
    .index("by_workspace_external_id_removed", ["workspaceId", "externalObjectId", "removedAt", "relationship", "provider"])
    .index("by_workspace_provider_relationship_label_removed", ["workspaceId", "provider", "relationship", "label", "removedAt", "connectionId"])
    // A managed mirror is unique within a connection and object. Manual links can share it.
    .index("by_workspace_connection_external_id", [
      "workspaceId", "connectionId", "externalObjectId", "relationship",
    ])
    .index("by_workspace_public_id", ["workspaceId", "publicId"]),

  calendarEvents: defineTable({
    ...workspaceMutableFields,
    connectionId: v.id("integrationConnections"),
    provider,
    externalEventId: v.string(),
    seriesId: v.optional(v.string()),
    startAt: instant,
    endAt: instant,
    overlapPivot: v.optional(v.string()),
    timezone,
    localDate,
    endLocalDate: v.optional(localDate), // Exclusive for all-day events.
    allDay: v.boolean(),
    availability: v.union(
      v.literal("free"),
      v.literal("tentative"),
      v.literal("busy"),
      v.literal("out_of_office"),
      v.literal("working_elsewhere"),
      v.literal("unknown"),
    ),
    title: v.optional(v.string()), // Absent under busy-only policy.
    lastSeenAt: instant,
    deletedAt: v.optional(instant),
  })
    .index("by_workspace_connection_external_id", ["workspaceId", "connectionId", "externalEventId"])
    .index("by_workspace_local_date", ["workspaceId", "localDate", "startAt"])
    .index("by_overlap_pivot", ["overlapPivot"])
    .index("by_workspace_pivot_start", ["workspaceId", "overlapPivot", "startAt"])
    .index("by_workspace_pivot_end", ["workspaceId", "overlapPivot", "endAt"])
    .index("by_workspace_public_id", ["workspaceId", "publicId"]),

  integrationConnections: defineTable({
    ...workspaceMutableFields,
    userId: v.id("users"),
    provider,
    accountId: v.string(),
    outlookTenantId: v.optional(v.string()),
    outlookAuthorizationRevision: v.optional(v.number()),
    scopeIds: v.array(v.string()),
    requestedScopes: v.optional(v.array(v.string())),
    grantedScopes: v.optional(v.array(v.string())),
    githubRateLimitedUntil: v.optional(instant),
    // Absent means PR discovery is on for this GitHub connection.
    githubDiscoveryDisabled: v.optional(v.literal(true)),
    secretRef: v.optional(v.string()),
    purgeComplete: v.optional(v.boolean()),
    state: v.union(
      v.literal("active"),
      v.literal("paused"),
      v.literal("reauthorization_required"),
      v.literal("disconnected"),
    ),
    metadataPolicy: v.optional(v.union(v.literal("minimal"), v.literal("busy_only"))),
    inactiveIssueAction: v.optional(inactiveIssueAction),
    // Linear only: keep task status and issue workflow state in step both ways. Needs the "write" scope.
    linearStatusSync: v.optional(v.literal(true)),
    // Linear only: team ID to display name, learned whenever the owner's key is checked. Absent on older rows.
    linearTeamNames: v.optional(v.record(v.string(), v.string())),
    linearWebhookRevision: v.optional(v.number()),
    linearWebhookClaimId: v.optional(v.id("linearWebhookClaims")),
    label: v.optional(v.string()),
  })
    .index("by_workspace_provider_account", ["workspaceId", "provider", "accountId"])
    .index("by_workspace_user_provider_state", ["workspaceId", "userId", "provider", "state"])
    .index("by_workspace_user_provider_account_state", ["workspaceId", "userId", "provider", "accountId", "state"])
    .index("by_workspace_user", ["workspaceId", "userId"])
    .index("by_workspace_public_id", ["workspaceId", "publicId"]),

  linearAuthorizationAttempts: defineTable(authorizationAttempt)
    .index("by_connection", ["connectionId"]).index("by_state_hash", ["stateHash"]),
  // Keep the opaque routing claim after removal so an old signed delivery
  // can never be routed to a different connection, even after disconnect.
  linearWebhookClaims: defineTable({
    webhookIdHash: v.string(), connectionId: v.id("integrationConnections"),
    registration: v.optional(v.object({
      webhookId: v.string(), organizationId: v.string(), iv: v.string(), sealed: v.string(),
    })),
  }).index("by_webhook_hash", ["webhookIdHash"]),
  outlookAuthorizationAttempts: defineTable({ ...authorizationAttempt, tenantId: v.string() })
    .index("by_connection", ["connectionId"]).index("by_state_hash", ["stateHash"]),
  githubAuthorizationAttempts: defineTable({ ...authorizationAttempt, appId: v.string(), consentHash: v.string() })
    .index("by_connection", ["connectionId"]).index("by_state_hash", ["stateHash"]),

  integrationSecrets: defineTable({
    connectionId: v.id("integrationConnections"),
    revision: v.number(),
    sealed: v.string(),
    iv: v.string(),
    githubRenewal: v.optional(v.object({ claimId: v.string(), expiresAt: instant })),
    linearRenewal: v.optional(v.union(v.object({
      claimId: v.string(), retryAt: instant, rateLimited: v.optional(v.literal(true)),
    }), v.literal("reauthorize"))),
  }).index("by_connection", ["connectionId"]),

  linearIssueVersions: defineTable({
    workspaceId: v.id("workspaces"),
    connectionId: v.id("integrationConnections"),
    externalObjectId: v.string(),
    sourceUpdatedAt: instant,
    disposition: v.union(v.literal("assigned"), v.literal("inactive"), v.literal("deleted")),
    inactiveAssigned: v.optional(v.boolean()),
  }).index("by_workspace_connection_issue", ["workspaceId", "connectionId", "externalObjectId"]),

  // One row per mirrored Linear issue: the latest Klaxon status change still to send, and the last one sent.
  linearStatusPushes: defineTable({
    workspaceId: v.id("workspaces"),
    connectionId: v.id("integrationConnections"),
    linkId: v.id("externalLinks"),
    taskId: v.id("tasks"),
    state: v.union(v.literal("pending"), v.literal("done"), v.literal("skipped"), v.literal("failed")),
    requestedAt: instant,
    attempts: v.number(),
    jobId: v.optional(v.id("_scheduled_functions")),
    outcome: v.optional(v.string()),
    linearState: v.optional(v.string()),
    // Linear's updatedAt for the issue after Klaxon's last write. Older or equal observations are Klaxon's own echo.
    pushedSourceUpdatedAt: v.optional(instant),
    updatedAt: instant,
  }).index("by_link", ["linkId"])
    .index("by_workspace_connection_updated", ["workspaceId", "connectionId", "updatedAt"]),

  outlookEventVersions: defineTable({
    workspaceId: v.id("workspaces"),
    connectionId: v.id("integrationConnections"),
    calendarId: v.string(),
    externalEventId: v.string(),
    sourceUpdatedAt: instant,
    sourceSubmillisecondTicks: v.optional(v.number()),
    eventId: v.optional(v.id("calendarEvents")),
  }).index("by_workspace_connection_calendar_event", ["workspaceId", "connectionId", "calendarId", "externalEventId"]),

  syncCheckpoints: defineTable({
    ...workspaceMutableFields,
    outlookRecoveryOwnerId: v.optional(v.id("users")),
    connectionId: v.id("integrationConnections"),
    stream: v.string(),
    cursor: v.optional(v.string()),
    linearRefreshJob: v.optional(refreshJob),
    linearCadence: v.optional(cadence),
    githubCadence: v.optional(cadence),
    githubCadenceCursor: v.optional(v.string()),
    // A calendar feed's own schedule (calendarFeed.ts): one read every 15 minutes while the connection is active.
    icalFeed: v.optional(v.object({
      connectionRevision: v.number(), jobId: v.optional(v.id("_scheduled_functions")), nextAt: v.optional(instant),
      lastRunAt: v.optional(instant), lastSuccessAt: v.optional(instant), lastErrorAt: v.optional(instant),
      lastError: v.optional(v.string()), failures: v.optional(v.number()), eventCount: v.optional(v.number()),
      truncated: v.optional(v.literal(true)),
      // Fingerprint of the last instances written under this connection revision; an identical read skips the event store.
      appliedHash: v.optional(v.string()), appliedRevision: v.optional(v.number()),
      // One digest per indexed iCal ID prefix, stored atomically with the events.
      bucketHashes: v.optional(v.array(v.string())),
    })),
    // When the owner last asked for every tracked pull request in this repository to be read now.
    githubRefreshNowAt: v.optional(instant),
    githubDiscovery: v.optional(githubDiscovery),
    githubBatch: v.optional(githubBatch),
    linearScan: v.optional(v.object({
      connectionRevision: v.number(), inProgress: v.boolean(), lastCompleteAt: v.optional(instant),
    })),
    outlookWindow: v.optional(outlookWindow),
    outlookNextWindow: v.optional(outlookWindow),
    outlookRefreshJob: v.optional(refreshJob),
    outlookCadence: v.optional(cadence),
    outlookKeepUntil: v.optional(instant),
    outlookNextCursorDigests: v.optional(v.array(v.string())),
    outlookPartialOwnerId: v.optional(v.id("users")),
    outlookCoverageOwnerId: v.optional(v.id("users")),
    outlookSavedReadFailed: v.optional(v.boolean()),
    outlookConfirmedConnectionRevision: v.optional(v.number()),
    lastSuccessAt: v.optional(instant),
    lastError: v.optional(diagnostic),
    lastErrorAt: v.optional(instant),
    consecutiveFailures: v.optional(v.number()),
    retryAt: v.optional(instant),
  })
    .index("by_workspace_connection_stream", ["workspaceId", "connectionId", "stream"])
    .index("by_workspace_connection_cadence_stream", ["workspaceId", "connectionId", "githubCadence.revision", "stream"])
    .index("by_workspace_public_id", ["workspaceId", "publicId"]),

  // Every PR key discovery has acted on, so a dismissed (archived, unlinked) PR is never recreated.
  // Holds only the repository, number and task; purged with the connection.
  githubDiscoveredPullRequests: defineTable({
    workspaceId: v.id("workspaces"),
    connectionId: v.id("integrationConnections"),
    key: v.string(),
    disposition: v.union(v.literal("created"), v.literal("existing")),
    taskId: v.optional(v.id("tasks")),
    createdAt: instant,
  })
    .index("by_workspace_key", ["workspaceId", "key"])
    .index("by_workspace_connection", ["workspaceId", "connectionId"]),

  pushDeliveryGrants: defineTable({
    workspaceId: v.id("workspaces"), userId: v.id("users"), enabled: v.boolean(),
    enabledAt: v.optional(instant), updatedAt: instant, revision: v.optional(v.number()),
  }).index("by_workspace_user", ["workspaceId","userId"]),

  nativeReminderGrants: defineTable({
    workspaceId: v.id("workspaces"), userId: v.id("users"), enabled: v.boolean(), revision: v.number(),
  }).index("by_workspace_user", ["workspaceId", "userId"]),

  nativeReminderRoutes: defineTable({
    workspaceId: v.id("workspaces"), userId: v.id("users"), deviceId: v.string(),
    subscriptionId: v.id("pushSubscriptions"), subscriptionPublicId: v.string(),
    occurrencePublicId: v.string(), reminderPublicId: v.string(), reminderRevision: v.number(), triggerAt: instant,
    grantRevision: v.number(), deviceRevision: v.number(), revision: v.number(), released: v.boolean(),
  })
    .index("by_workspace_occurrence_device", ["workspaceId", "occurrencePublicId", "deviceId"])
    .index("by_schedule", ["subscriptionId", "grantRevision", "deviceRevision", "released", "triggerAt"]),

  pushSubscriptionSecrets: defineTable({
    subscriptionId: v.id("pushSubscriptions"), sealed: v.string(), iv: v.string(),
  }).index("by_subscription", ["subscriptionId"]),

  pushSubscriptions: defineTable({
    ...workspaceMutableFields,
    userId: v.id("users"),
    deviceId: v.string(),
    channel: notificationChannel,
    // Written only after the native installation explicitly pairs to this exact Web Push registration.
    nativeApproval: v.optional(v.object({
      active: v.boolean(), revision: v.number(), grantRevision: v.number(), subscriptionRevision: v.number(),
      postPublicKey: v.optional(v.string()),
    })),
    subscriptionHash: v.optional(v.string()),
    permission: v.optional(v.union(v.literal("default"),v.literal("denied"),v.literal("granted"))),
    approvedAt: v.optional(instant),
    // Reference to protected Web Push endpoint and encryption details, when used.
    secretRef: v.optional(v.string()),
    lastSeenAt: v.optional(instant),
    revokedAt: v.optional(instant),
  })
    .index("by_workspace_user_device", ["workspaceId", "userId", "deviceId", "channel"])
    .index("by_workspace_channel", ["workspaceId","channel","revokedAt"])
    .index("by_workspace_subscription_hash", ["workspaceId","subscriptionHash"])
    .index("by_workspace_public_id", ["workspaceId", "publicId"]),

  deliveryAttempts: defineTable({
    ...workspaceMutableFields,
    occurrenceId: v.id("reminderOccurrences"),
    occurrenceKey: v.string(),
    subscriptionId: v.optional(v.id("pushSubscriptions")),
    userId: v.optional(v.id("users")),
    subscriptionRevision: v.optional(v.number()),
    leaseUntil: v.optional(instant),
    finishedAt: v.optional(instant),
    providerStatus: v.optional(v.number()),
    deviceId: v.string(),
    channel: notificationChannel,
    attempt: v.number(),
    status: v.union(
      v.literal("scheduled"),
      v.literal("attempted"),
      v.literal("accepted_by_provider"),
      v.literal("uncertain"),
      v.literal("acknowledged"),
      v.literal("failed"),
      v.literal("cancelled"),
    ),
    attemptedAt: v.optional(instant),
    acceptedAt: v.optional(instant),
    acknowledgedAt: v.optional(instant),
    // Device-signed StatusBarNotification post time. acknowledgedAt uses the server's clock.
    androidPostedAt: v.optional(instant),
    error: v.optional(diagnostic),
  })
    .index("by_workspace_occurrence_device", ["workspaceId", "occurrenceKey", "deviceId", "attempt"])
    .index("by_workspace_occurrence_subscription", ["workspaceId","occurrenceKey","subscriptionId","attempt"])
    .index("by_workspace_occurrence_channel", ["workspaceId", "occurrenceKey", "channel"])
    .index("by_workspace_user_created_at", ["workspaceId","userId","createdAt"])
    .index("by_workspace_public_id", ["workspaceId", "publicId"]),
};
