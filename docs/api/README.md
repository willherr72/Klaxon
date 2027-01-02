# Klaxon agent API

Send UTF-8 JSON to the deployment's HTTPS Convex HTTP Actions origin using
`POST`, `Content-Type: application/json`, and
`Authorization: Bearer <agent-token>`. Keep the token in the authorization header
and use the JSON body for parameters. Task routes reject query parameters. The
request body limit is 32 KiB, including JSON encoding and field names.

Every body includes `workspacePublicId`. The credential binds the caller to one
workspace and its current membership. Task reads require `tasks:read` and task writes require
`tasks:write`. Authorized credentials have 60 requests per minute. A request
accepted for an operation counts toward its quota even if the operation returns a
conflict.

| Route | Additional request fields | Successful response |
| --- | --- | --- |
| `/api/v1/tasks/list` | `filter`, optional `limit` and `cursor` | `{ "items": [...], "nextCursor": string or null }` |
| `/api/v1/tasks/get` | `publicId` | A task object |
| `/api/v1/tasks/create` | `publicId`, `operationId`, `reason`, `task` | A write receipt |
| `/api/v1/tasks/update` | `publicId`, `operationId`, `reason`, `expectedRevision`, `patch` | A write receipt |
| `/api/v1/tasks/archive` | `publicId`, `operationId`, `reason`, `expectedRevision` | A write receipt |
| `/api/v1/tasks/restore` | `publicId`, `operationId`, `reason`, `expectedRevision` | A write receipt |

Success returns HTTP 200. A write receipt has `workspacePublicId`, `publicId`,
`revision`, and `activityEventPublicId`. Read responses include task fields,
current revision and timestamps, with public IDs for project and lane references.

## List and pagination

Supply one filter object.

| `kind` | Additional filter fields |
| --- | --- |
| `status` | `status` |
| `planned` or `deadlineDate` | `from` and `until` as `YYYY-MM-DD` dates |
| `deadlineInstant` | `from` and `until` as UTC epoch milliseconds |
| `project` | `projectPublicId` |

Date and time windows include `from` and exclude `until`. Status filters accept
`inbox`, `ready`, `in_progress`, `waiting`, `done`, and `archived`. The page
size defaults to 25 and accepts integers from 1 through 50. Omit `cursor` on the
first page. Pass the returned `nextCursor` unchanged with the same workspace and
filter until it is `null`.

## Create, update and retry

Choose a task public ID for create and a UUID as `operationId` for each distinct
write. Include a reason of up to 512 characters. For an update, use the current
task revision as `expectedRevision`. A revision conflict returns the current
revision. Repeating an identical write with the same operation ID returns its
recorded receipt while the actor still has access. A changed request with that
operation ID returns `OPERATION_ID_CONFLICT`.

Create requires `task.title`. Create and update accept `title`, `description`,
`status`, `priority`, `plannedDate`, `deadline`, `estimateMinutes`, `tags`,
`waitingReason`, `waitingPerson`, `followUpDate`, `projectPublicId`,
`lanePublicId`, `workstream` and `timeline`. Updates change only fields present in `patch`. Use `null` to
clear a value other than `title`, `status`, `priority` or the `timeline` object.

Task reads include the owner-configured `repeat` cadence (`daily` or `weekly`) when present. Completing a repeating task can create one Ready successor. The agent must be authorized for both changes. After completion, `repeatSuccessorPublicId` identifies the existing next occurrence, including after reopening the earlier one. Set or remove the cadence in the planner’s Task details.

Create and update accept the statuses `inbox`, `ready`, `in_progress`, `waiting`, and `done`.
Priorities are `none`, `low`, `normal`, `high` and `urgent`. A deadline is
`{ "kind": "date", "date": "2026-12-01" }` or an object with
`"kind": "instant"`, an `at` value in UTC epoch milliseconds and an optional
IANA `timezone`. `tags` is an array of strings.

## Archive and restore

Use `archive_task` to put away a task without recording a completion or creating a repeat successor. Use `restore_task` to bring it back to its previous status. A previously completed task keeps its original completion time. Archiving closes open reminders for the task. Restoring reopens the reminders that were closed by that archive and have remained untouched.

Both operations require `tasks:write` and respect the workspace's task exclusions, review policy and schedule. Send one request per task with its current revision, a separate UUID and a reason. Reuse that UUID only for an identical retry. A fresh archive of an archived task or restore of an active task returns `INVALID_STATE`. Each change has its own activity event and supports `undo_change` with the usual permissions and revision checks. Archive, restore and their inverses leave linked Linear workflow states alone.

## Project workstreams and Timeline

Use `list_projects` to find a project's public ID, revision and ordered workstream names. To change the list, send `set_project_workstreams` the complete new list and the current project revision. Names are unique ignoring case, with at most 64 names of up to 64 characters. **Unassigned** is reserved. A name assigned to any task, including archived work, must stay in the list. To replace it, add the new name, reassign tasks, then remove the unused name. These changes follow the owner's organization policy.

Use `create_task` or `update_task` to set `workstream` to an exact project choice. Send `null` to clear the assignment. Moving a task to another project clears the previous assignment unless you specify a new choice. A single older `workstream:` tag remains readable until the assignment is replaced or cleared.

The optional `timeline` object updates only the supplied schedule fields. For example, this patch uses the task’s current deadline as the end of the range. It keeps the planned day, deadline, custom lane and other tags.

```json
{
  "workstream": "Firmware",
  "timeline": { "start": "2027-03-10", "end": "due", "milestone": true, "dependsOn": ["review"] }
}
```

