# Klaxon v2 backend

The Convex schema and server-side read helpers live in this package. Run the checks from the repository root with the pinned Node version.

```sh
npm ci --prefix apps/backend
npm --prefix apps/backend run verify
```

## Identity and revisions

Convex Auth 2.1 verifies a live session for each workspace request. A client can register a username and password with `auth:registerAccount` after generating and saving a 32-byte random recovery code encoded as 64 lowercase hex digits. Registration leaves the account signed out. Operators can also enroll a user with the internal `auth:enrollWithUsernamePassword` mutation, which returns the app user ID. The pinned integration uses Convex 1.51's internal handler interface for enrollment. Rerun the provider test before upgrading either dependency.

`auth:recoverAccount` requires the username, saved recovery code, new password and a newly generated recovery code. The mutation replaces the password and code together and revokes all of the account's sessions. An identical retry of the last successful reset acknowledges a lost reply. Both public mutations return only a status. The backend stores recovery digests. Registration allows 24 attempts per 60-second window across the deployment. Recovery allows five password-setting attempts per account per 60-second window, charged after proof of the current recovery code.

Owners of operator-enrolled accounts, including accounts created before self-registration, should sign in with their existing username and password. If they lose that password, they must contact their deployment operator for assistance with the existing account. New registrations create separate identities and private workspaces. Self-service recovery requires a code saved during self-registration.

An authenticated user calls `workspaces:ensurePersonal` to open their first owned workspace. The workspace and its owner membership are created together. Readers may read tasks, projects and ordered steps. Planners and owners may edit them. Operations marked `manage`, including export and health reads, require both the owner membership and the workspace's owner ID.

Each workspace owns its records. Convex document IDs identify relationships within a deployment. A portable ID identifies a record within its workspace and entity type across export, restore and import. An importer can therefore preserve a legacy ID while resolving the destination document ID separately. The row revision lets future mutations reject stale updates. A revision and an update timestamp serve different purposes.

Compound indexes support lookups by workspace and key. Convex permits duplicate index keys. P1-04/05 writes must check uniqueness in the same transaction as the write. A duplicate stable task ID makes the point lookup fail so callers can surface the inconsistency. Cross-record workspace consistency also requires a transaction check when writing references.

## Task queries

The read helpers accept a database reader and an authorized workspace. The registered `tasks:list`, `tasks:get`, `projects:list` and `steps:list` queries check current membership before reading records. Each list query selects one index and requests 1–50 items per page. Callers resume with the returned cursor and the same workspace and filter.

| Filter | Meaning |
| --- | --- |
| Status | Select one of the task statuses in the product spec. |
| Planned date | Read local calendar dates in the half-open interval `[from, until)`. |
| Date-only deadline | Read a deadline entered as a local calendar date, independently of the planned date. |
| Instant deadline | Read UTC epoch milliseconds in `[from, until)`. The caller resolves any timezone-specific day boundaries. |
| Project | Select one project's tasks in rank order. The board and relative agent moves use the saved import order to break legacy ties and database creation order for equal native ranks. |

A lower bound on each date range excludes tasks without that date. A date-only deadline retains its calendar meaning across timezones. An instant deadline keeps its exact time. Time blocks and reminder triggers have separate records, so scheduling a task does not rewrite its deadline.

## Migration boundary

The source CLI reconciles schema-17 device snapshots before projection. A v1 reminder can change between a silent task and an ordinary reminder while retaining its source ID. The importer records ambiguous identities for review and keeps imported reminders inactive. An owner can rehearse one bounded archive in a dedicated workspace. [Source CLI](../../tools/migration/README.md) · [Import and limits](../../docs/v2-legacy-import.md)

## Native reminder routing draft

An owner opts in with `nativeReminders:setEnabled`. The internal `setDevice` mutation records separate local consent for one installation. Pairing requires the existing browser installation's durable `deviceId`, subscription public ID and current registration revision. A future trusted bridge must verify that both channels use the same persistent installation identity and that local notification permission is granted. Separate browser profiles, storage resets and reinstalls can create unrelated IDs on the same phone. The backend cannot correlate those IDs. When the bridge cannot establish a single shared identity it must leave the device unpaired.

