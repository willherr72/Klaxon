# GitHub pull request observation

`githubSync:applyPrView` accepts one previously obtained JSON observation with the fields listed by the locally installed GitHub CLI 2.100.0 under `gh pr view --help`. A synthetic example follows.

```json
{
  "number": 34,
  "url": "https://github.com/test-org/demo/pull/34",
  "state": "OPEN",
  "updatedAt": "2026-11-27T10:00:00Z",
  "reviewDecision": "CHANGES_REQUESTED"
}
```

The selected repository and positive PR number must match the canonical GitHub URL. Supported states are `OPEN`, `CLOSED` and `MERGED`. The optional aggregate review decision accepts `APPROVED`, `CHANGES_REQUESTED` and `REVIEW_REQUIRED`. A selected empty string or null explicitly clears the review signal. An omitted field supplies no review evidence. This projection excludes checks, individual reviews and private PR text.

At the same provider timestamp, a partial observation retains stored review and check values for fields it omitted. For example, observing only `MERGED` at the time of a previously approved merge preserves approval and advances the cursor. An explicit, conflicting review decision at that timestamp retains the cursor for retry.

The internal caller binds the previously obtained response to its account, workspace, connection, selected repository, expected connection and checkpoint revisions, and the saved `requestCursor`. The caller supplies its next work position in `cursor`, or null to finish. The CLI response itself supplies neither a cursor nor an account identity. All matching link changes and the checkpoint commit together.

The background importer orders snapshots by the PR's UTC `updatedAt` with up to millisecond precision. It considers the incoming page and all eligible cached links to the same PR on this connection. Conflicting signals at the newest timestamp retain the cursor for retry. If one link already holds a newer complete snapshot, a delayed disagreement about an older version can advance the cursor and bring lagging links up to date. A newer partial PR view that omits a previously known signal still fails, so the caller can retry with a complete snapshot through `githubSync:applyPage`. GitHub's ordering of review and check changes across background pages still requires live verification.

## Refreshing a linked PR in Task Detail

The one-link reader posts a fixed GraphQL query to `https://api.github.com/graphql`. The query variables are the owner, repository name and positive PR number derived from the stored link. It requests `number`, `url`, `updatedAt`, `state` and `reviewDecision`. This query requires the aggregate review decision to be present and accepts null. The pull request URL and number must identify the requested PR. With an additional `checks:read` grant, the query also selects the PR head ID and the last commit’s ID and aggregate check state. The two IDs must match. A successful aggregate displays **Passed**, an error or failure displays **Failed**, and an expected or pending aggregate displays **Pending**. An explicit null rollup on a matching head clears the previously displayed checks on a newer PR observation. Missing fields, an unknown state or a different head leave the saved snapshot in place. The query omits individual jobs, log URLs, reviewers and private PR text.

The request has a 15-second timeout, refuses redirects and reads at most 32 KiB of response JSON. Partial GraphQL data, invalid dates and responses for another PR cannot replace the cache. The reader reports rate limits for HTTP 429, HTTP 403 with throttling headers, and GraphQL `RATE_LIMITED`. It honors the longer of the provider's retry delay and its exhausted-budget reset time. Other failures return an error category without the provider response body.

The [transport tests](githubPrHttp.test.ts) inject an in-memory responder. The [planner fixture](../../web/test/github-refresh.loopback.mjs) substitutes that responder inside its disposable Convex deployment. Both exercise the shipping query and decoder. Verifying the query, permission mapping and source timestamps against a GitHub installation requires a separately authorized provider check.

Source selection is bounded to 32 active GitHub connections for the workspace owner. The link keeps its current eligible source when available. Without that source, exactly one eligible connection must cover the repository. When selection is ambiguous or exceeds the bound, the manual URL remains usable.

Each owner refresh has its own read time. At the same PR update time, an explicit read can confirm a change to the aggregate review or the checks on the same head. The result applies to the selected link. An empty selected aggregate can clear the previous value. The background importer retains its original comparison data and cursor. An older response, a conflicting PR lifecycle or a mismatch against a previously confirmed head at that update time leaves the last confirmed details visible. With PR-only access, a newer direct observation can refresh the lifecycle and review while dropping an older, formerly authorized check result.

After a failed refresh, Task Detail shows when this link was last confirmed under the current grant, when the failed attempt occurred, and when another attempt is available. A link with no recorded successful confirmation shows only the attempt time and retry information. Older records can recover a confirmation time when their last recorded outcome was successful. Disconnect hides the result. A subsequent purge removes private refresh state in pages of 32 links, including attempts that never obtained any PR metadata.