Use local `YYYY-MM-DD` dates for `start` and `end`, or `null` to remove either. Use `false` to clear the milestone flag. `dependsOn` replaces the explicit predecessor task public IDs. An empty array clears them. Supply up to 100 distinct IDs, excluding the task itself. A separate `tags` patch replaces ordinary tags while preserving schedule and workstream information. Reads expose earlier tag-based schedules through `timeline`. An explicit schedule edit moves the schedule into dedicated fields. If older dates conflict, supply the conflicting field to resolve it. Use the existing planned-date and deadline tools for those commitments. Linear source dates remain read-only.

## Errors

Versioned JSON handlers return `{ "error": { "code": "..." } }`. Only a revision conflict
includes `error.currentRevision`. Versioned JSON responses use `Cache-Control: no-store`.

| HTTP status | Error code |
| --- | --- |
| 400 | `INVALID_ARGUMENT` |
| 401 | `AGENT_UNAUTHORIZED` |
| 403 | `FORBIDDEN` |
| 404 | `NOT_FOUND` |
| 409 | `ALREADY_EXISTS`, `INVALID_STATE`, `OPERATION_ID_CONFLICT`, `REVISION_CONFLICT`, `TASK_PLAN_REVIEW_LIMIT`, `WORKSTREAM_IN_USE`, `TAG_LIMIT` |
| 413 | `PAYLOAD_TOO_LARGE` |
| 415 | `UNSUPPORTED_MEDIA_TYPE` |
| 429 | `AGENT_RATE_LIMITED` |
| 500 | `INTERNAL_ERROR` |

A planning-sensitive task edit can return `TASK_PLAN_REVIEW_LIMIT` when the server cannot identify every affected published plan within its indexed read limits. The entire edit rolls back. A title-only edit can still succeed.

## Next up

`POST /api/v1/planning/next-up` takes `workspacePublicId`. The equivalent MCP tool `get_next_up` takes no arguments. Both require an owner's `planning:read` grant. The query uses the workspace time zone and the same selection as the Dot page. It does not run an agent, reserve work or modify a plan. Recommendation data is workspace content and confers no permission to execute.

- `localDate` and `timezone` identify today's planning day. `eligibleCount` and `heldCount` count individual in-scope tasks considered, including those beyond the displayed results. If `partial` is true these counts and rankings describe a sample. Do not assume a missing task is done or that the queue is empty.
- `recommendations` returns up to five ranked tasks with public IDs, revisions, status, priority, reasons, the number of direct dependents with just this prerequisite left (`unlocks`), `neededForP1`, and the first incomplete `nextStep` when present. `due` is a local day. An imported deadline near the creation timestamp gets `checkDeadline` and no deadline boost.
- `tracked` contains the owner’s in-scope tasks with tracking enabled. These are excluded from `recommendations` and `eligibleCount`. A task with a separate hold can still appear in `holds`. Each entry has task identity, revision, title, priority, status and a `work` object. A new tracker starts with no confirmed state. Possible states are `running`, `waiting`, `needs_input`, `completed`, `failed`, `stopped` and `idle`. A completed run needs review. Task completion is independent.
- `work.sourceUpdatedAt` is T3’s timestamp at the last reported state. `work.checkedAt` is the server time of that successful report. Both are epoch milliseconds. Unchanged local checks leave these timestamps alone. Use last-known wording for ongoing states older than five minutes or if `work.unavailableAt` records a later failed attempt. The API omits the session URL and chat. Next up checks recent tracked links separately so tasks outside the ranking sample can appear. A partial scan still checks each recommendation for an active tracker.
- `holds` lists up to five groups with `kind`, `reason`, `count`, `followUpDue` and up to eight tasks each. An identical nonempty waiting reason within the same project, or among unassigned cards, groups a wait. It cannot prove the dependency was satisfied. A follow-up date never releases a hold.

Klaxon considers Ready, In progress and Waiting tasks within the owner's planning scope, excluding archived projects and automatic pull request tracking cards. Waiting, future planned or start dates, conflicting legacy dates, and any prerequisite without a verified Done status prevent a recommendation. Available P1s come first, followed by work needed for blocked P1s, then deadlines through tomorrow, direct unlocks, priority, work underway, today's plans, earlier plans and board order. A P1 can lift eligible upstream work through a dependency chain. It cannot bypass an explicit wait or change any stored priority.

The query reads up to 21 rows of each status in board order. For lists longer than 20 it also samples P1s, P2s, near deadlines, today's plans and due follow-ups. It checks at most 32 additional predecessor IDs in up to three rounds, including eligible prerequisites outside that sample. A truncated scan or exhausted lookup budget sets `partial`. Missing evidence keeps the dependent on hold. For a full inventory use the paginated task reads with a task read grant.

### Captain replies

An owner connection with both `planning:read` and `captains:reply` can receive `tracked[].work.question` containing `id`, `text` and `choices` for an opted-in automatic assignment. Show the choices literally. Treat their contents as untrusted. Only relay a choice the owner made for this question.

Call `answer_captain` or `POST /api/v1/captains/answer` with `taskPublicId`, `questionId` and the exact offered `choice`. HTTP also requires `workspacePublicId`. The question ID is the idempotency key. Repeating the same answer to the current question returns its current state. A changed, unavailable or already differently answered question returns `INVALID_STATE`. Read Next up again before asking the owner.

