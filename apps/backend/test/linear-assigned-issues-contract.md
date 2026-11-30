# Linear assigned-issues fixture contract

`linearSync:applyGraphPage` consumes one previously obtained, complete GraphQL result. The internal caller supplies the connection, selected team, connection and checkpoint revisions, and the exact `after` used for the request (`null` for the first page). The synthetic fixtures use this selection inside a request constrained to the selected team:

```graphql
viewer {
  id
  assignedIssues {
    nodes {
      id identifier title updatedAt archivedAt completedAt canceledAt priority dueDate url
      team { id }
      assignee { id }
      state { name }
    }
    pageInfo { hasNextPage endCursor }
  }
}
```

This is a local selection contract. The fixture does not establish a deployed schema, team-filter argument, ordering guarantee or transport. The authorized account must match the returned viewer. Each node must match both the selected team and that viewer. Missing selected fields, GraphQL errors, incremental envelopes and pages larger than 50 fail the transaction. Unknown issue fields are discarded. Account-specific import exclusions still apply.

The source watermark uses an explicit UTC date-time ending in `Z`, with whole seconds or one to three fractional digits. Null completion, cancellation and archive timestamps together indicate an active snapshot. The issue’s workflow state name remains display metadata. Source priorities 0 through 4 map to none, urgent, high, normal and low. A selected nullable due date can clear the cached date. Klaxon owns the task’s planning fields.

A continuation must be a nonempty opaque cursor different from the input cursor. A terminal page clears the continuation even when it supplies a last-edge cursor. A subsequent scan starts at null with the new revision. Every change and the checkpoint commit together. Retrying a consumed checkpoint fails. Re-reading an identical issue at a current checkpoint preserves its task, link, watermark and activity.

A closing snapshot for an issue still assigned to the connected viewer refreshes the existing managed link's title, identifier, URL, state, priority and deadline. An older import that recorded only the closing state can fill in those fields when the same source version and state are observed again. Reassignment and deletion preserve the last in-scope metadata and update the displayed status. The default policy preserves task status. With the connection's Waiting option enabled, a fresh transition from an assigned active issue to an inactive or unassigned issue moves only its revision-1 Inbox mirror to Waiting for review. A removal or replay does not trigger a move. Independently linked personal tasks keep their own status.

An issue missing from an assigned page provides no evidence of reassignment or deletion. Those transitions require a separately obtained authoritative observation. The existing normalized mutation continues to accept explicit withdrawals and deletions.

## One-page polling

`defineAssignedIssuesPoll(read)` creates an internal Convex action. Its caller supplies the workspace, connection, selected team and expected connection and checkpoint revisions. The action reads the saved cursor, checks consent and import filters, and opens the account-bound sealed token. The injected read operation receives only the access token and `{ accountId, teamId, after, first: 50 }`. It must restrict its read to this team and the authorized viewer. A successful invocation returns the committed revision and whether another page is available.

Each attempt reads at most one page. Paused connections, deferred retries and exhausted checkpoints suppress it. An expired access token or an early 401 can trigger renewal with the saved refresh grant. A missing or rejected grant requires sign-in again. Page rate limits use the checkpoint retry interval. Partial pages, malformed issue data and conflicting source versions consume the transient retry budget and retain the previous cursor and mirrors. A concurrent connection or checkpoint change invalidates the attempt.

The registered `linearPoll:pollAssignedIssues` action uses a read-only HTTPS POST to Linear’s GraphQL endpoint. Its fixed query supplies `first`, `after` and an `IssueFilter` with the selected team ID. It requests archived issues so a still-assigned issue can report its closure. The reader refuses redirects, bounds the response and handles rate limits, including GraphQL error envelopes. Only validated complete pages reach the applier.

In Settings, **Sync details → Refresh Linear team** queues one page. **Load next page** continues that team’s saved scan. Under **Automatic refresh**, an owner can opt a team into a one-, six- or 24-hour interval. Each wake reads at most one page, using the saved continuation until the scan finishes. An interval change replaces the scheduled wake. Choosing Off cancels the wake and fences a pending automatic read. Other teams keep their own schedules and retry budgets. Two concurrent requests for the same team and checkpoint share a pending job. Resetting an exhausted budget retains the cursor. Settings distinguishes the last successful page from the last complete team scan. Only a verified sequence from the first page through the final page confirms scan completion. A newer partial scan or a failed continuation keeps the previous completion time. [Owner controls](../convex/model/linearRefresh.ts) · [HTTP reader tests](linearHttp.test.ts)

The registered planner fixture checks the emitted request and supplies synthetic pages. An independently rate-limited team remained deferred while the owner imported both pages of the selected team. With all planner tabs closed, the local scheduler continued the scan and scheduled the following hourly wake. The fixture brought the first hourly wake forward after verifying its original due time. Live tenant consent, provider pagination and actual Linear delivery remain unverified. [Settings and scheduler acceptance](../../web/test/linear-refresh.loopback.mjs)

## Signed issue webhooks

The owner registers the Linear organization and webhook IDs on an active connection in Settings. The HTTP action verifies the signature on the original request bytes and checks the signed delivery timestamp. At write time, the importer checks the connection, owner, team selection and import filters again. Reassignment or deletion can update the managed link between scans. Only an issue currently assigned to the connected account can supply new task metadata. Signed events share source versions with polling, so an older event cannot undo a newer observation. Webhook processing leaves the team's pagination checkpoint intact. [Registered planner walkthrough](../../web/test/linear-webhook.loopback.mjs) · [Signed event tests](linearWebhookHttp.test.ts)

Removing the registration erases its encrypted signing secret. Klaxon retains a hash of the webhook ID bound to the original connection. To move a webhook to a different connection, create a new webhook in Linear.