The internal `assign` mutation reserves a current materialized occurrence before its effective trigger. A Web Push attempt in any state prevents assignment. Once reserved, the workspace, occurrence public ID and installation ID permanently exclude that installation from Web Push for that occurrence. The internal `release` retains this exclusion because an offline client may still hold its earlier schedule. A new reminder revision has its own occurrence. Each other installation remains eligible under its own delivery settings.

An authenticated owner reads `nativeReminders:schedule` with the workspace ID, device ID and subscription public ID. The response contains the authenticated scope, owner and device grant revisions, and matching occurrences with their effective trigger, state and route revision. The query covers future reservations and a five-minute grace period for recently due callbacks. It checks up to 64 reservations in one snapshot. Overflow returns `complete: false` and empty rows so the client can invalidate its plan.

Android reminder clients request `scheduleVersion: 2` and receive that version in the response. After the delivery worker fires a due occurrence, an unchanged exclusive assignment with zero attempts on that installation returns `state: "retain_armed"`. This authorizes keeping its existing callback through the five-minute window. Only a successful local claim consumes its fire receipt. A fresh installation or restarted process receiving this row leaves the occurrence unarmed. Historical fires with unknown provenance and fires from `reminders:fireDue` retain the terminal `fired` state. Omitting the version selects the original wire contract.

Device pairing, assignment and release currently have synthetic callers only. The signed-in Android Development planner consumes a test-provisioned, Keystore-sealed installation binding and reads its assigned schedule in the foreground. Enabling delivery requires explicit opt-in and Android notification permission. The native callback reads the authorized schedule again before recording its local claim and posting the notification. Production pairing, including native-only installations without a shared Web Push registration, remains open. Server firing records when the backend processed a due occurrence. The emulator test verifies display and the receipt on the device. After an emulator reboot the durable claim survived, and fresh foreground opt-in enabled delivery for a future assignment. Reporting display to the server and delivery while the app is stopped remain open. [Android Development test](../native/smoke/android-planner-reminders.mjs)

## Task writes and live verification

Call `tasks:apply` with the workspace ID, a fresh operation UUID and a command. Existing records require their current revision. A successful retry with identical input returns the original result, including its activity event ID. Reusing that UUID with different input yields `OPERATION_ID_CONFLICT`. A stale revision yields `REVISION_CONFLICT` with the current revision. The server checks write permission on every attempt, including retries.

On Windows with the pinned local Convex binary, run these checks sequentially from the repository root. Each starts its own loopback backend with synthetic data. They cover session rotation and sign-out, concurrent planner edits, schema-17 SQLite import and restore, and reminder routing. The delivery suite uses ports 3298–3299 for enrollment and native routing. Its native routing case disables Web Push transport before creating one future reminder, reads its assignment as the owner, then releases the reservation and revokes consent. On ports 3430–3431 a separate Node action checks the sender's configuration as settings are installed and withdrawn. The enrollment and configuration cases create zero reminders. [Backup format](../../docs/backup-restore.md) · [Operator runbook](../../docs/v2-operations.md)

```sh
npm --prefix apps/backend run test:provider
node --test apps/backend/test/domain.session.mjs
node --test apps/backend/test/migration.session.mjs
npm --prefix apps/backend run test:delivery:provider
```

The Windows v2 validation job also signs two independent browser contexts into this local backend and checks task sync, reconnect, undo, concurrent edits and a recurring reminder. To repeat it offline, use the locked web and backend dependencies, the matching Playwright Chromium headless shell, and the release ZIP for the [pinned Windows backend](test/windows-provider.json). Run these commands from the repository root.

```powershell
python apps/backend/test/prepare_windows_provider.py --archive C:\fixtures\convex-local-backend-x86_64-pc-windows-msvc.zip
node --test --test-name-pattern="^two browser planners sync tasks" apps/web/test/planner.loopback.mjs
```

The setup verifies the executable's size and SHA-256 before installing it in the versioned local Convex cache. CI fetches the official release ZIP when that cache is empty. The test uses ports 3240 and 3241 and discards the synthetic workspace afterward.