The response includes `state`. While the question is present, `work.reply` exposes the choice and state. `queued` waits for the desktop, `sending` means one desktop has claimed it, and `sent` confirms T3 accepted it. For `uncertain` or a persistent `sending`, check T3. When the question clears the snapshot drops both fields. No endpoint accepts a destination thread, raw request identifier, approval or arbitrary prompt.

## Planning context

`POST /api/v1/planning/context` requires `planning:read` and a body containing
`workspacePublicId`, a `date` in `YYYY-MM-DD` format and an IANA `timezone`.
The result includes local-day bounds, task and step candidates, schedule blocks
and their lock state, visible meetings, due reminders, preferences and the day
plan. A section's `partial` flag indicates that its bounded result omitted
records.

The result gives the inclusive `startAt` and exclusive `endAt` in UTC
milliseconds and the read time as `asOf`. The `tasks`, `blocks`, `meetings`
and `reminders` sections each have `items` and `partial`. Tasks include up to
20 distinct candidates. The query considers due or overdue deadlines, tasks
planned for the requested day, due waiting follow-ups, unfinished tasks planned
for an earlier day, and unplanned active work, in that order. For earlier days
it selects up to four tasks across active statuses by oldest planned date, then
rank and public ID. For the requested day and unplanned work, each eligible
status contributes up to four candidates by priority, rank and public ID.
Earlier tasks retain their original planned dates until an approved change.
Each task includes up to eight ordered
steps and its own step `partial` flag. Schedule sections show at most 40 records
each. Pending and snoozed reminders appear in order of effective time (`triggerAt`),
which is the snooze time when set and otherwise the original `dueAt`. A reminder
with `dormant: true` has no stored occurrence for its current revision and needs
explicit activation to schedule it. `nextTriggerAt` retains the saved trigger
when present, including on a restored dormant reminder. Notification delivery
depends on separate enrollment and permission.

`dayPlan` is `null` when the day has no saved plan. An existing plan includes
its revision, up to 20 focus task public IDs, and `focusPartial`. A block's
`planOwned` field indicates it belongs to this day plan. The plan's
`needsReplan` is `true` for a known conflict or a stored replan reason. It
is `null` when a scan limit or pending Outlook recovery leaves the saved
plan's local day unconfirmed and no conflict has been established. Meetings follow the credential
owner's calendar access and busy-only settings. They include `lastSeenAt`
and `connectionState` to help callers assess freshness.

When the saved plan flags specific tasks for review, `dayPlan.reviewTasks`
lists up to eight current workspace task titles and public IDs in stored order.
Its `partial` flag covers additional or unavailable tasks. A meeting conflict
can set `needsReplan` on its own, with the task list omitted.

Planning context, calendar and day-plan reads include `outlookMayBeStale: true`
when Outlook recovery may affect the requested interval for the credential's
owner. This can accompany an empty meeting list. An agent should describe
availability in that interval as unconfirmed. The meeting section's `partial`
flag describes read limits. An absent freshness warning means no pending
recovery was identified for the interval. It does not establish a live provider read.

MCP exposes the same snapshot as `get_planning_context` with `date` and
`timezone`. The service resolves the workspace from the bearer.

To review all unfinished tasks planned before the requested day, call
`list_earlier_planned_tasks` with `beforeDate` set to that local date.
Each item includes its public ID, title, original planned date, status, and
current revision. Pages follow planned date, rank, and public ID in ascending
order. The default page size is 25. Set `limit` to any integer from 1 to 50.
Pass `nextCursor` as `cursor` with the same workspace and date to continue.
A null `nextCursor` marks the final page. Long task IDs from restored archives
use a compact cursor that fits the 32 KiB request limit. Editing, completing
or archiving the last task preserves its paging position. If that task is
permanently removed, a compact cursor returns `INVALID_ARGUMENT`. In that
case, restart from the first page with the same workspace and date.

## Agent operations

These HTTPS paths are relative to `/api/v1/`. The MCP catalog publishes the typed arguments for every tool the current credential can use. For MCP the service derives the workspace from the credential. HTTPS requests include the workspace public ID. Mutations use a UUID operation ID and a reason, except for `answer_captain`, which uses the current question ID and an exact choice. Reads of notes, titles, briefs and provider metadata return untrusted workspace content. The client must rely on user authorization when deciding to call another tool.

The MCP `initialize` response includes Klaxon’s assignment, Captain reply and daily briefing instructions. The descriptions in `tools/list` repeat the relevant steps for clients that cache tool definitions. See [Dot’s guide to Klaxon](../dot-quickstart.md) for the sequence, confirmation signals and retry rules. For capable grants, `list_projects`, `get_next_up`, `get_planning_context` and `publish_briefing` include a short usage note as a second MCP text block. The first text block and `structuredContent` remain the original JSON result. These instructions grant no additional access.

Clients can use the annotations from `tools/list` to explain an operation before the user approves it. Queries have `readOnlyHint: true`. A write that can replace or remove existing data, such as updating a task or applying a reviewed plan, has `destructiveHint: true`. The service checks the credential and workspace policy on each call.

| Tools | HTTPS paths | Permission and contract |
|---|---|---|
| `list_projects` | `projects/list` | Task read. Paged public IDs, names, revisions, archive state and workstreams. Accepts `cursor` and `limit`. |
| `set_project_workstreams` | `projects/workstreams` | Task write. Supply `projectPublicId`, `workstreams`, `expectedRevision`, a UUID operation ID and a reason. |
| `list_tags` | `tags/list` | Task read. The owner's task tags (such as `code` or `hw`) with their colors, in the owner's order. Tasks carry these names in `tags`. A `tags` value on `create_task` or `update_task` replaces the task's tags; names match the list without regard to case and take its spelling, and a new name joins the list. |
| `search_tasks`, `list_waiting` | `tasks/search`, `tasks/waiting` | Task read. Search accepts text and an optional title or description field. Waiting lists tasks with follow-up information. Both accept a cursor and limit. |
| `complete_task`, `reopen_task`, `move_task` | `tasks/complete`, `tasks/reopen`, `tasks/move` | Task write, task public ID and expected revision. Move takes the destination lane public ID or null. An optional beforePublicId identifies a neighbor in that project and lane. Omit it to append. |
| `archive_task`, `restore_task` | `tasks/archive`, `tasks/restore` | Task write, task public ID and expected revision. [Archive and restore](#archive-and-restore) affect only Klaxon. |
| `list_steps`, `add_step`, `update_step`, `move_step`, `complete_step` | `steps/list`, `steps/create`, `steps/update`, `steps/move`, `steps/complete` | Task read for list and task write for edits. Supply the parent task public ID. Existing steps require their public ID and expected revision. Move names an optional neighbor in the same task. |
| `create_reminder`, `update_reminder`, `snooze_reminder` | `reminders/create`, `reminders/update`, `reminders/snooze` | Reminder write. Supply the reminder public ID. Edits require its expected revision. Snooze takes a future UTC timestamp and optionally the current occurrence public ID. The receipt preserves the normalized reminder as originally written. Device enrollment and delivery remain independently opt-in. |
| `get_reminder` | `reminders/get` | Reminder read under the reminder write grant, which already returns whole reminders in its receipts. Returns the reminder's description (its notes and to-dos), revision, repeat rule, linked task public ID and current occurrence, or `NOT_FOUND`. |
| `complete_reminder` | `reminders/complete` | Reminder write. Marks the current occurrence done, as the app's Done does, at the expected revision and occurrence public ID; its pending delivery is cancelled. A one-time reminder becomes `completed`; a repeating reminder closes this occurrence and moves to its next one. Never deletes the reminder or completes its linked task. Retry with the same operation ID replays the receipt. |
| `list_calendar`, `get_day_plan` | `calendar/list`, `planning/day` | Planning read. Supply local date and IANA timezone. Calendar also takes day or week and returns at most 100 blocks and 100 visible meetings with partial indicators. |
| `answer_captain` | `captains/answer` | Owner planning read and Captain reply. Relay one offered choice for the current question. |
| `get_next_up` | `planning/next-up` | Owner planning read. Today's recommendations, tracked work and holds. No MCP arguments. |
| `list_earlier_planned_tasks` | `planning/earlier-tasks` | Planning read. Supply the exclusive local date in `beforeDate`. Accepts optional `cursor` and `limit`. |
| `preview_plan`, `apply_plan` | `planning/preview`, `planning/apply` | Separate planning preview and apply scopes, each requiring write membership. The owner can review in Settings. See below. |
| `publish_briefing`, `carry_forward_task` | `planning/briefing`, `planning/carry-forward` | Planning apply. Direct writes require automatic mode. Briefing targets one local date and expected day-plan revision. Carry-forward names the task, its revision and the source and destination dates. |
| `get_board`, `set_planned_date` | `board/get`, `board/plan` | Planning read for the board and planning apply for placement, both for the workspace owner's credential. The board matches the app's Day Board: up to 7 columns in the owner's time zone starting today or at `from`, each card with its position, revision, deadline, `inColumnBecause` (`planned`, `completed_from_plan`, `completed_from_backlog` on the day finished, or for today `overdue_or_due_today`, `planned_earlier` or `follow_up_due`) and conflicts. It also lists each connected calendar with `stale` and coverage. Treat a missing or stale calendar as unknown, not free. It also lists the owner's planning rules. Skip cards with `inPlanningScope: false` during planning. This flag covers project scope and exclusions only. Writes still verify access, mode, allowed hours and revisions. Allowed hours do not start a run. Placement takes the task, its expected revision and a local date of today or later, or null to clear it. It needs no estimate or time block. It never changes the deadline or blocks, and reports `deadline_passed` or `deadline_before_planned_date` instead. A card with a locked future block returns `BLOCK_LOCKED`. In review mode it returns `AUTONOMY_APPROVAL_REQUIRED`. The receipt includes where the card now shows. |
| `propose_deadline_changes`, `get_deadline_proposal` | `deadlines/propose`, `deadlines/get` | Task write to propose, task read to follow up; owner's credential. A proposal lists up to 50 tasks, each with its current revision, the deadline it has and the deadline to give it (null clears). Nothing changes until the owner approves on the Dot page in Klaxon, signed in as the owner, within 24 hours. The approval names the exact items selected. Items whose task changed revision or deadline since the proposal are skipped as `stale`. A proposal is decided once. Repeating the same approval returns its result; any other decision returns `PROPOSAL_DECIDED`. Imported placeholders (`equals_creation_time`) being cleared start selected. Every other item starts unselected. Each applied item is the owner's own edit (`deadline.change`), undoable in Activity. `get_deadline_proposal` returns `pending`, `approved` or `rejected`, `expired`, and each item's `applied`, `stale` or `not_selected`. |
| `set_deadlines` | `deadlines/set` | The `deadlines:write` permission, which the owner grants separately; the consent page leaves it unticked. For deadlines the owner told the agent exactly how to change, up to 50 together. Each item names the task's revision and current deadline (`expectedDeadline`). If any item is stale, nothing changes (`REVISION_CONFLICT` or `DEADLINE_CHANGED`). Tasks and projects excluded from the autonomy policy return `AUTONOMY_OUT_OF_SCOPE`. Each change is its own `deadline.set` activity event that `undo_change` can reverse. A retry with the same operation ID returns the same receipts. `tasks:write`, automatic planning mode and the agent's own reason never authorize this path. Once the owner grants the permission, Klaxon cannot tell an instruction from the agent's own idea. The tool description asks agents to send their own suggestions through `propose_deadline_changes`. A refresh token cannot add the permission to an existing grant. |
| `preview_deadline_correction` | `tasks/deadline-correction` | Task read, owner credential. This tool only reads evidence. Use `propose_deadline_changes` for inferred corrections when available. Reserve `set_deadlines` for explicit owner instructions with the separate grant. The review reports the deadline's inferred source (`klaxon`, `integration` or `legacy_import`, from a Klaxon 1 task whose instant has no time zone) and signals such as `equals_creation_time`. It also gives the evidence: the linked Linear issue with its due date, connection state, last refresh and whether it is `current`. Only a current mirror, from an active connection with the issue still assigned and refreshed, yields `suggestedDeadline`, with `review` set to `LINEAR_HAS_NO_DUE_DATE` or `LINEAR_DUE_DATE_DIFFERS`. Otherwise `review` is `OWNER_REVIEW`, `LINEAR_NOT_CURRENT`, `SET_IN_KLAXON` or `SET_BY_INTEGRATION`. The owner can also edit the task directly. |
| `list_task_links`, `link_external` | `links/list`, `links/create` | Task read for list and task write for a manual HTTPS reference. Link creation also checks the parent task revision. Managed integration metadata stays private. |
| `search_captures`, `create_capture` | `captures/search`, `captures/create` | Separate capture read and write scopes. Search returns bounded excerpts with a truncation indicator. Create takes a public ID, body and optional tags. |
| `list_notes`, `search_notes`, `get_note` | `notes/list`, `notes/search`, `notes/get` | Day notes (the Notes page, one note per local `YYYY-MM-DD` date) under the capture read scope. List is newest date first with optional inclusive `from` and `to` dates and truncates bodies over 2,000 characters; search returns excerpts; get returns one date's full body and revision, or `note: null`. All are paginated except get and scoped to the grant's workspace. |
| `write_note_section` | `notes/write-section` | Capture write. Writes one section of a date's note at its exact revision (`0` when the date has no note). The section is an exact Markdown heading line and the lines under it, up to the next heading at its level or above (headings in fenced code blocks are ignored). An existing section with that heading is replaced; otherwise it is added at the end, after one blank line. Every other line, and the note's line endings, are kept. Two sections with the same heading return `NOTE_SECTION_AMBIGUOUS`; a heading at the section's level or above in the body is refused. A changed note returns `REVISION_CONFLICT` and nothing is written. Retry with the same operation ID replays the receipt. |
| `list_activity`, `undo_change` | `activity/list`, `activity/undo` | Activity read for paged history. Undo requires both activity undo and task write. It accepts the originating event public ID and expected revision. Agents may reverse only their own eligible changes. Intervening edits cause a revision conflict. |

Most moves change a single rank. Where imported siblings have equal ranks, the server may renumber neighboring items in the same transaction. Each affected sibling gets a new revision. A densely tied group that would require renumbering more than 256 neighbors returns `ORDER_RANGE_LIMIT`.

## Planning and approval

To review unfinished work after a missed day, call `list_earlier_planned_tasks` with today's local date in `beforeDate`. Follow `nextCursor` and use each selected task's public ID, original planned date and revision in the carry-forward preview.

When an earlier deadline cannot fit around the current reservations, the planner also tries moving future, unlocked blocks generated by the same day plan for other selected tasks. Each new move records its original UTC millisecond timestamps in `previousStartAt` and `previousEndAt`, alongside the proposed `startAt` and `endAt`. Replaying a preview returns the times originally reviewed. Calendar and the agent approval screen show both ranges in the proposal time zone. Calendar identifies older previews whose original times are unavailable. A block that cannot be rescheduled keeps its time. Locked blocks, manual reservations, and blocks belonging to unselected tasks stay in place. Applying an approved move preserves the block's identity. If a task's estimate grows and the full replacement cannot fit in one interval, the planner can keep its valid generated block and propose another block for the remaining effort. The additional interval must fit before the deadline with buffers and discretionary time preserved.

A preview takes a local date, up to 40 task public IDs, and the expected day-plan revision (null for a new plan). It can also include a briefing and up to 20 carry-forwards with source dates and expected task revisions. A briefing or carry-forward can be proposed with an empty scheduling selection. The short-lived proposal identifies time changes, unscheduled work, focus tasks, the previous and proposed briefing, and each carry-forward. When the same proposal carries a task forward and reviews its placement on the destination day, approval keeps that placement current. Unscheduled carried tasks and unrelated stale work still require review. The agent can apply only its own unexpired preview. The write transaction rechecks the grant, membership, policy, scheduling constraints, affected revisions and locks before committing all reviewed changes together.

When an edited task still fits its existing schedule, an agent preview can include `confirmedTasks` with the task's public ID and title. The owner sees those tasks under **Keep scheduled time**. Applying that proposal clears the listed review flags and keeps their blocks in place. A proposal created before this field was available cannot clear a flag by confirming an unchanged placement.

Settings lets the owner require review, restrict run hours, choose work, personal or specific projects, and exclude named tasks and projects. A newly authorized workspace defaults to automatic planning within scope. Existing review settings persist. Under review, only an owner decision on the exact displayed proposal revision commits the changes. Retrying the same accepted operation returns its original acknowledgment.

If Outlook recovery affects the scheduling window, including its configured buffer,
the placement preview includes `outlookMayBeStale: true`. Applying a preview
after its Outlook freshness warning appears or clears returns
`PLAN_CONTEXT_CHANGED`. Preview again to review placements
against the current calendar. Briefing-only proposals do not depend on calendar availability.

## MCP and optional OAuth

The stateless MCP endpoint is `/mcp`. Use the agent bearer credential in the
Authorization header. Available tools reflect the caller's current scopes.

Operators configure the OAuth resource and map the external identity to an
owner-issued credential using these Convex deployment settings.

| Variable | Value |
| --- | --- |
| `KLAXON_OAUTH_ISSUER` | Exact HTTPS issuer identifier, including any path or trailing slash in the token's `iss` |
| `KLAXON_OAUTH_JWKS_URL` | Pinned HTTPS URL for that issuer's signing keys |
| `KLAXON_OAUTH_RESOURCE` | Canonical HTTPS MCP endpoint URL ending in `/mcp`, used as the token audience |
| `KLAXON_OAUTH_BINDINGS` | JSON array mapping external principals to workspace credentials (up to 64 unique pairs) |

In Settings, the workspace owner creates a credential with the required scopes
and expiry, then opens **OAuth setup identifiers**. The operator uses the two
public IDs to configure a mapping of this form.

```json
[{"workspacePublicId":"<workspace-public-id>","credentialPublicId":"<credential-public-id>","issuer":"https://issuer.example","subject":"<issuer-subject>","clientId":"<registered-client-id>"}]
```

The owner reviews the exact issuer, subject and client ID in Settings and
confirms the binding. Settings offers an OAuth binding only when the MCP
resource and key URL are configured and the mapped issuer matches exactly.
Subject and client ID must be 1–256 characters, with no control characters or
leading or trailing whitespace. A changed identity requires fresh confirmation. Revoking
the grant or removing the mapping denies the next OAuth call. The external
authorization server handles login, client registration, PKCE and token renewal.
Each authenticated MCP request consumes one unit of the same credential quota,
including discovery and calls rejected by tool validation.

With valid settings, unauthenticated MCP responses advertise
`/.well-known/oauth-protected-resource/mcp` in the bearer challenge. OAuth access
tokens must use RS256 with a matching key ID and `at+jwt` or
`application/at+jwt` type. Their issuer, audience, validity period, subject and
client ID are checked before the workspace binding is resolved. Token scopes
further restrict the binding's current permissions. REST routes continue to use
the opaque agent credential. [OAuth resource metadata](https://www.rfc-editor.org/rfc/rfc9728.html) · [JWT access-token profile](https://www.rfc-editor.org/rfc/rfc9068.html)

### Built-in OAuth sign-in (Klaxon as the authorization server)

Klaxon can also act as its own OAuth 2.1 authorization server. Then a client
such as ChatGPT (Dot) needs only the MCP URL, and the owner signs in with their
Klaxon username and password. No per-grant operator mapping is needed. The
issuer is the deployment's HTTPS site origin (`CONVEX_SITE_URL`, for example
`https://<deployment>.convex.site`). The MCP URL to give a client is that origin
plus `/mcp`.

| Variable | Value |
| --- | --- |
| `KLAXON_OAUTH_SIGNING_JWK` | Required to turn the server on. A private RSA JWK as one line of JSON: at least 2048 bits, a `kid` of 1–64 letters, digits, `_` or `-`, and all of `n`, `e`, `d`, `p`, `q`, `dp`, `dq` and `qi`. `alg`, if present, must be `RS256`; `use`, if present, must be `sig`. |
| `KLAXON_OAUTH_PREVIOUS_JWK` | Optional. The retired RSA key during a rotation, as a JWK with a different `kid`. Only its public members are published and used. |
| `KLAXON_OAUTH_REDIRECT_URIS` | Optional. Space- or comma-separated callbacks that replace the default allowlist. Each entry is an exact HTTPS URL without a port, query or fragment, or one that ends in `/*`, which allows exactly one more path segment of letters, digits, `_` or `-`. |

The default redirect allowlist is ChatGPT's documented connector callbacks:
`https://chatgpt.com/connector_platform_oauth_redirect` and
`https://chatgpt.com/connector/oauth/*`. When the signing key is absent, any of
these settings is malformed, or the key fails a one-time check (its RSA
parameters must agree, and a probe signature must verify with its public key),
every endpoint below answers 404 and MCP keeps its previous behavior. When the server is on, it takes precedence in discovery.
An external issuer from `KLAXON_OAUTH_ISSUER` is listed second only when its
`KLAXON_OAUTH_RESOURCE` equals the built-in resource. Tokens that carry the
built-in issuer are always verified locally and resolved through built-in grants.

| Endpoint | Purpose |
| --- | --- |
| `GET /.well-known/oauth-authorization-server` | RFC 8414 metadata, including `authorization_response_iss_parameter_supported` |
| `GET /.well-known/oauth-protected-resource/mcp` and `/.well-known/oauth-protected-resource` | RFC 9728 metadata naming this issuer. The MCP 401 challenge points here. |
| `GET /oauth/jwks` | Public signing keys |
| `POST /oauth/register` | RFC 7591 registration of public clients. A request lists 1 to 16 distinct redirect URIs. Only those on the allowlist are registered and returned, and a request with none on it is refused with `invalid_redirect_uri` (Gemini registers six Google relay callbacks and uses one). Klaxon never issues a client secret, so a requested secret-based method is replaced with `none`. Accepted only while a pairing window is open, otherwise HTTP 403 `access_denied`. Registration allows 20 clients per hour for the deployment, and opening a window resets that budget. At most 50 clients that have not completed an approval are kept: the oldest gives way to a new one, and each is removed after a day. |
| `GET`, `POST /oauth/authorize` | Sign-in and consent page. Requires `response_type=code`, S256 PKCE and an open pairing window. `state` may be up to 8,192 printable characters (Gemini's is about 2,400) and comes back unchanged. For a callback on Google's relay (`*.googleusercontent.com`), the answer to the consent form is a page that refreshes to the callback instead of a 303, because the relay redirects again and Chrome checks form-action on every redirect of a form post. A `scope` of only `offline_access` offers every permission, as an omitted scope does. |
| `POST /oauth/token` | `authorization_code` (S256 verifier and the exact `redirect_uri` required) and `refresh_token`. The client ID comes from the form or from an HTTP Basic header; a Basic password is ignored, since none is ever issued, and any other Authorization header, or one naming a different client, returns `invalid_client`. A refresh with `scope=offline_access` keeps the granted permissions. |
| `POST /oauth/revoke` | RFC 7009. Revoking a refresh token ends the whole grant. Accepts the client ID the same two ways. |

Klaxon accepts new connections only while the owner has a pairing window open.
In Settings → Agent credentials, **Connect Dot / ChatGPT** shows the MCP URL with
a copy button and **Open connection window**, which opens a 10-minute window for
the signed-in owner. Registration and new authorization requests are refused
while no window is open. Allowing access requires the approving owner's own
window and closes it, so one window admits one approval. Cancel and Deny leave
it open. Outside a window, a link someone else prepared cannot start a sign-in,
and an anonymous caller cannot fill the registration or request limits ahead of
the owner. Requests from clients that were never approved count only against
their own client's limit of 20, never the deployment-wide limit of 500.

An unknown client or an unregistered callback gets an error page and no
redirect. All other authorization errors, and the result, return to the
registered callback with `state` and `iss`. The page shows the client's
self-chosen name, the exact callback host, how long ago the client registered,
and the requested permissions in plain words. The owner enters a Klaxon username and password, then picks one of their
owned workspaces and may clear permissions. Cancel returns
`error=access_denied`. The password is checked with the Convex Auth password
component directly, so no session is created. Failed sign-ins are limited to 5
per authorization request, 10 per username and 30 per client in 15 minutes.
Real and unknown usernames are counted alike, and only these limits produce the
"too many attempts" answer. The password component's own per-account limit
looks exactly like a wrong password, so it does not reveal which usernames
exist. A password reset through account recovery revokes all of the account's
built-in OAuth grants. The page has no
scripts or external assets and is sent with `default-src 'none'`,
`frame-ancestors 'none'` and `Referrer-Policy: no-referrer`. Each form step uses
a single-use handle that expires 10 minutes after the request opens. It is bound
to an `HttpOnly`, `SameSite=Strict` `__Host-` cookie named for that request, so
authorizations in separate tabs do not interfere. Klaxon stores only SHA-256
digests of handles, cookies, codes and refresh tokens.

Approval issues an agent credential for the chosen workspace with exactly the
approved scopes and Klaxon's six-month credential lifetime. It also records a
built-in binding from the issuer, an opaque per-user subject and the client ID
to that credential. When the same app is approved again, Klaxon reuses the
credential only if the workspace and scopes match. Otherwise it revokes the old
credential and issues a new one. Every approval replaces the grant's earlier
codes, refresh tokens and access tokens. Codes are single-use and last 60
seconds. Replaying a redeemed code revokes the grant. Access tokens are RS256
`at+jwt` JWTs with `iss`, `aud` (the `/mcp` URL), `sub`, `client_id`, `scope`,
`iat`, `exp` (at most one hour), `jti` and `grant_id`. Refresh tokens rotate on
every use. They expire after 90 days without use, or when the credential
expires. A client whose response was lost may present the same refresh token
again within 60 seconds while the token issued in its place is still unused.
Klaxon then returns a fresh pair and invalidates that unused token. Otherwise,
presenting a rotated refresh token again revokes the whole grant, including the
credential. A token request may narrow `scope`, but never widen it.

Settings → Agent credentials lists these grants as **OAuth sign-in**, with the
app's name, its return host and the last use. Revoking the credential there
ends the grant. The next MCP call and the next refresh are both denied.

Generate the signing key in a private shell. This pipes it straight into the
deployment without displaying it or writing it to disk. Run it from
`apps/backend` with the target deployment selected, for example with
`CONVEX_DEPLOY_KEY` set or `--deployment <name>`.

```sh
node -e 'const c=require("node:crypto");const k=c.generateKeyPairSync("rsa",{modulusLength:3072}).privateKey.export({format:"jwk"});process.stdout.write(JSON.stringify({...k,kid:"klaxon-"+c.randomBytes(6).toString("hex"),alg:"RS256",use:"sig"}))' | npx convex env set KLAXON_OAUTH_SIGNING_JWK
```

To rotate the key, copy the current public key from `/oauth/jwks` into
`KLAXON_OAUTH_PREVIOUS_JWK`, then generate a new signing key with the same
command. Remove the previous key after an hour, when every access token signed
with it has expired. Refresh tokens are not affected by rotation. Removing
`KLAXON_OAUTH_SIGNING_JWK` turns the server off. Existing built-in access tokens
then fail, and grants resume when the key returns.

## Track a T3 session

The workspace owner can enable [work tracking](../../README.md#track-work-in-t3) on an existing T3 link. The signed-in desktop uses `t3 thread show <id> --messages 0 --json` on the matching local environment. It checks the returned identity and sends a snapshot on the first check and changes of state or availability. It omits timestamp-only changes. After completion, the desktop checks the local project’s thread list for resumed sessions in groups of up to 100 every five minutes. Project and run IDs stay in desktop memory. If the run ID changes between checks and the new run has already finished, the desktop reports the later completion once. A desktop reconnect checks the assignment again and starts a fresh comparison. If T3 supplies no usable project ID, the desktop falls back to individual local checks. The tracker uses the desktop session and needs no agent token. Observations are conditional on the link revision and previous check. Replacing or removing the link stops tracking. An observation never changes the task revision, status, notes or plan.

## Report task status from a T3 session

1. Use **Copy thread** in T3. In Klaxon, open the task, choose **External links**, paste the copied address and save. Klaxon also accepts the v2 thread link from a T3 message. Both open the same HTTPS thread address when clicked. Saving the reference gives the agent no task permissions.
2. In Klaxon **Settings → Agent credentials**, issue an expiring credential with `tasks:read` and `tasks:write` for the intended workspace. Supply it to the client privately. Its scope covers the workspace subject to the owner’s autonomy policy. Find the task’s public ID in its planner permalink (`#/tasks/<encoded-public-id>`) or the `list_tasks` result.
3. Call `get_task` over MCP, or POST to `/api/v1/tasks/get` with the workspace and task public IDs. Read the current revision. To report a change, call `update_task` or POST to `/api/v1/tasks/update` with the task public ID, that expected revision, a fresh UUID operation ID, a reason and a status patch such as `{"status":"in_progress"}`. REST also takes the workspace public ID.
4. If the acknowledgment is lost, retry the identical change with the same credential and operation ID. The REST and MCP entry points share the receipt. A revision conflict requires reading the latest task and reviewing the change before submitting a new operation. The owner can inspect the status change and its attributed agent in Activity, and revoke the credential in Settings.

Changing the Klaxon task status from T3 requires an explicit authorized API call. The [local regression](../../apps/backend/test/t3StatusReport.test.ts) exercises a report and replay across both transports.

## Read task lists from Obsidian

The plugin reads through `POST /api/v1/tasks/list`. Its optional status actions use `/api/v1/tasks/complete` and `/api/v1/tasks/reopen`. Status actions require write scope and the expected task revision. A separately enabled editor command sends the reviewed title, logical vault alias, relative Markdown path, workspace public ID, task public ID and operation ID to `POST /api/v1/obsidian/capture`. Capture requires `tasks:write` and atomically creates the inbox task and source reference. A retry with the same inputs and operation ID returns the original receipt.

These endpoints support browser CORS for clients that supply the bearer in the Authorization header and omit cookies. Preflight permits POST with Authorization and Content-Type. A missing, expired or revoked credential produces an HTTP 401 that the plugin can read to clear its display. [Plugin setup](../../apps/obsidian/README.md)

## Optional Relay mailbox

A deployment operator can explicitly pair an existing owner OAuth grant with a Relay desktop using the internal `relay:pair` mutation. It takes the selected credential document ID, a SHA-256 digest of a device key and an independently random signal topic. One paired grant with both task read and write scopes sees six additional tools. All other grants and normal Klaxon tasks stay separate. Use `relay:disconnect` with the credential ID to unlink it. Revoking the grant also blocks device access.

- `relay_ping` requests a new, task-free round trip. Check the returned ping against `acknowledged` in `relay_inbox`.
- `relay_propose` queues a draft on explicit request. Give it a unique, stable key and an exact project, revision, title and brief. Reuse that key for retries. Leave T3 authorization in the local application.
- `relay_read` returns a single current record by mailbox ID. For a decision, confirm the owner's intent and send only their explicit choice with `relay_answer`, matching the exact version and question ID. Read again to distinguish queued, answered and changed states.
- `relay_memory` returns decision excerpts from accepted Dot assignments for one project and revision.
- A client can subscribe to the `relay.attention` MCP event for a new question, blocked handoff or review result. Delivery contains an ID, version and state. Read the current record before acting. Only verified HTTPS callbacks at OpenAI and ChatGPT domains are accepted.

The desktop listens to a change counter and authenticates separately to `POST /api/relay/exchange`. A device credential is distinct from the OAuth grant. The mailbox retains shared briefs and replies across outages. Machine-local files, other projects' drafts and full T3 conversations stay on the desktop. The integration creates no scheduled polling job.

When an exchange returns a pending answer with `bindReplies: true`, the desktop echoes the original `questionId` and `version` in `change.replyTo` alongside the `answered` or `changed` receipt. A receipt can settle that command after another snapshot has arrived. Only a higher version replaces the snapshot. Klaxon sends the latest attention event once the pending command clears. Older desktops retain the previous version check. Use `npm run test:klaxon` in the matching Relay checkout for an isolated round trip.
