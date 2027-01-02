# Maintaining this fork

Knitli OS is a fork of [cloudflare/cloudflare-os](https://github.com/cloudflare/cloudflare-os). We
track upstream closely and intend to keep doing so, which makes "how cheap is the next sync?" a
design constraint on every change we make, not a chore we do afterwards.

Remotes:

| Remote       | Points at                          | Role                              |
| ------------ | ---------------------------------- | --------------------------------- |
| `foundation` | `cloudflare/cloudflare-os`         | Upstream. We never push to it.    |
| `origin`     | `knitli/knitli-os`                 | Ours.                             |

The governing rule: **we add functionality; we change upstream only where an addition genuinely
cannot work otherwise.** Everything below follows from that.

## Why this matters more than it looks

The first big sync (`af56a9d`) cost far more than the size of the diff suggested, and almost none of
that cost was in the files git actually marked as conflicted. Two failure modes did the damage, and
both were silent:

- **A whole file's upstream changes disappeared.** `packages/workshop-backend/src/overseer.ts` came
  out of the merge byte-identical to our side, so upstream's newly added `commitAgentStep()` was
  simply gone. Git raised no conflict; a recomputed three-way merge applied cleanly. The symptom was
  `hooks.commitAgentStep is not a function` in an unrelated agent test, hours later.
- **Reflow drowned the real changes.** Nothing here enforces a formatter — `vite.config.ts` sets
  `check.fmt: false` because the tree has never been oxfmt-clean — so an editor reformatting a file
  on save is invisible locally and permanent in the diff. Our edits arrived Prettier-shaped (`(x) =>`,
  trailing commas, two-space wrapping) into files written clang-format-shaped (`x =>`, four-space
  continuation). A two-line semantic change then reads as two hundred lines and collides with every
  future upstream touch of the same file.

A third, rarer mode is worth naming because it also produced no conflict: **a behavioural rewrite
that silently drops an upstream guarantee.** Our commit `a811be9` replaced upstream's
`scheduleRevocationRestart()` with an input-gate version and, in doing so, removed a deliberate
100 ms delay. Nothing flagged it; workspace-deletion round-trips just started failing.

## The rules

### 1. Put new work in fork-owned trees

Two tiers. **Tier 1** is paths the fork owns outright: upstream has no file there, so nothing in
them can ever conflict -- which is exactly why new work belongs in them. **Tier 2** is everything
else the fork touches: fork-modified upstream files, always resolved by hand at each sync, even
when that ends at "take ours".

Tier 1 is declared in `scripts/fork/fork-boundary.json` -- the AI Executor gatekeeper, the
`__tests__/fork/` regression trees, the backend `src/fork/` policy modules, the connect-initiator
guard and its tests, the sync tooling itself, and this file, each with its reason. The merge audit
and the sync script both read it; nothing duplicates it. Add the entry when you add a tree, and
the audit verifies the claim: a Tier-1 path that also exists upstream is a collision, and the
path drops to Tier 2 until the config is fixed.

### 2. Never reformat an upstream-owned file

Turn off format-on-save for this repo, or scope it to the fork-owned trees. A diff hunk in an
upstream file should contain only lines whose *meaning* you changed. `pnpm fork:audit` fails on any
upstream file whose entire diff normalises away to nothing.

An intentional comment-only contract correction can be recorded in `formatExceptions` in
`scripts/fork/fork-boundary.json`, with its exact path, upstream and fork Git blob IDs, and
review reason. Only that content pair is exempt from the formatting check; changing either blob
requires review again. The audit prints the reason when it applies. This does not change file
ownership or exempt the file from dropped-hunk checking.

If we ever want a consistent formatter, the way to get one is a single `vp fmt` sweep proposed
upstream, not a fork-local drift.

### 3. Reduce upstream edits to a seam

When an addition needs upstream code to behave differently, put the policy in a fork-owned module and
leave a one-line call behind. `scripts/gatekeeper-discovery-policy.ts` is the worked example: the AI
Executor ships in the release bundle but never gets a standalone preview worker, and the whole of
that policy lives in one fork-owned file. `scripts/preview/staging-config.ts` carries one import and
three short call sites instead of a reimplementation.

Prefer, in order:

1. A fork-owned module upstream imports nothing from, called from one place.
2. A new optional parameter with an upstream-preserving default.
3. Editing upstream logic in place — only when neither of the above can express it.

### 4. Keep fork tests in fork-owned test files

Fork tests belong in files upstream does not have — today, `__tests__/fork/`.

The worked example is `__tests__/fork/observer-privacy.test.ts`. Its nine cases used to live inside
upstream's `observer-reverification.test.ts` as ~550 lines of tests plus ~110 lines of helpers, in a
file under active upstream development; they conflicted on every sync and nothing required them to
be there. Splitting them out left that file byte-identical to upstream, so it can never conflict
again. The cost is a duplicated harness block and four small helpers (`withSession`, `thingUrl`,
`provisionAccount`, and the interceptor setup) — test scaffolding is cheap to duplicate, and a
permanent conflict is not.

Where a fork test must extend an upstream fixture, extend it additively (new methods, new control
routes) rather than reshaping what is there. `fixtures/gatekeeper-test/src/test-gatekeeper.ts` is
still shared, and our barriers, session counters and hook plumbing are additive for that reason.

### 5. Write down every intentional divergence

If we deliberately behave differently from upstream, it goes in the inventory below. Otherwise the
next sync silently reverts it, or silently keeps it when upstream has moved on — and neither shows up
as a conflict.

## Syncing with upstream

```bash
pnpm fork:sync --dry-run   # impact report, no branch, no merge: scope the sync first
pnpm fork:sync              # fetch, branch, merge, policy resolutions
# ... resolve the Tier-2 files by hand ...
pnpm fork:sync --verify     # survivors, uncached typecheck, audit; exit 0 means commit
```

Then, in order:

1. **Scope it.** `--dry-run` prints the impact report without touching anything: the upstream
   commits, the files changed on both sides (the reconcile set -- review each, conflict or silent
   auto-merge), the upstream modules Tier-1 files import, and fork-added files outside Tier 1.
   Predicted review surface, not conflicts.

2. **Merge.** `pnpm fork:sync` fetches `foundation`, refuses shallow clones and dirty trees,
   creates `sync/foundation-<date>`, and merges with `--no-commit` so even a clean merge waits
   for verification. The only automatic resolutions are deliberately-removed files upstream
   touched (kept deleted, recorded in the commit message). Everything else that conflicts stops
   for hand resolution. Re-running mid-merge reports what is left instead of starting over.

3. **Resolve the marked conflicts.** Tier 2, by hand: for a file where upstream restructured and
   we added, start from upstream's version and re-apply our addition on top — not the other way
   round. It keeps our diff small and matches upstream's shape. Use `difft` rather than `git diff`
   while doing it; structural diff hides reflow and shows the change. A Tier-1 path here
   contradicts the boundary claim -- resolve it, then drop the entry from `fork-boundary.json`.

4. **Verify.** `pnpm fork:sync --verify` runs three stages: upstream-removed names the fork still
   uses, each with the upstream commit that removed it (multi-segment names gone or nearly gone
   from upstream -- renames land here before they land in confusing test failures, while renamed
   single words surface through the typecheck below; a name the fork keeps on purpose is acked
   per (token, path) in `reviewedSurvivors`, never by editing the detector); an uncached typecheck
   of every package plus the repo scripts (a sync breaks packages it never touches, whose recorded
   passes the task cache would otherwise replay);
   and the merge audit below. It understands a merge in progress (worktree), a committed sync,
   and -- with no merge anywhere -- a preview of HEAD against upstream. Exit 0 means commit; the
   policy notes are pre-filled in the message. Run it *before* the checks below — a dropped hunk
   usually still typechecks.

### The merge audit

`pnpm fork:audit` -- also the last `--verify` stage, and a CI job on every PR -- reports four
things: upstream hunks that vanished without a conflict, upstream-owned files whose diff is pure
reflow, deliberately-removed files that came back, and Tier-1 collisions (boundary entries gone
wrong).

   It finds the merge on its own, whether one is in progress (resolutions in the index) or already
   committed (resolutions in the merge commit), so it works during the sync and afterwards on the PR.
   For committed history it searches both parents of PR merges, so follow-up commits and a
   GitHub merge wrapping a sync branch still audit the latest actual sync. Upstream-owned merge
   commits are excluded. Incomparable sync branches require `--merge <sync-sha>` rather than an
   arbitrary choice. Octopus merges (more than two parents), including explicit `--merge`
   selections and in-progress merges, are unsupported and fail with exit 2.
   The dropped-hunk check reads that sync commit, not later edits; formatting
   and removed-path checks still read `--ours` (default `HEAD`).
   It only counts a merge whose second parent is upstream: this repo merges its own PRs with merge
   commits, and an ordinary PR merge is not a sync.
   `--merge <ref>` audits any past merge; `--upstream <ref>` overrides what everything is compared
   against, which otherwise means `foundation/main`. An explicit argument is a requirement: a
   `--upstream` that does not resolve exits 2 rather than quietly falling back to the default, so a
   scripted caller cannot mistake "audited against something else" for a pass.

   Exit codes: **0** clean, **1** findings, **2** the audit could not be trusted — an invocation
   that could not be honoured, or a run whose checks were skipped because upstream was unavailable
   or the clone was shallow. "Found nothing" and "could not look" are different answers, and only
   the first is a pass, so the second is never 0.

   **Fetch upstream before running it.** Upstream is never inferred from local history — doing so is
   circular, because this repo merges its own PRs, so "the second parent of the last merge" is
   usually one of our own branches. Without `foundation/main` (or an explicit `--upstream`) the audit
   says so loudly and declines to report a clean bill of health, because a check comparing the tree
   against itself is clean by construction.

   The formatting half needs no merge at all and runs on every PR in CI (`.github/workflows/fork-audit.yml`),
   which is the point: reflow arrives through ordinary PRs, not through syncs.

   One trap, since it cost an hour here: **never fetch upstream shallow.** `git fetch --depth=1
   foundation main` grafts the history, and `git merge-base` then fails outright — which looks like a
   broken audit rather than a broken clone. Repair it by unshallowing **the remote the graft is on**:

   ```bash
   git fetch --unshallow foundation main
   ```

   `git fetch --unshallow origin` is not enough and exits 0 while leaving the clone shallow, because
   origin does not have the foundation-only commits the graft sits on — which is every commit
   upstream has made since the last sync. Verified both ways.

   The audit no longer draws conclusions from that failure. `git merge-base --is-ancestor` exits 1
   for "not an ancestor" and 128 when it cannot answer at all, and those are kept apart — but a 1 is
   only believed when the clone is complete. A shallow clone grafts its boundary into a root, so git
   stops traversing there and returns a confident 1 for a commit that genuinely *is* upstream, even
   when the object is sitting in the local store just behind the boundary. In a shallow clone,
   therefore, only "yes" is evidence; "no" is downgraded to "cannot tell". Anything it cannot answer is audited
   anyway and reported `[UNVERIFIED]`, and a shallow clone is called out by name. A noisy audit of
   something that was not a sync is recoverable; silently skipping a real one is the failure this
   tool exists to prevent.

5. **Re-verify the divergence inventory.** For each entry, confirm it is still present and still
   necessary; upstream may have adopted, moved, or obsoleted it.

6. **Run the checks, on Node 24.** `--verify` covered the typecheck; the linter and the full suite
   still run here. The repo targets Node 24; Node 26 ships a global `localStorage`
   that shadows jsdom's and fails ~12 frontend tests for reasons that have nothing to do with your
   change.

   ```bash
   mise x node@24 -- pnpm lint
   mise x node@24 -- pnpm test
   ```

   Integration tests build worker bundles into `.wrangler/validate/` and a bare `vitest run` will
   happily reuse a stale one. Always go through `pnpm test` or `vp run -F integration-tests test`,
   which rebuild first. A confusing integration failure is a stale bundle until proven otherwise.

   The mirror-image trap: `pnpm test` passes `--cache`, so a package whose inputs have not moved
   replays a recorded pass without running anything. A fork change that breaks an *upstream* test in
   a package we did not touch this time therefore stays invisible until something else invalidates
   that package — which can be several PRs later, by which point it no longer looks like ours. After
   a change that reaches upstream code, run the suite once with `vp run --filter '!cloudflare-os'
   --no-cache test`.

## Divergence inventory

Intentional, reviewed differences from upstream. Keep this current.

### 2027-01-01 run (foundation `f3483298`, no new upstream commits)

Status: open. Upstream had nothing past the last sync, so this run made one tooling fix. `fork:sync` now
adds the `foundation` remote (`https://github.com/cloudflare/cloudflare-os`) when a fresh clone or
container lacks it (`ensureFoundationRemote()` in `scripts/fork/sync-upstream.ts`, Tier 1), so the scheduled
run no longer fails at its first fetch. Future cost removed: a manual remote setup at the start of every
fresh-container sync. No divergence changed; audit, `--verify` (106/106) and the survivor acks were
re-checked and are clean. CI on `main` went red at the 2027 year rollover: `gatekeeper-confluence`'s
`configurator.test.ts` expects date labels without a year ("Oct 20"), which the source drops only in the current
year. The fork-owned `__tests__/fork/pin-clock.ts` pins `Date` to 2026-11-04, imported by one line in the upstream
test (drop both once upstream pins its own clock; other 2026-dated fixtures may need the same). Not retired: `rejectIfConnectionRemoved()` (still unproven dead) and the Microsoft
`testTimeout` (upstream's config unchanged).

### 2026-12-25 sync (foundation `f3483298`, 2 commits from `e6d76b88`)

Status: merged (#105). Upstream range `e6d76b88..f3483298`: `gatekeeper-kit`
connect-completion and preview-callback helpers (#1457: `connect-completion.ts`, `handleOAuthCallback()`,
adopted by pagerduty and gitlab) and disposal of a hook's stored callback after each firing (#1530,
`overseer.ts`).

- **Reconcile set:** `overseer.ts`, `overseer-hooks.test.ts`, `gitlab.ts`, `gatekeeper-kit/{README.md,package.json}`
  auto-merged. Conflicts: `credential-stage.ts` and `pagerduty.ts`.
- **`credential-stage.ts` (Tier 2, undocumented until now):** the fork keeps a per-stage index so concurrent
  reconnect stages coexist; upstream still holds one stage and only narrowed its `kv` parameters to
  `Pick<KvMutable, ...>`. The fork's file is kept whole, since its readers also prune and migrate (`put`/`delete`),
  and upstream's new `connect-completion.ts` has two lines changed to match (`kv: KvMutable` in the stage and
  commit options, import trimmed). Drop all of it if upstream adopts concurrent stages.
- **`pagerduty.ts`:** upstream's `completeOAuthAttempt()`/`commitOAuthReconnect()` are adopted. The `/oauth`
  callback route keeps the fork's hand-written body instead of upstream's `handleOAuthCallback()`, because the
  connect-initiator guard must run before the nonce is consumed and `connect-initiator-enforced.test.ts`
  requires `refuseForeignBrowser()` above a literal `stub.acceptAuthCode(`. The initiator seams (`setCallback`,
  `prepareReconnect`, `initiatorMatches`, `alarm` kill switch) are re-applied unchanged. Revisit if the kit's
  `handleOAuthCallback` gains a pre-consume hook (then delete our block).
- No new `alarm()` handlers, classes, migrations, boundary changes or `reviewedSurvivors` acks.
- **Environment note:** Node 24 via `/opt/node24`, no `mise`. `pnpm lint` stops at `gatekeeper-scheduler`'s
  `typecheck:app` (`Exec format error`); `gatekeeper-kit`'s `connect-form-browser` needs a Chromium build the
  container lacks. `fork:sync --verify` (106/106), kit (35/36 files), pagerduty, gitlab and the
  `overseer-hooks` backend tests pass.

### 2026-12-23 sync (foundation `e6d76b88`, 4 commits from `d66b51e9`)

Status: merged (#104). Upstream range `d66b51e9..e6d76b88`: the configurator UI's
`MultiAutocomplete` control and viewport-aware dropdowns (#1420, `updateViewport(..., visibleTop?)`
in `workshop-shared/src/gatekeeper.ts`) and Slack picker lists loaded once per picker with Workers
Logs enabled (#1229); a gadget's snapshots run in one dynamic worker (#1476, `overseer.ts`); Clef 2
decision model and image classification (#1542, `ai-models.ts`, `workshop-shared/src/api.ts`, pi 1.11.0).
The second run of the day merged the last two into the open sync branch.

- **Second merge (#1476, #1542):** conflicts in `workshop-backend/package.json` (kept our `@e965/xlsx`,
  took pi 1.11.0), `ai-models.ts` imports (upstream's `imageMimeTypeOf` plus our `resolveThinkingLevelMap`
  seam, both kept) and `pnpm-lock.yaml` (took upstream's, re-ran `pnpm install`). `overseer.ts` and `api.ts`
  auto-merged. No new seams, divergences or simplifications.
- **Environment note (second run):** Node 24 via `/opt/node24`; `pdf-renderer` hit the idle watchdog and the
  kill cascaded to `bundled-blueprints` and both frontends (exit 137), and `configurator-ui` needs a Chromium
  build the container lacks. `workshop-backend`, `integration-tests` and `workshop-shared` pass.

- **Reconcile set:** `workshop-shared/src/gatekeeper.ts` and `scripts/release/testdata/golden-manifest.json`,
  both auto-merged with no fork lines in the hunks (the `attestAudience` seam is elsewhere in the file).
- No conflicts, new seams, `alarm()` handlers, classes, migrations, boundary changes or `reviewedSurvivors` acks;
  no inventory entry overlaps the change. No simplification was available this run.
- **Environment note:** Node 22, no `mise`. `pnpm lint` stops at `gatekeeper-scheduler`'s
  `typecheck:app` (`Exec format error`, see the 2026-12-18 entry); `configurator-ui`'s `prefill.test.ts`
  fails here only because Node 22 lacks `URLPattern` (untouched by this sync), and its browser tests
  need a Chromium build the container lacks.

### 2026-12-22 sync (foundation `d66b51e9`, 4 commits from `f224c8cb`)

Status: merged (#103). Upstream range `f224c8cb..d66b51e9`: `SpawnedAgent.stop()`
(#1511, `stopSpawnedAgent()`, `cancelAgent(chatId, {reason})`), capsule titles shown to the title
generators (#1510, `substituteCapsules()`), the full recommended URL in the blueprint connection dialog
(#1519) and Workshop Next fixes (#1514).

- **Reconcile set:** `agent.ts`, `overseer.ts`, `BlueprintLandingPage.test.tsx` (auto-merged). One
  conflict, `overseer.ts` `newChat()`: upstream inlined the title message; the fork's
  `#titlePreparedChat()` helper (also used by `sendChatMessage()`) now takes `capsules` and applies
  `substituteCapsules()` itself, so both paths get #1510's behavior and the call site stays one line.
- No new seams, `alarm()` handlers, classes, migrations or `reviewedSurvivors` acks.
- **Environment note:** this container has Node 22 and no `mise`; checks ran on Node 22.

### 2026-12-18/19 sync (foundation `f224c8cb`, 13 commits from `cbd75364`)

Status: **merged (#102).** Upstream range
`cbd75364..f224c8cb` (`23385a19..cbd75364` merged in #101, see the 2026-12-17 entry): Google
Calendar's primary calendar preselected (#1439), composer dictation (#1435), the Share button
disabled for unkept draft gadgets (#1496), Workshop Next Start Page/Library/Automations rework
(#1480, #1483), a retry for observer checks a deploy cut off (#1412, `isUnansweredDoCall`), share
preflight in the UI (#1484, #1485) and the backend (#1475), Workshop Next inline AI replies (#1500),
delete-chat wording (#1508), gadget icons (#1443) and **gadgets with their own URLs** (#1367:
`urlId`, the `URL_IDS` KV namespace, `openGadget()`, `isUrlId()`).

- **Reconcile set and resolutions (12 conflicts, kernel and frontend):**
  - `overseer.ts`: `open()` takes upstream's `named` parameter, URL-id checks and `gadgetUrlId`
    scoping, and keeps the fork's idle-lease lines. `UseOverseerInterface` is upstream's new
    constructor `(impl, profileId, userId, isOwner, notifyClosed, access, onlyGadget)` with the
    fork's `notifyClosed(reason?: "idle")` and idle watch kept beside upstream's `#listed`; the
    session is still `ownedByClient(...)` wrapped. `UseGadgetClientInterface` passes upstream's
    `joinedAs` to `getGadgetFacet()` with the fork's `clientActivityOf(this)`.
  - **`fork/collaborator-open.ts` follows upstream's open bookkeeping:** the owner's profile is read
    through `retryOnDoReset(() => impl.ownerUserDo().whoami())` and the listing is recorded through
    a fresh `impl.users.get(clientUser.id)` stub (upstream #1412), so the `owner` argument is gone.
  - `useWorkspaceOpen.ts`: upstream's `target` (workspace or linked gadget) and share-key retention,
    with the fork's `observeDoResets()` wrapper around whichever of `openGadget()` /
    `openWorkspace()` opened, plus the heartbeat. `useWorkspaceOpen.test.tsx` fork cases take
    `target: { workspace: ... }`.
  - `GatekeeperModal.tsx`: the fork's owner-ambient block and upstream's resource preview/matching
    are independent and both stay. `api.ts`: `SESSION_IDLE_CLOSE_CODE` and upstream's `isUrlId()`.
    `cloudflare.config.ts`: `URL_IDS` joins `kvPreviewIds` beside the fork's `assetsDirectory`.
    Imports in `agent.ts`, `server.ts`, `user.ts`, `user-storage.ts`, `fixtures.ts` and
    `do-retry.test.ts` are unions of both sides.
- **Boundary.** `reviewedSurvivors`: sixteen acks that no longer matched anything are retired;
  three are added (one each in `GadgetEditor.tsx`, `overseer.ts` and `ChatInterface.tsx`), each upstream's own lines in a
  file the fork holds, flagged only because upstream removed the name elsewhere.
- **Fork seams in upstream tests.** `__tests__/preflight-share.test.ts` (new upstream, #1475) starts
  with `enabledResourceTypeIds: { test: ["any", "doc", "mail"] }` so its resources are on under the
  fork's opt-in policy (one line, as in the integration tests' `enableBoundGatekeeperResources`).
  `overseer.ts`: the `renewOnClientCalls(OverseerClientInterface);` line the merge had dropped is back.
- **Revocation restart no longer strands journaled listing updates (CI red since #99).** The fork's
  input-gate `scheduleRevocationRestart()` shuts the gate before the abort, so the user-DO sends upstream's
  100 ms window lets through cannot land; the pass that tried them had also pushed the overseer's alarm
  30 s out (`#userUpdatesRetryAt`). A revoked collaborator's Outputs kept the gadget for ~30 s until the
  restarted instance's alarm fired, failing `workshop-sharing.test.ts` ("revoking one gadget ...")
  in CI. The restart callback now resets that retry time and re-arms the alarm (+1 s) before the abort.

- **Nothing newly diverged.** No inventory entry overlaps the upstream changes: upstream #1383's
  `preflightShare` is the kernel's own, not a fork port.
- **Environment note.** In this container `pnpm lint` reaches `types:check` and then stops on
  `✗ Failed to spawn process ... Exec format error` for `gatekeeper-scheduler`'s
  `pnpm run typecheck:app` task; `pnpm fork:sync --verify` runs that typecheck and passes, and
  the script run directly passes.

### 2026-12-17 sync (foundation `cbd75364`, 5 commits from `23385a19`)

Status: merged (#101). Upstream range `23385a19..cbd75364`: share preflight, where gatekeepers describe
who can read a resource and the kernel matches recipients (#1383; `Overseer.preflightShare()`,
`share-preflight.ts`, `GatekeeperVendorFilter.vendorIds`), on-demand `renderActionCard` approval
previews (#1462), private (`ownerOnly`) resource warnings in solo workspaces (#1477), the Gemma 4
quick-model default (#1472) and `--silent=passed-only` for the vitest tasks (#1491).

- **Reconcile set (both sides changed):** `gatekeeper-github/src/github.ts`, `gatekeeper-google/src/google.ts`,
  `gatekeeper-linear/src/linear.ts`, `gatekeeper-kit/{README.md,package.json}`, `workshop-backend/src/{ai-models,overseer,sharing,user}.ts`,
  `workshop-shared/src/{api,gatekeeper}.ts`, `workshop-frontend/{package.json,src/ChatInterface.tsx}`,
  `integration-tests` fixtures and tests, `pnpm-lock.yaml`. All auto-merged and keep only their
  recorded fork lines; the one conflict was `integration-tests/__tests__/google-drive-sharing.test.ts`
  (an import line: upstream's `DriveSharing` type import beside the fork's `enableBoundGatekeeperResources`).
- **No new seams.** `preflightShare()` reads the owner's vendor list through `listGatekeeperVendors()`,
  so the fork's opt-in resource model applies unchanged, and it reuses `sharedGrantFields()` (upstream
  made `#sharedGrantFields` public; the fork's `addCollaborator()` policy call still follows it).
  `renderActionCard()` is read-only and rechecks `containsRestrictedData` after the gatekeeper call.
  Neither adds an `alarm()` handler, Durable Object class, migration or `reviewedSurvivors` ack.
- **Checks (Node 24.22, pnpm 12.26):** `pnpm fork:sync --verify` exits 0 (106/106 typechecks, audit clean).

### 2026-12-16 sync (foundation `23385a19`, 9 commits from `57040a45`)

Status: **merged (PR #100).** Upstream range `57040a45..23385a19`: the
private-resource warnings for shared workspaces (#1474, #1442, #1466), a gadget's own reads no longer
open a connection's preview (#1409), `GatekeeperTestHost` `ctx.restore()` and a workerd test host in
`gatekeeper-kit` (#1469, #1454), reader-only Google Calendars (#1417), and dependency bumps.

- **Reconcile set (both sides changed):** `package.json`, `packages/gatekeeper-kit/README.md`,
  `packages/gatekeeper-kit/package.json`, `packages/workshop-backend/package.json`; plus conflicts in
  `GatekeeperModal.tsx`, `ProtectedResourceList.tsx` and `scripts/generate-worker-types.ts`.
- **Retired: the fork's `--package` flag in `generate-worker-types.ts`.** Upstream #1454 takes package
  directory names as positional arguments and regenerates the worker configs itself, which is what the
  flag and the `types:generate` prefix did. The script is upstream's file again (byte-identical);
  `package.json` keeps the fork's `types:generated` script, now `--check gatekeeper-ai-executor`, and
  its `fork:*` scripts. This removes a recurring conflict in a script upstream is actively changing.
- **Kept, re-applied on upstream's shape:** `ProtectedResourceList.tsx` is upstream's Private /
  Other layout (#1442) plus the fork's one `<AlwaysOnNote>` line after it. `GatekeeperModal.tsx` keeps
  the fork's owner-ambient block and adds upstream's `useOverseerConnectWarning` beside it (independent).
  `gatekeeper-kit/README.md`: upstream's `./testing` row (now also lists `seedCredentials` and
  `GatekeeperTestHost`) replaces the fork's shorter one; the three `./fork/*` rows stay.
- **Lockfile:** `pnpm-lock.yaml` is upstream's, regenerated with `pnpm install --lockfile-only`; the
  fork's earlier copy began with a pnpm tool-environment document upstream does not carry, which is gone.
- **jose:** `workshop-backend` takes upstream's `^6.3.1`; the fork's `access.ts` verifier (Tier 1,
  `packages/observability`) is untouched by it.

### 2026-12-15 sync (foundation `57040a45`, 53 commits from `2b51c198`)

Status: **merged (PR #99); see the 2026-12-16 sync above for what followed.** This replaces the four
"blocked, not merged" entries of 2026-12-10..12-15, which recorded eight decisions; they are taken as
below. Every choice was made by the sync agent in the maintainer's absence, with the smaller diff
preferred; each is reversible and is listed so it can be redirected. Upstream has moved three
commits past this tip (`bb3a6468`: #1417, #1460, #1456), left for the next sync.

- **Checks (Node 24, pnpm 12.26.0; no `mise` in the container).** `pnpm fork:sync --verify` exits 0
  (106/106 typechecks, merge audit clean); `lint:check`, `types:scripts`, `configs:check` pass and
  the release builds (25 workers); the uncached suites pass except one test that fails the same way on upstream
  (below). Nothing was skipped. `PendingChangesTray.browser.test.tsx > keeps the connection name
  readable beside its preview link` fails identically on a pristine `foundation/main` (179.4375 vs
  173.34375, a layout assertion under this container's Chromium and fonts). The browser tests need
  `chromium_headless_shell-1255`, which the container lacks, so they ran against build 1243 through
  a temporary symlink.
- **Approval model (kernel, decision 1).** Upstream's branch-list apply path (#1160, #1393, #1401)
  replaces `applyPendingAction()`'s single chokepoint with `applyPendingAction()` (creation) and
  `applyActionList()` (everything else, manual or automatic). The fork's revocation fence
  (`assertNoRevocationPending()`) is now the first line of both, and the apply-time
  `ActionApplyContextImpl` is the third argument to `applyAction()` in `applyActionList()`'s
  one-at-a-time branch. **Known gap:** a gatekeeper that has adopted branches is applied through
  `applyActions()` (`#applyRun`), which carries no `ActionApplyContext`. Only vendors in
  `AUDIENCE_VENDORS` (messaging, execution, memory) may use that context, and none of them
  implements `applyActions()` yet (Google Tasks, the first upstream user, is not one). Thread it
  before one does.
- **Approval-turn continuation (retired in part).** Upstream now resumes an agent durably from
  `#recordApproval()`, for manual and automatic approvals, so the fork's client-side
  `#maybeResumeAfterActionDecision`, `#resumeAfterDrain`, `#resumeSuspendedAgent` and the
  drain-and-resume wrapper around the auto-approval drain are deleted; the fork's summary text and waiter scoping live
  in `resumeAgentAfterDecision()` and `approvalWaiters()`. Kept, now in `#recordApproval()` so a
  manual approval, a drain and a rule's apply all reach it: an approval by a non-agent caller
  (user, gadget, OpenAPI) fans out to the chats whose current turn waits on the action. **Dropped:**
  the waiter stability recheck around the profile fetch, and two `resume-suspended-agent.test.ts`
  cases that pinned the removed client-side path ("approves the action and reports the reason",
  "posts nothing when another turn started"). Upstream's resume posts "The agent could not be
  resumed: ..." on a failed model lookup; no test here pins that yet. **Regression found and fixed
  by the sync's tests:** upstream's `#autoApply` marks a rule-applied action as awaited, so the
  fork's mid-run snapshot in `consumeCapturedActions()` took it as a person's approval and caused an
  extra model request (upstream's `durable-decision-resume` property test caught it); the snapshot
  now skips `autoApproved` actions.
  **Cross-caller waits (found by Codex's review of #99):** `#decisionWait()` counted only actions
  whose caller was an agent, so the fan-out above found no wait for a user/OpenAPI-caller action and
  discarded the suspended execution instead of resuming it. The one fork condition there now also
  counts an action referenced by an agent-authored card; `__tests__/drain-resume.test.ts` asserts
  the execution record survives.
- **Open path (kernel, decision 2).** `open()` is upstream's `SharingOpen.track()` body with the
  fork's lines re-applied inside it: the idle lease (`assertLive()`, `addNotifier()`,
  `clientActivity()`), `wrapUserDo()` on the user stubs, the sharing-prohibited gate, the last
  handoff guards, `openCollaboratorBookkeeping()` in place of upstream's inline listing block (whose
  content is unchanged upstream, so `fork/collaborator-open.ts` still matches), and `ownedByClient()`
  on every returned interface. `getGadget()`/`getGadgetSnapshot()` keep `ownedByClient()` inside
  `track()`. `ensureObserver()` takes upstream's optional `open` and calls `open?.scoped(scope)`
  before the fork's accountless-admission record.
- **Connection removal (product, decision 3).** Upstream's trash control ("Delete connection")
  stays the only Delete; `RemoveConnectionRow` still wraps its confirmation. The fork's inline
  binding-name editor in `Connections.tsx` is dropped: upstream edits bindings in `GatekeeperModal`
  (#1362). Backend: `removeConnection()` in `fork/connection-removal.ts` now takes and forwards
  upstream's `resolvedBy`, and `GatekeeperClientImpl.remove()` calls it after upstream's
  already-removed no-op and chats-using check.
- **`connectionRestartRecovery.ts` retired (decision 4).** Upstream #1364 handles the restart with
  `deferToReplacementSession`, covered by upstream's `useComposerResources.test.tsx`. The module, its
  test, five composer fork cases and one `GatekeeperModal` fork case are deleted;
  `useComposerResources.ts` is upstream's file plus the fork's URL-occurrence tracking.
- **`newChat` (decision 5).** One signature: `newChat(initialMessage, modelId, mode, options?,
  effort?, prompt?, hasSpeech?)`, upstream's `mode` required and in upstream's position, the fork's
  seeds as trailing optionals. Every caller changed (`ChatInterface`, `routes/index.tsx`, voice
  launch). `OverseerImpl.newChat()` validates `mode`, then the fork's effort and prompt.
- **`creationSpec` required (decision 6).** Upstream's type is adopted (`GatekeeperRecord`).
  `initializing` and `ownerOnly` stay as fork fields beside it; the fork's legacy-connection
  tolerance in the readiness check is now unreachable for new records and harmless for old ones.
- **Access audiences (kernel, security read, decision 7).** The fork's verifier lives in
  `packages/observability/src/access.ts` (Tier 1), so upstream's #1413 change is carried there, not
  in `workshop-backend/src/access.ts` (still a re-export). `CF_ACCESS_AUD` is split on commas,
  trimmed and emptied of blanks, and passed to `jose` as an array; the pinned `RS256` list is kept.
  A value with no entry left (`","`) becomes `[]`, which `jose` rejects, so a malformed setting fails
  closed rather than open. Read as an auth check: the issuer, algorithm and signature checks are
  unchanged and only the accepted audiences widen, to those the admin lists.
- **OpenAPI tooling (decision 8): not retired.** Upstream's #1246 (provider calls through generated
  types) did not conflict with the fork's publisher, and the 2026-09-12 and 2026-09-22 entries still
  hold; whether the fork's publisher is now redundant is untested here and stays open below.
- **Smaller resolutions.** `sharing.ts`: upstream's `redeemShareKey()` reasons (`unknown`, `revoked`,
  `unshareable`) with the fork's re-resolve after the profile RPC, returning the same reasons.
  `worktree-session.ts`, `grep.ts`: upstream's bodies with the prompt-file blindfold line re-applied.
  `admin-config.ts`: upstream's `adminConnectionEnabled()` kept; `unresolvedResourceRestrictions()`
  is not (the fork's opt-in model has no `disabledResources`). `admin-settings.ts`:
  `AdminApiImpl(ctx, env, adminUserId, caller, inferenceAdmin?)`, upstream's caller object with the
  fork's inference service last. `cloudflare.config.ts`: `v4` VoiceSession and
  `v4-upstream-admin-audit` kept, upstream's `v5` FeedbackReports appended (never renumber an applied
  tag). `GadgetUseView`'s `connectionLost` prop is optional so upstream's new test stays unchanged.
  Gatekeepers: upstream's connect-handshake kit with the fork's connect initiator as `initiator`
  metadata (github, pagerduty, microsoft); gitlab keeps `minAccessLevel` inside upstream's `fenced()`.
- **Boundary.** `fork-boundary.json`: the two `connectionRestartRecovery` entries are removed, three
  reasons are reworded, the `GadgetUIProps` survivor ack no longer matched and is dropped, and eleven
  fork-added files the dry-run listed as undeclared are now declared (`mise.toml`, the idle-lease
  note, the shared approval queue and its test, five backend/frontend regression tests).
- **`api-cli` omitted command.** Upstream's `emit.test.ts` now asserts that `Overseer` leaves no method
  out of the CLI, while the fork omits `getAmbientGatekeeper` (it would outrank `get-gatekeeper-by-id`
  in `search`, which upstream's `run.test.ts` also pins). `FORK_OMITTED_COMMANDS` is exported from
  `generator/emit.ts` and the assertion expects it: three lines in an upstream test, one in `emit.ts`.
  Dropping the omission instead fails the `search` test, so both stay until upstream names the
  fork's method itself.
- **Alarm kill switch.** Upstream's new `FeedbackReportsDurableObject.alarm()` calls
  `haltIfAlarmsDisabled()` first (one line plus its import), and `docs/alarm-audit.md` has a row for
  it; `scripts/fork/alarm-guard-coverage.test.ts` fails the sync otherwise.
- **Facet proxy and `adoptsBranches()` (regression found by the integration suite).** Upstream's
  `adoptsBranches()` decides whether a gatekeeper has adopted branches by awaiting
  `facet.applyActions` and treating a TypeError "does not implement the method" as no. The fork's
  `abortFacetOnReset()` proxy (`do-retry.ts`) wrapped every property of the facet in a call wrapper,
  so that await resolved to the wrapper and every gatekeeper looked to implement `applyActions()`:
  legacy gatekeepers were handed lists they could not take, and writes never applied (a dozen
  integration tests timed out waiting for them). The wrapper now carries a `then` that reads the
  property from the stub (and reports its rejection to the reset observer, as a call's is), so an
  awaited read behaves as it does on a bare stub. Any new kernel code
  that awaits a facet property depends on this; `__tests__/workshop-apply-actions.test.ts` in
  `integration-tests` pins it (a unit test cannot, since it needs a real facet stub).
- **Possibly dead, not removed:** `rejectIfConnectionRemoved()` and its helpers in
  `fork/connection-removal.ts`. Upstream's `removeGatekeeper()` now rejects a removed connection's
  pending actions itself, so a pending action on a removed connection should not exist; the call in
  `rejectAction()` is kept until that is shown (`knitli-removed-connection-reject.test.ts` was
  rewritten around upstream's behavior and no longer reaches it).
- **pi 1.10 renamed catalog models** (`glm-5.3-flash` and `glm-5.2` to `glm-5.3`, `deepseek-v4-pro-0813`
  to `deepseek-v4.1-flash-1017`); the model ids in `knitli-reasoning-levels`, `knitli-turn-start`,
  `knitli-chat-effort` and `knitli-chat-prompt` follow, and the reasoning maps are unchanged.
- **Upstream tests edited (one line each, `fork:` comment):** `branch-identity.test.ts` (a stored
  connection with a `creationSpec` for the session it opens), `admin-owner-grants.test.ts` (the
  stubbed sharing manager answers `getEffectiveAccess`), `attachment-worktrees.test.ts` and
  `worktree-replica.test.ts` (the `mode` argument; a `creationSpec`), `access.test.ts` (RS256 tokens,
  since the verifier pins RS256), `ChatInterface.actions.test.tsx` (an API override keeps two methods
  the fork's chat code calls), `emit.test.ts` (above).
- **Test harness drift fixed in fork-owned files:** `useServerConfig`/`useRefreshServerConfig` in the
  `GatekeeperModal` module mock, `subscribeToActions` on two `Connections` overseer fakes, the new
  required `superAdmin` field in four admin fixtures, and `KitTestSessionTarget` passing the fixture's
  extra hook factories to `TestSessionTarget`.

### 2026-12-03 sync (foundation `6172879f`, 46 commits from `2ca27fb0`): draft, blocked

Status: **draft.** This run merged the remaining upstream commits (`3d98b7ae..a77c93b2`, 14) into the earlier run's branch, `sync/foundation-2026-11-25`, so PR #95 carries the whole range. `pnpm fork:sync --verify` exits 0 (typecheck 105/105, merge audit clean, no survivors). `pnpm lint` passes on Node 24. The workshop-backend unit suite had 7 failing cases in 3 files before this run's fixes; one is still open (Open 1). Four integration files crash on `origin/main` as well (Open 2). Entries below not touched by this merge were not re-verified; the next run should.

- **2026-12-04 update:** upstream moved on by five commits (`a77c93b2..6172879f`: the Google Doc,
  Sheets/Slides and Drive previews, the Drive "allow access" fix, and dependency bumps), so PR #95
  now carries the range to `6172879f`. Decisions taken for them:
  - `GadgetEditor.tsx`: upstream's `ClosedPreviewsMenu` is taken at the desktop spot, and the fork's
    `ConnectionChip` is kept at every spot. The chip carries the fork's connection-pause control
    (`useConnectionPaused`, `resumeConnection`), which upstream's `ReconnectingChip` does not have, so
    replacing it would drop a feature. Upstream's `ReconnectingChip` import is not added. Resolved
    2026-12-05 after the earlier "adopt upstream's chip" recommendation was found to be wrong.
  - `scripts/build-gatekeeper-configurator.test.ts`: the fork's import test kept, upstream's renamed
    header taken.
  - `fork-boundary.json`: a reviewed survivor ack for `GadgetUIProps` in `GadgetUI.tsx`. The
    detector flagged upstream's removal of one indexed use (`GadgetUIProps['gadget']`), not the
    interface, which both trees keep.
  - `pnpm fork:sync --verify` exits 0 after those; `pnpm lint` passes on Node 24.

- **Retired (upstream does the same, or the path no longer runs):**
  - Loop-limit fork cases for collaborator listing refresh. `refreshAffectedCollaboratorListings()` now journals its updates and the send path delivers them; the listing-push and deletion cases exercise the same restart path. The blueprint-propagation case went too: its storage write has no stub a test can reach, and the deletion case goes through the same wrapped user stub.
  - The `waited.length` count in `knitli-removed-connection-reject.test.ts`. `rejectAction()` writes the chat, and upstream's chat write queues its own background work, so a count cannot show a drain. The facet check, which a drain for the removed connection would break, remains.
  - `assets` in the integration harness's `WORKER_CONFIG` schema. It clashed with the `Assets` type in the harness library. The runtime `delete config.assets` stays.
- **Kept, re-applied on upstream's shape:**
  - Gated share-link revocation now covers upstream's new `changeDefaultShareLink()` (`overseer.ts`). A refused change throws inside the sharing manager's transaction, with nothing revoked, so it calls `finishRevocationWithoutEffect()` and owes no restart.
  - `revokeShareLink()` keeps the fork's `assertCanRevokeShareLink()` pre-check ahead of `beginRevocation()`, so a refusal does not restart sessions. `sharing.ts` takes upstream's body.
  - The facet is minted per call: `getUiBundle()` and `connectToGadget()` use `await this.#facet()`, not upstream's held `this.facet`, since a reset aborts a held stub.
  - `workshop-frontend-experimental`: `readSheet` entries in `chat/toolCalls.ts`; `promptPresets` and `voice` in `gallery/adminPreview.ts` (the fork's admin settings fields).
  - `scripts/preview/staging-config.ts`: the fork's standalone-gatekeeper filter with upstream's Flagship binding (`flagshipAppId` in the context and in `generatePreviewConfigs()`).
  - `__tests__/loop-limit-restart.test.ts` is byte-identical to upstream again. Its fork cases live in `__tests__/knitli-loop-limit-restart.test.ts`, a fork-owned file listed in `fork-boundary.json`. Upstream's file passes 7/7 against the merged code, so the fork's `whoami` expectation was a fixture artifact and is gone.
  - `pnpm-lock.yaml` is upstream's lockfile regenerated from the merged manifests (`pnpm install --lockfile-only`).
  - Generated `worker-configuration.d.ts` files take upstream's header; fork bindings already in them are kept.
- **Commit grouping (2026-12-06):** the sync commit mixes kernel, UI and gatekeeper changes. That was accepted for PR #95 because the branch already has pushed commits. For future syncs, put kernel changes (`workshop-backend`, `workshop-shared`) in their own commit group, ahead of the UI and gatekeeper commits, as `AGENTS.md` asks.
- **Open (decisions needed; these keep the PR a draft):**
  1. **Collaborator bookkeeping (full conversion, 2026-12-06).** Upstream's open callback now calls the fork's
     `runAuthorizedCollaboratorBookkeeping` (`src/collaborator-bookkeeping.ts`, Tier 1), with the chat-baseline
     and seeding logic kept as its record and sync steps. Authority is rechecked around the owner lookup and
     the listing write. After a write, a changed role is queued through the User DO's journal (upstream's
     late-role path), and a direct reconcile covers an ambiguous write. Deliberate divergence from upstream:
     outputs are not synced once access has changed (upstream resyncs regardless). Pinned by
     `__tests__/authorized-collaborator-bookkeeping.test.ts`, which drives the real open path.
  2. **Integration: four files crash** (`open-gadget-rpc`, `openapi-publisher-auth`, `user-directory-rpc`, `voice-session-rpc`, "Worker exited unexpectedly during started state"). The same four crash on `origin/main` (`fe71d43`, built and run in a worktree), where `knitli-session-lease` also crashes; this branch passes it. The crash is pre-existing and not caused by this merge. The workerd logs show `idle session lease expired` and `Too many enabled resources for gatekeeper vendor`; the cause is not diagnosed.

### 2026-11-11 stage-2 sync: upstream's observer model, and what it retired in the fork

Upstream `b0ef1d1..foundation/main` (see Open questions for the decision and the staging). The
fork adopts upstream's session-holder, per-gadget access and subresource observer model wholesale;
the seams below were re-applied or retired on top of it.

- **Re-applied on the new model:**
  - *Audience attestation* (`fork/workspace-audience.ts`): reads `getEffectiveAccess().role` and
    `listObserverRequirements("workspace")`. A workspace-grant admission claims `admittedAs: "build"`
    (`beginAdmission` at the top of `ensureObserver`); a gadget ("use") admission claims nothing and
    never writes the marker. `recordAccountlessAdmission()` persists the record upstream no longer
    writes when no account-requiring connection is in scope, so a Messaging-only workspace still
    attests its build collaborators. Pinned by `knitli-workspace-audience.test.ts`.
  - *Revocation gate*: unchanged in shape, and `runRevocationCleanup()` now also passes the unawaited
    cleanup to `ctx.waitUntil()` (`keepAlive`), as upstream's paths do, so upstream's
    `observer-scope-restart` ordering test passes unmodified. `removeCollaborator`/`revokeShareLink` still run
    `runRevocationCleanup` with the gate, now passing upstream's restart reasons and the new
    `gadgetId` argument; the `ownerInvitesOnly` latch reuses the already-started listing refresh.
  - *Loop-limit restart*: `restartIfLoopLimited` moved into `deliverUserUpdates()`'s catch and the
    Outputs-refresh loop, where upstream now does the user-object calls (journaled, alarm-delivered).
- **Retired for upstream's version:** `SessionKind`/`joinSession(kind)` (the unread `owner` count
  went with it; `SessionHolder` instead), `KeyedAsyncSequencer` and per-profile admission
  serialization (upstream #1001 shares one observer id across concurrent admissions, and its
  `observer-verification-failure` test replaces ours), the gated workspace-deletion path
  (`deleteSelf` is upstream's tombstone plus journaled user updates; `scheduleRevocationRestart(false)`
  has no caller now), `#useScopeGatekeeperIds`, and the fork's "role above your own" share check
  (`#requireCanShare`). The window the deletion path leaves, between the tombstone and the restart,
  is fenced by two fork lines instead of the gate: `isRevocationPaused()` is also true while
  `storage.deleting` is set (observations, action and hook readiness, sharing expansion and open
  handoffs already check it), and `applyPendingAction()` calls `assertNoRevocationPending()` first,
  so approval, manual or automatic, cannot reach the world from a retained capability. Pinned by
  `knitli-deletion-fence.test.ts`.
- **Readiness gate no longer refuses legacy connections:** `assertGatekeeperObserverReadiness()` ended
  with a vendor lookup (upstream's former observer-vendor helper), which throws for a connection with no `creationSpec`; upstream's new
  property test (`durable-decision-resume`) stages writes through such a record in an owner-only
  workspace. The throw is gone from the gate; admission still refuses a legacy connection for
  collaborators (`#inScopeGatekeepers`).
- **Kept as a divergence:** DO migration tag. Upstream's `v4` is `AdminAuditDurableObject`, which
  collides with our applied `v4` `VoiceSession`; it is appended as `v4-upstream-admin-audit` in
  `workshop-backend/cloudflare.config.ts` (and the golden manifest). Never renumber an applied tag.
- **Dropped, deferred (see `plans/fork-ports.md`):** the fork's ~890-line hardening of the
  workspace-docs blueprint's `htmlToMarkdown` (hidden content, `display:none`, implicit closure,
  textarea): upstream #884 replaced `markdown.ts` and has no equivalent; the git read path's
  over-budget-blob refusal (upstream streams large files now); the fork's connection re-bind in
  `Connections.tsx` (`bindCreatedConnection`), superseded by upstream #1018, so the entry
  "A new connection survives the restart its creation triggers" now covers the composer only and
  `Connections.fork.test.tsx` / `GatekeeperModal.fork.test.tsx` carry the retired expectations.
- **Bounded agent grep: retired 2026-11-25.** Upstream #1230 bounds the scan itself, by output
  characters, so the fork's `maxMatches` is gone; see the 2026-11-25 sync entry under Open
  questions.
- **Adopted 2026-11-26, except for spreadsheets:** the composer uploads through upstream's
  streamed `uploadBlob`; only a spreadsheet still goes up whole (`uploadChatAttachment`). See the
  2026-11-26 entry under Open questions.

### Web Push channel

- **Where:** `packages/workshop-backend/src/fork/web-push.ts` (Tier 1) and its regression test
  `__tests__/knitli-web-push.test.ts`. The WebCrypto parts (RFC 8291 encryption, VAPID signing,
  endpoint allowlist) live in `packages/gatekeeper-kit/src/fork/web-push.ts` (Tier 1), moved there from
  workshop-backend so other fork packages can reuse them; their tests moved with them to
  `packages/gatekeeper-kit/__tests__/knitli-web-push.test.ts` (and the RFC vector to
  `__tests__/workerd/knitli-web-push.test.ts`). Upstream-file seams: `UserDurableObject` in `user.ts` (three
  thin RPC methods and one `deliverWebPush()` call in `publishNotification()`), `server.ts`
  (forwarders), `storage-schema/user-storage.ts` (`webPushSubscriptions` singleton),
  `workshop-shared/src/api.ts` (`WebPushSubscriptionInfo` and three `AuthenticatedApi` methods),
  `env.d.ts` (`WEB_PUSH_VAPID_PRIVATE_KEY`) and `scripts/run-dev-server.ts` (dev passthrough).
- **What:** A browser channel (RFC 8030/8291/8292, Declarative Web Push payloads) beside the
  platform notification service in `docs/notifications.md`. It runs in the same post-acknowledgement
  fallback: a notification a visible tab shows is never pushed, then Web Push goes to each
  subscribed browser before the platform delivery. Ported from michielappelman/cloudflare-os
  (eb10ad76, 5c92f7a0); that fork's own events in `overseer.ts` and its `useReportInView` presence
  report are deliberately not ported, as upstream already emits the events and tracks presence.
- **Why:** Browsers and installed web apps get push with no Cloudflare-operated service or APNs.
- **Decisions:** the VAPID identity is one deployment secret, `WEB_PUSH_VAPID_PRIVATE_KEY` (a P-256
  private JWK as JSON; the public key is derived from it), injected by the deploy service like
  `CFOS_INSTALL_PRIVATE_KEY` and never stored in `AdminConfig` or KV. Unset (or without
  `PUBLIC_BASE_URL`), the channel is off: `getWebPushPublicKey()` returns null, subscribing is
  refused and delivery is a no-op. Endpoints must be https on an allowlisted push-service host,
  and sends use `redirect: "manual"`. At most 10 subscriptions per user (a new device displaces the oldest); sends time out after
  10 s and run beside the platform delivery; 404/410 prunes one.
  Payloads are fixed templates plus the chat title bounded to 96 characters, encrypted to the
  device.
- **UI:** `packages/workshop-frontend/src/features/notifications/webPush/` (settings switch,
  subscription hook and sync), Tier 1, and `public/sw.js`, Tier 2 since upstream #812 (03cf8766)
  added its own `sw.js` for desktop notifications. The web app manifest is upstream's
  (`public/manifest.webmanifest`, adopted in the 2026-10-21 sync; our own is retired). The
  worker has no `fetch` handler, so the WebSocket and sign-in redirects are never intercepted. It
  does two jobs that must survive a sync, as the worker holds no credentials and outlives the page:
  its `pushsubscriptionchange` handler wakes open pages with a `push-subscription-changed` message,
  and its `release-push-subscription` message handler unsubscribes the browser at sign-out.
  The subscription is per browser, not per account, so the hook records the owning user in
  `localStorage`. `WebPushSync` (mounted in `AuthContext.tsx`) runs at app start, on every focus and
  on that worker message, and retries with backoff on failure: it drops a subscription that is not
  the signed-in user's, re-registers the user's own (healing a refreshed endpoint), and replaces one
  made with a rotated VAPID key. Sign-out releases whatever the browser holds: it messages `sw.js`
  synchronously first, because the Cloudflare Access sign-out navigates away at once and only the
  worker survives that, and with no controlling worker (Safari's declarative push) logout waits,
  bounded, for the page's own cleanup. One user per browser is assumed: the auth token is shared by
  every tab through `localStorage`, so tabs signed in as different users are unsupported and not
  guarded against. Upstream seams: the Notifications section in
  `SettingsPage.tsx`, and the logout wrapper and `<WebPushSync />` in `AuthContext.tsx`. `sw.js` is
  served from the router's static assets at the origin root, which gives the worker scope `/`; no
  router change.
- **Known limits:** a browser that refreshes its subscription while no Workshop tab is open is not
  re-registered until the app is next opened (the worker holds no credentials to call the
  authenticated API, and adding a worker-capable registration path would be new kernel surface);
  until then the old endpoint is pruned when its push service reports it gone. A refresh while a tab
  is open is picked up at once, and the entry it replaces is removed so it does not count against
  the 10-device limit.
- **At sync:** Tier 2 for the seams only; if upstream reshapes `publishNotification()`, keep the
  single `deliverWebPush()` call after the acknowledgement check and before the platform delivery.
  `sw.js`: merged with upstream's notification worker in the 2026-10-27 sync into one file that
  keeps both jobs above (the `pushsubscriptionchange` wake and the sign-out release) and still has no
  `fetch` handler.

- **Coexists with upstream's browser push (2026-10-27 sync, upstream #812):** upstream now offers
  its own "Browser notifications" switch (`features/notifications/NotificationSettings.tsx`,
  `BrowserPushBridge`), which registers the browser with the Cloudflare-operated notification
  service through `registerNotificationDevice` and appears only when `NOTIFICATION_WEB_PUSH_PUBLIC_KEY`
  is set. Ours does not need that service, so it stays. The two are meant to be mutually exclusive
  per deployment: a deployment with the platform service configures upstream's, a self-hosted one
  configures `WEB_PUSH_VAPID_PRIVATE_KEY`. A browser holds one push subscription per service-worker
  registration and key, so enabling both on one deployment would have them replace each other's.
  `SettingsPage.tsx` renders upstream's switch and then ours; ours says "not enabled on this
  deployment" when unconfigured, which is a duplicate row to tidy if upstream's is shown. `sw.js`
  is now upstream's worker plus ours: its push handler accepts upstream's `{title, body, path, tag}`
  and our Declarative `{notification}` payloads, notification clicks use upstream's `path` +
  `cloudflare-os:open-notification` message, and the `release-push-subscription` and
  `pushsubscriptionchange` handlers (and `skipWaiting`/`claim`) are ours. Drop our channel if
  upstream's service gains a self-hosted mode. Decided (2026-10-28, maintainer): the fork's channel is the default; upstream's
  switch stays in place for deployments that configure the platform service instead.

### Spreadsheet attachments

- **Where:** `packages/workshop-backend/src/fork/workbook-*.ts`, `chat-attachment-workbook.ts`,
  `workbook-parser-runtime.ts` and `workbook-binding.d.ts` (Tier 1), the bundling step
  `scripts/fork/build-workbook-runtime.ts`, the `knitli-workbook-*.test.ts` regression tests, and
  `docs/spreadsheet-attachments.md`. Upstream-file seams: `overseer.ts` (`uploadChatAttachment`
  routes spreadsheets to `stageWorkbookUpload()`; `canonicalizeChatAttachmentRefs` adds
  `workbookRefFields()`; three `dropWorkbook()` calls where an attachment is deleted; the
  `attachment` case of `getEnvForAgent()` and the `workbook` case of `startGatekeeperSession()`
  with its loopback target; two `AgentHooks` methods; one `deriveWorkbookBindings()` line in each
  of `chatScopeNames()` and the naming chokepoint), `agent.ts` (the `attachment` binding case in
  `describeBinding`, the `readSheet` tool and its removal when no workbook is bound, the replay
  text, the `readSheet` replay case, the spawned-tool filter), `agent-compaction.ts` (the
  `foldWorkbookBindings()` call and request-name set, saved as `requestedNames` on the checkpoint and
  backfilled for old ones in `getActiveChatCompaction()` by `fork/workbook-checkpoint.ts`), `storage-schema/overseer-storage.ts` (the
  `attachment` `ChatBindingEntry` and one spread of `workbookCollections`),
  `workshop-shared/src/api.ts` (`ChatAttachmentRef.convertedFrom`, the `readSheet` `AiToolCall`),
  `scripts/build-browser-runtime.ts` (one import), `package.json`, `.gitignore`.
- **What:** Spreadsheets attached in chat are parsed in a sandboxed dynamic worker into a budgeted
  summary (the attachment) and row pages (separate storage), read through `readSheet` and an
  `env.<name>` binding. See `docs/spreadsheet-attachments.md`. Ported from
  twinprime19/cloudflare-os (8874b77b, fa3c158a, b19af8e2, 321aa306, 2daa9653, 2c8eec3e, 5ed1dc79).
- **Why:** Models cannot work from a flattened workbook (hundreds of thousands of tokens, dates
  as serial numbers); the rows are data to compute over, not prompt.
- **Decisions:** the parser is `@e965/xlsx` 0.20.3 from the public npm registry (byte-identical to
  SheetJS's CDN 0.20.3), not the fork's CDN tarball, so no registry-policy exception is needed.
  Beyond the fork: an archive-entry ceiling, an untrusted-data notice on every text the model
  reads, and a fork-owned storage shape (an index collection beside upstream's attachment record,
  which is unchanged) in place of the fork's extra fields on the record. The fork's mailbox
  import, 10 MiB document conversion and 1.75 MiB attachment cap are separate features and are not
  part of this port; the UI (picker, tray) is a follow-up.
- **At sync:** Tier 2 for the seams only. If upstream moves attachment storage or the chat binding
  map, keep the three `dropWorkbook()` sites and the `attachment` binding case in step.

### Deployment-admin connector frames

- **Where:** `packages/workshop-backend/src/fork/admin-gatekeeper-apps.ts` and `packages/workshop-frontend/src/features/admin/gatekeeper-apps/`.
- **What:** Deployment admins can open connector-owned frames without creating or selecting a provider account. Shared/backend/frontend upstream files only carry the optional seam and host wiring; controllers and regressions are fork-owned.
- **Why:** Connector publication is deployment administration, independent of a person’s OAuth account.

### Revocation restart holds the DO input gate

- **Where:** `OverseerImpl.scheduleRevocationRestart()` in `packages/workshop-backend/src/overseer.ts`
- **Introduced:** `a811be9`
- **What:** Upstream syncs storage, waits 100 ms, then `ctx.abort()`s. We additionally wrap the
  restart in `ctx.blockConcurrencyWhile()` (except on the workspace-deletion path, which already owns
  the gate) so no call arriving through an already-issued broad capability can run between the
  revocation landing in storage and the abort. `removeCollaborator()`/`revokeShareLink()` also arm
  the restart *before* the cross-DO cleanup rather than after it, via `runRevocationCleanup()`,
  which is what shrinks that window to nothing.
- **2026-11-03 sync:** the restart now delegates to upstream's `scheduleAccessRestart()` (sync,
  100 ms delay, abort) instead of copying its body; the fork adds only `blockConcurrencyWhile`
  around it, and the call must stay inside that callback (its storage flush needs an input event,
  so calling it before the gate closes deadlocks). Upstream's `observer-ledger` tests stub
  `scheduleAccessRestart` to count restarts, which the copied body bypassed; the one assertion
  that counted right after the read now uses `vi.waitFor`, as the callback runs a tick later.
- **Why:** Authorization is only checked at `open()`, so a collaborator whose access was just revoked
  keeps a usable session for the length of that window. Our
  `severs retained collaborator writes and preserves owner state across revocation restart` test
  covers it; removing the gate fails 14 tests.
- **Known cost:** Holding the gate through the abort strands calls that are queued behind it, and
  the cross-DO cleanup is deliberately left unfinished: its replies are inputs, so with the gate shut
  they cannot land. `tearDownLostObservers()` and `refreshAffectedCollaboratorListings()` are
  best-effort by construction and the abort would discard the remainder anyway, so
  `runRevocationCleanup()` dispatches both, arms the restart, and drops the replies. The 100 ms delay
  upstream relies on is preserved.
- **Was mistaken for an upstream/fork test conflict.** Until `2026-08-29` this made upstream's
  `workshop-sharing.test.ts` revocation tests (`grants and revokes a use-only collaborator`,
  `revokes every key and recipient of one share link`) fail, and it was recorded here as a genuine
  tension between their tests and ours. It was not: `runRevocationCleanup()` still *awaited* the
  replies after arming the gate, so the two revocation RPCs deadlocked behind their own gate until
  the abort and rejected with the abort reason — a revocation that had in fact succeeded reported as
  a failure to the owner who asked for it. Dropping the await fixes it with no change to the gate.
  Worth remembering when the next upstream test fails after a fork change: check for our own bug
  before writing down a divergence.
- **Upstream #523's `ownerInvitesOnly` latch joins the gated path (2026-09-22 sync).**
  `authorizeObservation` severs link-joined sessions when the latch first sets; upstream does it
  via the ungated `scheduleAccessRestart()`, the fork routes it through `runRevocationCleanup()`
  like every other revocation (reason threaded through a new optional parameter). The latch
  itself is adopted wholesale — it complements the owner-only tier (owner-added collaborators
  keep access) rather than replacing it.

### `ApprovalQueue.attestAudience()` and `applyAction`'s context

- **Where:** optional `ApprovalQueue.attestAudience()`, `ActionApplyContext`, `WorkspaceAudience`
  and an optional third `applyAction()` parameter in `packages/workshop-shared/src/gatekeeper.ts`;
  policy in `packages/workshop-backend/src/fork/workspace-audience.ts`; seams in
  `packages/workshop-backend/src/overseer.ts` -- a four-line method on `ApprovalQueueImpl`, one
  extra argument at `applyPendingAction()` (the single chokepoint for manual and auto approval),
  an optional `ObserverRecord.admittedAs` field written by `ensureObserver`'s two persist lines
  from a `beginAdmission()` call at the top of `#ensureObserverUnserialized`, one
  `forgetBuildAdmission()` call in `#enforceExcludeObservers`' out-of-scope branch, and one
  `forgetContractedAdmissions()` call at the top of `tearDownLostObservers()`.
- **What:** A gatekeeper holding an approval queue can ask who could already see everything the
  workspace has observed: its id, the owner's profile id, the build collaborators the overseer has
  admitted, and the `containsRestrictedData` / `ownerInvitesOnly` / `sharingProhibited` latches. A
  collaborator counts only while their effective role in the sharing graph is `build`, their
  persisted `ObserverRecord` was last written by an admission at `build` (`admittedAs`), and it
  holds an account choice for every current build-scope connection. So a use admission upgraded to
  build, an admission predating a new connection, or a record written before `admittedAs` existed
  is left out until the next build open re-verifies it. The same answer is available while an
  action is applied, through `applyAction()`'s `context`, since no queue exists then. Attestation
  is refused while a revocation is in flight, and names nobody but the owner while
  `sharingProhibited`.
- **Vendor allowlist:** only vendors in `AUDIENCE_VENDORS` (today `messaging`, `execution` and
  `memory`) may ask; any other connection's queue or apply context is refused. `memory` is listed
  so the memory gatekeeper can read the `containsRestrictedData` latch at submit and again at
  apply (knitli-site's memory-collections plan, Phase 3);
  `__tests__/knitli-memory-restricted.test.ts` pins that the latch reaches it fresh and that
  auto-approval stays suspended on a resource memory connection. The answer names collaborators by
  profile id, which undoes the opaque `observerId` design for every other gatekeeper
  (`ObserverRecord.observerId`, `__tests__/fork/observer-privacy.test.ts`). Every gatekeeper still
  receives an apply context -- refusing inside it keeps the upstream call site a single argument
  rather than a conditional.
- **Out-of-scope de-registration clears `admittedAs`:** when `#enforceExcludeObservers`
  de-registers an out-of-scope observer from one connection, it also clears their record's
  `admittedAs`, in the same synchronous step. Otherwise a collaborator verified at build, downgraded
  to use, de-registered, then upgraded back would still read as build-admitted without a live
  registration. The account choices are deliberately kept: dropping them instead (the first design)
  makes the next open re-prompt for the account, which fails upstream's
  `observer-exclude-scope.test.ts` "a concurrent registration waits for the in-flight
  de-registration it raced" (a non-interactive re-open after a rebind is denied). With the marker,
  upstream open behaviour is unchanged; only the attestation reads it. An admission in flight when
  that happens (it captured the role at its start and may park on prompts or verifier RPCs, and
  the teardown does not wait for it) writes `admittedAs` only if no build admission of that profile
  was forgotten meanwhile (an in-memory per-overseer generation, safe because a DO reset also
  aborts the admission) and their effective role still equals the captured one.
- **Role contractions clear `admittedAs`:** every sharing change that lowers someone's effective
  role (`removeCollaborator`, `revokeShareLink`, the `ownerInvitesOnly` latch) calls
  `tearDownLostObservers()`, which now first clears `admittedAs` for every affected profile,
  downgraded or lost, synchronously. A downgraded collaborator keeps their record, so without this
  a later re-upgrade would count them without a fresh build open. It must run before the first
  await: the teardown awaits cross-DO removals one entry at a time behind the restart's closing
  input gate, so later entries -- including deleting a lost collaborator's record -- may never run.
- **Why:** Gatekeepers that move data between workspaces (Knitli Messaging) need an information-flow
  check. Reconstructing the audience inside a facet from `addObserver`/`removeObserver` fails open:
  `#removeObserverFromGatekeepers` is best-effort and use-role observers register too. Only the
  overseer's own state is authoritative.
- **Why on `ApprovalQueue`, not `ObservationAuthorizer`:** an optional member on
  `ObservationAuthorizer` breaks `RpcStub<ObservationAuthorizer>` assignability in upstream's
  `slash-commands.ts` (RPC stub typing turns an optional method into `Promise<undefined> | ...`).
- **Upstream-preserving default:** the method and parameter are optional, so upstream-shaped
  implementations and fakes still typecheck and gatekeepers that ignore `context` are unaffected;
  a gatekeeper must treat an absent method or context as "no attestation", never as an empty
  audience. Pinned by `packages/workshop-backend/__tests__/knitli-workspace-audience.test.ts`.
- **2026-10-04 sync:** upstream #639 moved `ObserverRecord` into
  `storage-schema/overseer-storage.ts`; `admittedAs` moved with it (same field, new file). The
  `GatekeeperRecord` fork fields (`initializing`, `ownerOnly`) and the
  `prohibitWorkspaceSharing` singleton moved likewise; key helpers (`chatKey`,
  `chatChangeClientKey`) are byte-identical to the inlines they replaced.
- **Known residuals:**
  - *Removed connections.* Build scope is computed from current connections, so data observed
    through a connection that has since been removed is no longer checked by anyone admitted
    afterwards. This is upstream's admission model, not something the attestation adds. A
    connection that supplied restricted data can no longer be removed (knitli/knitli-site#987);
    unbinding it from the use role's scope is still unchecked.
  - *`TODO(observer-races)`* in `#enforceExcludeObservers`: a first-time admission registers its
    observerId with gatekeepers before the record persists, so an observation naming that id in the
    window is admitted. The attestation can then include a collaborator whom that observation
    should have excluded. The fix upstream proposes there (an in-memory map of pending ids) would
    close both.

### Approval-turn continuation is merged with upstream #599 (2026-10-04)

- **Where:** `#maybeResumeAfterActionDecision` and its `approveAction` call site in
  `packages/workshop-backend/src/overseer.ts`; pure helpers in
  `packages/workshop-backend/src/fork/approval-continuation.ts` (Tier 1).
- **What:** upstream #599 adopted the same behavior the fork built (resume a turn suspended on
  `awaitDecision` once its awaited actions are approved), so the method is now upstream's
  structure — chat-log scan, `approvedId` scoping, all-decided/all-approved gates, auto-approval
  drain — with four fork deltas: the resume summary keeps the fork text (#53: models mishandle
  the "changes approved and applied" framing); the scan takes agent-authored cards with no
  caller filter, so a turn awaiting a user/OpenAPI-caller action resumes when it is approved;
  non-agent approvals fan out across chats (agent callers resume directly); and a waiter
  stability recheck around the profile fetch aborts if the turn moved on. The consumed-waiter
  snapshot in `consumeCapturedActions` is recorded before upstream's awaited re-check, which
  the turn-end recheck depends on.
- **Why:** neither side subsumes the other — upstream fixed the stale-turn scoping the fork
  lacked, and the fork covers cross-caller approvals, the summary wording, and the
  submit-during-fetch race that upstream leaves open.
- **At sync:** Tier 2. If upstream reshapes the resume path again, keep the four deltas and
  the record-before-recheck ordering; `#53` and `knitli-approval-continuation.test.ts` (which
  pins the pure helpers) say what "still working" means.

### `open()` routes sharing and revocation guards through the impl

- **Where:** `OverseerDurableObject.open()` in `packages/workshop-backend/src/overseer.ts`, mirrored
  by `openFakeOverseer()` in `packages/workshop-backend/__tests__/fixtures.ts`
- **Introduced:** `a811be9`
- **What:** Upstream latches `containsRestrictedData` (né `prohibitAllSharing`) and governs who sees
  it by observer verification at admission, leaving the workspace shareable (upstream #381/#382).
  We kept that model for restricted data, and kept `isWorkspaceSharingProhibited()` for the fork's
  stricter owner-only tier only: a latched `prohibitWorkspaceSharing` observation or an owner-only
  connection. The old per-read collaborator-coverage quarantine
  (`assertGatekeeperObserverReadinessNow`) is gone — a widening restarts every live session instead,
  so each client re-verifies at its own next open — while `isRevocationPaused()` and
  `assertNoRevocationPending()` still gate the revocation window, and `open()` calls all three.
  `SharingManager.hasAnyShares()` (deleted upstream by #382) and `WorkspaceMetadata.sharingProhibited`
  (renamed upstream by #381) are re-added as fork-owned for the owner-only tier.
- **Why:** Restricted data follows upstream's verified-sharing model; the AI executor's private
  results (and any future owner-only source) need the absolute no-sharing tier upstream removed, and
  the revocation window still needs a synchronous gate.
- **Known cost:** `openFakeOverseer()` is upstream's fake `impl`, and a method we add to the real one
  is a method the fake silently lacks. That is what broke upstream's `action-log-pagination.test.ts`
  — an unhandled `TypeError` from a fake missing `isWorkspaceSharingProhibited`, which the task cache
  then hid for several PRs. Anything new that `open()` reaches off `impl` needs a matching line in
  the fake, added additively (see rule 4).

### Upstream's CLA, review-bot and contribution-policy workflows are removed

- **Where:** `.github/workflows/cla.yml`, `bonk.yml`, `bonk-pr.yml`, `contribution-policy.yml`, plus
  `scripts/contribution-policy.ts` and its test — all deleted
- **What:** Cloudflare's CLA assistant, their internal "Bonk" review bot, and the automation that
  enforces their contribution policy.
- **Why:** The first two cannot work here at all. The CLA action signs against `cloudflare.com/cla`
  and stores signatures on a `cla-signatures` branch this fork does not have, so it only ever fails;
  Bonk needs a GitHub App installation the fork does not have, and was failing at startup. The
  contribution policy did pass, but it enforces Cloudflare's rules for Cloudflare's repository —
  closing outside PRs and directing people to `cloudflare/cloudflare-os` — which is a decision this
  fork should make for itself rather than inherit.
- **Still upstream's, still unresolved:** `.github/pull_request_template.md` and the "Contributing"
  section of the README are the front end of that same policy. Their checkboxes fed the workflow
  that is now gone, so they are inert, and they point contributors at Cloudflare's issue tracker.
  Left in place deliberately: whether this fork accepts outside contributions is a call for the
  maintainers, not a cleanup.
- **How it is kept:** listed in `removedUpstreamPaths` in `scripts/fork/fork-boundary.json`,
  with the reason. When upstream touches one of these, a sync raises a modify/delete conflict, which
  is visible — but resolving that toward upstream restores the file silently, which is not. The
  audit fails if one comes back, and the sync script keeps them deleted automatically.
- **Left alone deliberately:** `.github/dependabot.yml` still carries an `ignore` entry for
  `ask-bonk/ask-bonk`. It is inert once the workflows are gone, and removing it would add a
  divergence to an upstream-owned file to no benefit.

### AI Executor is not a standalone worker

- **Where:** `scripts/gatekeeper-discovery-policy.ts`, consumed by `scripts/preview/staging-config.ts`
  and `scripts/run-dev-server.ts`
- **What:** `gatekeeper-ai-executor` is a gatekeeper by name and ships in the release bundle, but gets
  no preview worker, no router mount and no backend service binding.
- **Why:** The outer deployment binds it directly; there is nothing for the router to route to.
- **2026-10-04 sync:** it still keeps a `wrangler.jsonc` (generated from its fork-owned
  `cloudflare.config.ts`, which the config generator requires beside every worker) for local dev,
  types, and tests; the discovery filter excludes it by name, so the generated file changes
  nothing about preview/dev routing.

### AI Executor release-manifest classification

- **Where:** `scripts/release/manifest-lib.ts`
- **What:** `gatekeeper-ai-executor` is added to `NO_DEFAULT_CRED_INPUTS` (it takes a
  deployment-injected runtime binding, not OAuth credentials) and to `NOT_INSTALLABLE`.
- **Why:** Both are data-only additions to existing upstream sets — the cheapest possible shape for
  an upstream edit, and the shape to aim for elsewhere.

### Microsoft 365 gatekeeper: upstream's package, plus the connect-initiator guard (2026-10-28 sync)

- **Where:** `packages/gatekeeper-microsoft/` is upstream's (foundation `18ff6e72`, #902), adopted
  wholesale; our earlier port from `twinprime19/cloudflare-os` (Outlook, read-only Teams, one
  SharePoint List) is retired and lives only in git history (`a3fa50e` and earlier). The one fork
  edit is `src/microsoft.ts` (Tier 2).
- **Kept: connect-initiator guard.** Upstream's connect and reconnect routes do not check who the
  link was issued to; the fork requires it of every hand-rolled gatekeeper this installation uses.
  The seam in `microsoft.ts` is the kit-pattern one `gatekeeper-linear` uses: `initiator` stored
  in the connect nonce record (`setCallback`, `prepareReconnect`, threaded from `connectAccount`,
  `reconnect` and `ensureResources`), `UserAccount.initiatorMatches()`, and a
  `refuseForeignBrowser()` call before `beginOAuthFlow` and before the OAuth callback does anything
  (the callback's refusal branch consumes the nonce). Pinned structurally by
  `scripts/fork/connect-initiator-enforced.test.ts` (Microsoft has a wider window there than the
  others, for that branch). No behavioural workerd test yet.
- **Kept: migration history of the old Worker.** The fork's earlier Microsoft Worker was deployed
  (unused, but its setup or sign-in state may be persisted), with migrations `v0`
  (`UserAccount`, `OutlookMailGatekeeperImpl`), `v1` (`TeamsGatekeeperImpl`) and
  `v1-sharepoint-list` (`SharePointListGatekeeperImpl`). `cloudflare.config.ts` keeps those tags
  verbatim and appends `v2-upstream-m365` for upstream's four new classes; `src/fork/retired-classes.ts`
  (Tier 1) keeps the three retired classes exported as empty Durable Objects, via one
  `export *` line in `microsoft.ts`, so the history stays valid on existing and fresh deploys and
  nothing is deleted. **Not done, maintainer's call:** a `deleted_classes` migration (destroys their
  state), and whether the existing `UserAccount` objects still work: upstream's account reads a different
  storage layout, so an old connection reads as unconnected and must be reconnected, and its old
  keys remain unread. Nothing is migrated or cleared.
- **Kept: alarm kill switch.** Upstream's two `alarm()` handlers (`UserAccount` connect timeout,
  `OutlookHookDriver`) start with `haltIfAlarmsDisabled` / `guardedAlarmFor`, as the coverage test
  requires; both are listed in `docs/alarm-audit.md`.
- **Kept: unit-test timeout.** `vitest.config.ts` sets `testTimeout: 30_000`: upstream's
  `docx-edit` "byte for byte" test takes ~3 s alone and timed out at the 5 s default on this
  repo's CI runner twice. Drop it if upstream raises the limit or speeds the test.
- **Retired cherry-picks (checked against upstream):** tenant pinning is covered
  (`MICROSOFT_TENANT_ID` pins sign-in and compares the token's `tid`; `organizations` needs an
  explicit `MICROSOFT_ALLOWED_TENANT_IDS`). The create-retry marker column is not needed: upstream's
  `createListItem` is `claimBeforeApply` and raises `ActionOutcomeUnknownError` rather than
  re-adding a row that may exist, so it is at-most-once (ours was exactly-once on retry).
- **Not ported, maintainer's call:** ours refused guests (members on the tenant's verified domains
  only); upstream's `acceptsTenant()` lets a guest of the pinned tenant connect, by design. A guest
  gets only what their own delegated token allows, so this is a policy preference rather than a
  hole. Re-adding it would be a check after `acceptAuthCode` in `microsoft.ts` against
  `directory.ts`'s verified-domain list.
- **At sync:** Tier 2 for that file only. If upstream adds its own initiator binding, delete ours
  and remove the Microsoft entry from `HAND_ROLLED` only if its guard stays structurally visible.

### Deployment worker configs are fork-managed upstream files (Tier 2)

- **Where:** `cloudflare.config.ts`, `packages/workshop-backend/cloudflare.config.ts`,
  `packages/gatekeeper-context/cloudflare.config.ts`, `packages/router/cloudflare.config.ts`
  (plus the fork-owned `packages/gatekeeper-ai-executor/cloudflare.config.ts`, Tier 1 by
  directory). The `wrangler.jsonc` beside each is generated — never edited by hand.
- **What:** deployment bindings, vars, and limits differ from upstream's: backend assets
  (`ASSETS` binding + `assets` + `assetsDirectory`) with `limits.cpuMs: 300000` and smart
  placement, the backend `v4` `VoiceSession` migration, context's remote `ARTIFACTS` binding,
  and router smart placement. Each delta carries a `// Fork:` comment in the config. Since the
  2026-11-19 sync the release manifest carries `limits` (upstream #1079), so customer instances get
  the backend's `cpu_ms` too; smart placement stays first-party only.
- **Why:** this deployment binds workers differently than upstream's; the generated files cannot
  be byte-identical.
- **How it is kept:** Tier 2, resolved by hand at each sync — usually take ours, but an upstream
  feature (a new binding, a raised limit) is reconciled in, not dropped. These were briefly listed
  as Tier 1 in `ae28b29b`, which only exempted take-ours resolutions from the dropped-hunk check
  without avoiding any conflict; the collision check now fails that shape.
- **2026-10-04 sync:** upstream #597 made `cloudflare.config.ts` the source of truth with
  `wrangler.jsonc` generated (`pnpm configs:check` fails a hand edit), so the fork deltas moved
  from the four `wrangler.jsonc` files into the configs (`limits`/`placement`/`artifacts` are all
  expressible in `@cloudflare/config`, no generator extension needed). The executor needed a new
  config or the generator throws; it keeps its `2026-02-02` compatibility date via a direct
  `defineConfig` (bumping it would change runtime semantics unreviewed).

### Named `$defs` aliases in `generateSessionTypes`

- **Where:** `generateSessionTypes` in `packages/mcp-shared/src/schema-to-ts.ts`
- **Introduced:** `d57cc3d`, `31dfc39`
- **What:** `generateSessionTypes` takes a new optional `defs: Record<string, JsonSchema>` argument.
  Each entry emits once as `export type <SessionType>_<name> = ...` at depth 0 with its own node
  budget, and a `{ $ref: "#/$defs/<name>" }` anywhere in the generated types renders as that alias
  instead of being inlined or degrading to `unknown`. A `defs` entry that resolves to exactly its own
  alias name degrades to `unknown` rather than emitting `export type X_a = X_a;`, which is invalid
  TypeScript (TS2456) and would fail the whole generated file over one type.
- **Why:** A schema shape shared by many tools on one MCP server was previously re-inlined at every
  call site in the generated `.d.ts`. Naming it once shrinks the generated file and lets a caller that
  resolves its own references reuse the alias.
- **Known cost:** an invalid-identifier `defs` key is silently dropped rather than surfaced, and a
  self-referencing entry silently degrades to `unknown` rather than failing generation — both
  documented in the fork test rather than in the generated output.
- **Root `$ref` resolution:** a tool's `inputSchema` that is itself `{ $ref: "#/$defs/<short>" }` (not
  a `$ref` nested inside a property) is resolved against `defs` — following a bounded chain of such
  refs — before the tool is classified or its args interface rendered, so it is no longer read as
  declaring no arguments at all.
- **Alias/args-interface disambiguation:** a def whose alias name would collide with a tool's
  generated args interface name (e.g. a def `SearchArgs` beside a tool `search`) is renamed to a
  distinct identifier, since TypeScript fails the whole file (TS2300) when a `type` and an `interface`
  share a name; `$ref`s into the renamed def still resolve to it.
- **Upstream-preserving default:** `defs` is optional and defaults to absent. Callers that do not pass
  it get byte-identical output to before the change — proven by
  `packages/mcp-shared/__tests__/fork/schema-to-ts-defs.test.ts`'s
  `generateSessionTypes without named schemas` snapshot test.

### Read-before-dispatch authorization via `describeRead`

- **Where:** `McpSessionBase.callTool`'s read branch in `packages/mcp-shared/src/session.ts`, plus the
  new `protected describeRead()` hook
- **Introduced:** `bda5d32`
- **What:** The read branch now calls `queue.authorizeObservation()` *before* `host.call()`, not
  after. The observation it records comes from `describeRead()`, whose default body is the same
  `describeCall()` the read branch used to build inline, so both MCP connectors record byte-identical
  text. `describeRead` is reserved in `RESERVED_METHOD_NAMES` so a tool named `describe_read` cannot
  shadow the hook via `installToolMethods`.
- **Why:** Authorizing after the call meant a refused observation had already reached the endpoint —
  the record said the read did not happen while the server saw that it did.
- **Known cost:** a refused read now fails before the endpoint is reached rather than after, which is
  the intended behavior change; a subclass that overrides `describeRead` to restate what a read
  records takes on keeping that text meaningful to an approver.
- **Upstream-preserving default:** the default `describeRead()` body reproduces the exact
  `describeCall()` rendering the read branch always built, so a subclass that does not override it sees
  identical approval/observation records to before the reordering — proven by
  `packages/mcp-shared/__tests__/fork/session-read-authorization.test.ts`.
- **2026-09-25 sync:** upstream #565's structured fields changed `describeCall`'s return from
  `{title, description}` prose to title plus `RenderedDescription`; the default body now spreads
  the returned `fields` into the observation. The sibling `maxArguments` budget was retired (see
  below); the read-before-dispatch ordering is unchanged.
- **Scope:** `listTools()`'s three branches — reading the full catalog via `host.tools()`, a single
  tool via `host.findTool()`, or a search via `host.searchTools()` — still authorize after the host
  call returns; only `callTool`'s read branch moved to authorize before dispatch, by design.

### Caller-settable argument budget in `describeCall`/`maxArguments` (retired 2026-09-25)

Upstream #565 replaced `describeCall`'s prose truncation (arguments JSON cut at 4000 characters)
with structured fields: the full arguments render as a JSON field under a 96 KiB whole-description
budget, with `descriptionIsComplete` set only when nothing was dropped. That covers the budget's
raise direction by default, and its lower direction contradicts upstream's approver-must-see-every-byte
posture — so the optional `maxArguments` parameter, the `protected readonly maxArguments` field on
`McpSessionBase`, its `RESERVED_METHOD_NAMES` entry, and
`packages/mcp-shared/__tests__/fork/tools-max-arguments.test.ts` were removed in the 2026-09-25
sync (`tools.ts` is byte-identical to upstream again). No production subclass ever overrode the
field. The sibling `describeRead` hook and read-before-dispatch ordering are kept: upstream still
authorizes a read after fetching it.

### Rejecting an action on a removed connection (knitli/knitli-site#986)

- **What:** upstream leaves a removed connection's pending actions listed and refuses to approve
  them. Its `rejectAction` went through the removed facet too and threw "removed from the
  workspace", so the action could never be cleared and a turn suspended on it was never released.
  Now a reject whose connection record is gone skips the facet (its storage went with
  `removeGatekeeper`) and settles the record, then releases the waiter. It skips the auto-approval
  drain for that connection too. Approving it still refuses.
- **Where:** `rejectIfConnectionRemoved` in `packages/workshop-backend/src/fork/connection-removal.ts`
  (Tier 1). Seam: one line at the top of `rejectAction`'s non-creation path in `overseer.ts`, plus
  the import. It repeats `rejectAction`'s settle steps (transaction, trace, resume), so check them
  against upstream's at each sync.
- **Tests:** `packages/workshop-backend/__tests__/knitli-removed-connection-reject.test.ts` (Tier 1).
- **At sync:** Tier 2. Drop this if upstream settles removed-connection rejects itself; it is
  worth offering upstream.

## Open questions

- **Is the fork's OpenAPI publisher redundant now? (open since 2026-12-15, decision 8.)** Upstream
  #1246 ships an OpenAPI-to-types generator and an HTTP path in `gatekeeper-kit`, so a provider can
  be called through types generated from its OpenAPI description. It merged without touching the
  fork's `openapi-publisher.ts`, and nothing here compared the two for behavior (auth modes, the
  host protocol, the native SDK publisher). Retiring the fork's publisher is a retirement, so it
  needs that comparison and the 2026-09-12 and 2026-09-22 inventory entries read against upstream's
  tests first.
- **Decided 2026-11-11 (maintainer): adopt upstream's subresource-based observer verification, for
  upstream's gatekeepers and for the fork's own.** Upstream's range `9092a4a..foundation/main`
  (69 commits, 804 files) moved every gatekeeper to `ObservationDescription.subresources` +
  `verifyObserverAccess()` (#979-#1011, #1019, #1020). A single merge conflicts in 51 files, 28
  hunks in `overseer.ts` alone, because it reshapes the code under the fork's `attestAudience` /
  `admittedAs`, revocation-gate and approval-continuation seams. Plan: sync in stages. Stage 1
  (`9092a4a..b0ef1d1b`, the commits before the first observer migration, `a3a0de9a`) is merged as
  its own PR. The observer-model commits follow as a separate, kernel-reviewed PR that re-derives
  the audience attestation on top of the new admission model rather than keeping the old one, and
  migrates the fork's own gatekeepers (email, ai-executor, messaging, memory, ...) to report
  subresources and implement `verifyObserverAccess()`. Non-observer upstream commits interleaved
  after that point (sharing, notifications, admin audit, ...) ride along with it, since a merge
  cannot skip commits.

- **Severing revoked sessions instead of gating the whole Durable Object.** The gate is a blunt
  instrument: it strands every queued input and abandons the cross-DO cleanup, when the only thing
  that must not run is a write through a capability the revocation just invalidated. Upstream is
  building the precise version on `foundation/revocable-session-stubs` (`8477413`, "sever individual
  sessions on revocation via `RpcStub.revocable()`"), which needs a patched workerd. If that lands on
  `foundation/main`, the gate, `runRevocationCleanup()` and this whole divergence entry should be
  able to go.
- **Worktree replicas and the prompt-file blindfold (guarded 2026-11-13; policy still open).**
  Upstream #1081 gives a worktree a `WorktreeReplicator` (`worktree-replica.ts`, via the binding's
  `getReplicator()`): a full Git replica for a container to run commands in. Its `gitPull()` serves
  the worktree's trees and history unfiltered and needs no approval queue, and agent code in
  `executeCode` can call `getReplicator()` on its own worktree binding, so a `PROMPT.md` hidden by
  the blindfold (`fork/prompt-files.ts`) was readable that way (found by the PR #92 review).
  - **Guard:** `OverseerImpl.worktreeGitPull()`, the one path every replica byte leaves through
    (snapshots are served by ID through it too), calls `assertReplicaHidesNoPrompt()` on the
    worktree's head and the running execution's pin base, and refuses with upstream's own
    "can't be replicated" message, so the refusal does not confirm a prompt file exists. Test:
    `__tests__/knitli-replica-blindfold.test.ts`.
  - **Known gaps:** a prompt present only in older history (removed from both checked commits)
    is not caught; `submit()` can still change prompt files, though only after a pull, which the
    guard refuses. Each pull lists the checked trees recursively.
  - **Still to decide** before a container gatekeeper ships: keep refusing such worktrees, or
    strip prompt files from snapshots and refuse submissions that touch them.
- **Admin inspection of owner-only workspaces (open since 2026-11-18).** Upstream #1026/#1066 let
  a deployment admin open any workspace (and any user's account) read-only: metadata only, every
  call audited, refused while the admin-set `adminWorkspaceAccess` is `off` (default
  `metadata`, i.e. on). Nothing in it reads through a connection, and it ignores the fork's
  owner-only tier (`prohibitWorkspaceSharing`, restricted ambient reads), which was designed
  against collaborators and share links, not admins. Adopted unchanged; whether an owner-only
  workspace should also be withheld from admin inspection (or only its titles and file names) is a
  product decision for the maintainer.
- **Voice typing is upstream's; voice conversation stays the fork's (decided 2026-11-21,
  maintainer).** Upstream #1216 added on-device voice typing to the composer (the browser's
  `SpeechRecognition` with `processLocally`, a strip of dictated words below the draft,
  `useComposerDictation`). The fork's server-side dictation is retired in its favour; its
  conversation mode (`features/chat/voice/`, `VoiceSession`) is kept.
  - **Removed:** the dictate mode of `useVoiceChat` (`start()` now always opens a conversation)
    and its button in `VoiceControls`; `useDictationAppendQueue.ts`; the composer's
    `appendText`/`onAppendTextApplied`/`isDictating` props and every `isDictating` gate; the
    main draft's speech-range tracking (`useComposerDraft`, `composerDraft`, `composerDocument`
    and their tests are byte-identical to upstream again); the home page's `useVoiceChat` (the
    home controls only launch a conversation, so they render an idle state); the "Dictation"
    model row in the voice settings dialog and the admin voice panel; `homeVoiceFlow.test.tsx`.
    `speechRanges.ts` moved to `features/chat/voice/`, the conversation draft being its one user.
  - **Seams in `ChatComposer.tsx`:** upstream's voice-typing button is disabled while a voice
    conversation holds the composer, and `canStartConversation()` is false while dictated words
    are shown but not yet added (`dictationShownRef`). Pinned by `ChatComposer.fork.test.tsx`.
  - **Given up:** a message written by voice typing is no longer marked `hasSpeech`, so the agent
    no longer gets the transcription note (`withTranscriptionContext`) for it; conversation turns
    still carry it. Re-adding it would mean tracking dictated ranges in the draft again.
  - **Left for a kernel PR:** `VoiceSession`'s `dictate` mode, `VoiceMode`'s `"dictate"` and the
    `dictationStt` preference and admin default are unused by the UI now. Removing them changes
    `workshop-shared`'s API and the backend, so it belongs in its own reviewed change.
- **2026-11-28 sync (foundation `062d82c4`; same PR as the three entries below): no new seams.** One
  commit, upstream #1309 (`fetchWithAuthRetry()` stops waiting for a retry pause or a token once
  the caller's signal aborts), in seven `gatekeeper-google` files the fork does not edit, all
  byte-identical to upstream after the merge; no conflict and nothing changed on both sides. It
  adds no `alarm()` handler, Durable Object class, migration or `reviewedSurvivors` ack.
- **2026-11-27 sync (foundation `d1c2c5b9`; same PR as the two entries below): no new seams.** One
  commit, upstream #1304 (a Google Doc run's `content` name and `elements()`, and
  `DocStore.lists()`), in four `gatekeeper-google` files the fork does not edit; no conflict and
  nothing changed on both sides. It adds no `alarm()` handler, Durable Object class, migration
  or `reviewedSurvivors` ack.
- **Seams added by the 2026-11-26 sync (foundation `73919572`; same PR as the 2026-11-25 entry
  below).**
  - **Adopted: upstream's streamed composer uploads (#1231), except for spreadsheets.** Upstream
    raised the composer's per-file limit to 100 MB, dropped the per-message total, and aborts a
    running upload when its card goes. The fork had staged every file whole through
    `uploadChatAttachment()`, which the server bounds at 4 MiB, so keeping that would have meant
    holding the composer to 4 MiB against upstream. `useComposerAttachments.ts` is upstream's
    file again, plus: one branch that hands a spreadsheet to `stageSpreadsheet()`, the
    `deleteStaged()` calls on removal and unmount, and `holdForSend`/`hasAttachments` (31 added
    lines, none changed). The staging and its reclaim live in the fork-owned
    `stagedSpreadsheetUpload.ts`. A spreadsheet stays staged because the server stores a parsed
    summary and row pages under the staged ID, not the file, so there is no blob to name; it
    keeps its own 10 MiB ceiling (`spreadsheetTypes.ts`), now below the file limit, not above it.
    - **Given up:** an ordinary file removed from the composer after its upload finished is no
      longer deleted from the workspace. Upstream's blobs are content-addressed and shared, so
      they cannot be reclaimed one attachment at a time; upstream bounds them with the workspace
      storage quota and its new storage indicator instead.
    - **Left for a kernel PR:** `uploadChatAttachment()`'s non-spreadsheet branch (and
      `MAX_STAGED_UPLOAD_BYTES`) has no caller in the Workshop now. Removing it narrows the
      fork's RPC to spreadsheets, which is a `workshop-backend` change of its own.
    - **Tests:** `useComposerAttachments.test.tsx` and `prepareChatAttachment.test.ts` are
      byte-identical to upstream again; the fork's cases moved to
      `useComposerAttachments.fork.test.tsx` and `prepareChatAttachment.fork.test.ts` (Tier 1).
  - `AttachmentViewer.tsx`: upstream #1231 moved downloads onto `contents.download()` (a shared
    read, with a busy state); the fork's `attachmentDownloadName()` is still the one call there,
    now where upstream reads `attachment.name`.
  - `GadgetEditor.tsx`: upstream's `WorkspaceStorageIndicator` sits before the fork's phone-width
    `ConnectionChip`, which still replaces `ReconnectingChip` at that site.
  - `readFile` shows images (upstream #1285): the image comes from the same resolved file the
    text read uses, after the fork's blindfold check, and replay reads it by the recorded OID.
    `AiToolCall`'s `imageBytes` is upstream's, beside the fork's `readSheet` call. Replay now
    reads `handle.model.input` for every message, so a fork test's fake model handle needs an
    `input` list (`knitli-blindfold.test.ts` gained one); the backend `tsconfig` covers `src`
    only, so a fake without it fails at run time, not in the typecheck.
  - Worker bundling (upstream #1284): the config generator adds `minify` and
    `upload_source_maps` to every generated `wrangler.jsonc`, the AI Executor's included, and
    CI's Lint job now builds the release, which fails on a Worker bundle holding a character
    above U+00FF. Fork source that reaches a Worker bundle must keep to Latin-1 in what survives
    minification (string literals and regular expressions; comments are dropped).
  - Gatekeeper kit (upstream #1157, #1298, #1138, #1069): `./simulation-store` and streamed
    `ActionFileStore` are adopted as is; no fork gatekeeper here imports either module. The
    kit README's module table keeps the fork's `./shared-approval-queue` row after upstream's new
    `./simulation-store` row.
  - `reviewedSurvivors`: three acks added (two names upstream's own copy of `agent.ts` keeps, and
    a same-named local variable in the fork's workbook summary).
- **Seams added by the 2026-11-25 sync (foundation `b355717f`).**
  - **Retired for upstream's version: the bounded agent grep.** Upstream #1230 bounds the scan
    itself, by output characters rather than by match count: `scanWorkpieceForGrep()` takes
    `maxChars`, keeps matches while their `grep -n` lines fit it, counts the rest in
    `GrepScan.omitted`, copies each kept line out of the text it was cut from, and passes over
    lines longer than `MAX_SEARCHED_LINE_CHARS`. That is the fork's intent, done better, so
    `maxMatches`, the matchers' `limit`, `GrepScan.truncated` and `formatGrep`'s `N+` are gone
    and `grep.ts` carries only the blindfold (see "Prompt presets + reasoning controls"). The
    `grepWorkpiece` hook is upstream's again; the agent's cap is now upstream's own
    `MAX_TOOL_RESULT_CHARS` argument. The fork cases in `knitli-deletion-fence.test.ts` went
    with it, leaving that file the deletion fence alone.
  - **Retired for upstream's version: rate-limited capability disposal.** Upstream #1267 adopted
    the same behaviour (`dispose()` rejects queued and future calls, cancels the resume timer,
    lets admitted calls settle), so `rateLimitedCapability.ts` is byte-identical to upstream and
    `rateLimitedCapability.fork.test.ts` is deleted; upstream's own test file covers it. Only the
    error wording differs ("has closed." for "is no longer available."), which no fork code reads.
  - **Prompt blindfold extended to a view's data files (upstream #1275).** A view may now read any
    `worktree://` file its answer quoted (`embeds.json`/`embeds.text`), pinned by OID in the
    message's embeds, and a view can hand what it read back to the agent through `agent.send()`.
    `OverseerImpl.getWorktreeFileOid()` is the one path to those bytes, so one fork line there
    resolves a prompt file as a missing file, at the root, nested, or pending in the overlay. The
    pin is what the Workshop frame checks (`readSnapshotFile` refuses anything unpinned), so
    refusing the pin closes the frame read too. Test: the new case in
    `knitli-replica-blindfold.test.ts`, which now covers both replica pulls and view pins.
  - **The fork's staged chat attachments keep the 4 MB bound (upstream #1230).** Upstream raised
    `MAX_CHAT_ATTACHMENT_BYTES` to 100 MB, for its streamed `uploadBlob()` path, and moved the
    size check out of `validateChatAttachmentUpload()`, which now takes an upload's
    `leadingBytes` rather than its whole `content` and checks only the MIME signature. The
    fork's `uploadChatAttachment()`/`ChatAttachmentUpload`/`deleteChatAttachment` (its own RPC,
    from the spreadsheet-attachments port; upstream has never had them) still take the bytes
    whole, in one RPC message and one storage record, so nothing on that path would have bounded
    them any more. `fork/workbook-upload.ts` gains `MAX_STAGED_UPLOAD_BYTES` /
    `assertStagedUploadSize()` — 4 MiB, upstream's old limit and the frontend's
    `MAX_CHAT_ATTACHMENT_BYTES` (`prepareChatAttachment.ts`) — and the seam in
    `uploadChatAttachment()` calls it before anything is stored, then hands upstream's validator
    `leadingBytes: attachment.content`. Spreadsheets keep their own 10 MiB ceiling, checked in
    `stageWorkbookUpload()` before the parse. Since the 2026-11-26 entry above, the composer
    sends only spreadsheets down this path, so the 4 MiB branch has no caller in the Workshop;
    it stays as the bound on the RPC until that branch is removed.
  - `agent.ts`: upstream's `EXECUTE_CODE_INTRO` now describes the unified fetch policy (#1211);
    the fork's `${EXECUTE_CODE_OUTPUT_ADVICE}` line follows it unchanged. The replay's image
    branch takes upstream's new `inline()` helper and its inline budgets, and the fork's workbook
    replay-text branch follows it; `canInlineChatAttachmentImage`'s `maxEdge` argument is gone
    upstream (#1230 fixed 8000 for requests up to `MAX_INLINE_ATTACHMENTS`), and the fork passed
    only upstream's own `attachmentImageMaxEdge`, so nothing was re-applied.
  - `overseer.ts`: upstream's storage-quota metadata (`storageBytes`, `storageBytesSubscribers`,
    #1230) sits beside the fork's `sharingProhibited` in `WorkspaceMetadata` and in both
    `subscribeMetadata` paths; upstream's `#epochStart` (#1282) lands beside the fork's
    `grepWorkpiece`; `#appendWorkspaceAttachments` takes upstream's by-reference branch for a
    blob over `MAX_BUFFERED_BLOB_SIZE` before the fork's workbook skip; and upstream removed the
    message-total size check from `canonicalizeChatAttachmentRefs`, where the
    fork's `workbookRefFields()` spread is unchanged.
  - Unified fetch (upstream #1211) is adopted as is. `ApprovalQueue.getFetcher()` is upstream's
    new member, above the fork's optional `attestAudience()` in `gatekeeper.ts`; no fork
    gatekeeper implements it yet, and the policy reads the same `containsRestrictedData` latch the
    fork's audience attestation reports, so a restricted workspace's fetches are confined to the
    admin's trusted hosts with no fork change. See `docs/unified-fetch.md`.
  - `reviewedSurvivors`: all nine 2026-11-24 acks no longer matched and were dropped; none added.

- **Seams added by the 2026-11-24 sync (foundation `2ca27fb0`).**
  - `newChat()`/`sendChatMessage()` (upstream #1150, gadget focus): upstream replaced the
    positional `capsules`/`attachments`/`formats` with one `options?: ChatMessageOptions` (which
    also carries the new `focus`). The fork's parameters trail it, in `api.ts`, both client
    interfaces and `OverseerImpl`: `newChat(message, modelId, options?, effort?, prompt?,
    hasSpeech?)` and `sendChatMessage(chatId, message, modelId, options?, hasSpeech?)`, which
    still returns the submission receipt. `ChatMessageOptions` itself is upstream's, unchanged;
    the fork's values are not message content, so they stay out of it. A speech message still
    skips the steer path. Fork tests that called either positionally were rewritten: a stale
    positional call does not fail to compile in `__tests__` (the backend `tsconfig` covers `src`
    only), it silently sends the wrong argument.
  - `ChatInterface.tsx`/`ChatComposer.tsx`/`routes/index.tsx`: `handleSend` takes upstream's
    `options` before the fork's `submissionMeta`; the composer's `onSend` passes upstream's
    options object inside the fork's `holdForSend` release and still returns `Promise<unknown>`
    (the receipt); the home page's voice-chat branch forwards `options` to `sendChatMessage`.
    The composer gets upstream's `focusOffer` beside the fork's `conversationDraft`.
  - Always-on recipient requirements: upstream #1254 moved `ProtectedResourceList` out of
    `ShareModal.tsx` into its own file and nests each connection under the workpieces that put
    it in scope. The fork's ` (always on)` suffix and explanatory line are now
    `alwaysOnSuffix()`/`<AlwaysOnNote>` in the fork-owned `AlwaysOnNote.tsx` (Tier 1),
    called from `ProtectedResourceList.tsx` (one import, the suffix on the title line, the note
    in the return). Their test moved to `ProtectedResourceList.fork.test.tsx` (Tier 1), so
    `ShareModal.tsx` and `ShareModal.test.tsx` are byte-identical to upstream again.
  - `agent.ts`: upstream's `USER_FOCUS_GUIDANCE` sits above `SYSTEM_PROMPT`, which keeps the
    fork's `export`. Upstream appends that guidance to the static slot after the base text, so
    a chat running a fork prompt preset gets it too; `knitli-chat-prompt.test.ts` now pins that
    a preset swaps only the base text, comparing the rest with a default chat's instead of
    spelling out upstream's guidance.
  - Stop and Retry (upstream #1210): the `agentNudge` record's `text` is optional now, and Stop
    writes none. The fork's approval-continuation summary is a `message`, not a nudge, and is
    unaffected.
  - Google AI Gateway models ride the Workers AI binding (upstream #1250, pi 1.6.0):
    `HTTPS_ONLY_PROVIDERS` and `AdminGatewayProvider.needsApiToken` are gone upstream; the fork
    used neither. `run-dev-server.ts` takes upstream's shortened comment and keeps the fork's
    `ADMINS` and `WEB_PUSH_VAPID_PRIVATE_KEY` passthroughs.
  - Google Drive shortcuts (upstream #1262): a folder binding's reads follow shortcuts among its
    direct children, so whoever can add to the bound folder widens what it reads to anything the
    connected account can read (upstream's README says so). Adopted as is: Google resources are
    off until an admin enables them, and it adds no `alarm()` handler, class or migration.
  - `reviewedSurvivors`: all nine 2026-11-21 acks no longer matched and were dropped; nine added
    (the AI Executor protocol's own `apiVersion` in seven fork files, and two names upstream's
    own copies of `ObserverConfigModal.tsx` and `admin-workspace-view.test.ts` keep).
- **Seams added by the 2026-11-21 sync (foundation `b84d5842`).**
  - **Retired with upstream #1188 (external message gateway removed):** the fork's hardening of
    that path has nothing left to guard. Deleted: `chat-commit-guard.ts`
    (`prepareAuthorizedChatCommit`) and its two tests, the `commitGuard` on the response-target
    registration, `ExternalMessageAccessRevokedError`, the fork's revocation rechecks in
    `receiveExternalMessage()`, the fixture's `/control/submit-external-message` route, and the
    `observer-privacy` case "denies an external build collaborator until observer setup is
    complete". `newChat()`/`sendChatMessage()` call `#prepareChatMessage()` directly again, as
    upstream does.
  - **Kept: the chat submission receipt.** `Overseer.sendChatMessage()` returns the committed
    prompt's sequence (`api.ts`; pinned by `__tests__/chat-submission-receipt.test.ts`). Upstream
    made `#commitPreparedChatMessage()` return nothing once its only reader was gone, so the fork
    now carries its return type and two `return messageSequence` lines, beside the
    `promptSequence` lines in `sendChatMessage()`.
  - Fork tests re-pointed at what replaced external delivery: the alarm-guard give-up case in
    `durable-decision-resume.test.ts` now fails the unread fan-out (as upstream's neighbouring
    test does), and `docs/alarm-audit.md`'s overseer row names user-update and unread delivery.
    `knitli-session-lease.test.ts` lost "leaves another concern's alarm behind": the delivered
    response's one-day retention was the only long-lived deadline beside the lease, and the ones
    left (delivery retries about a second out, the agent keep-alive) either clear in the same
    alarm run or block the reap.
  - `SandboxedGatekeeperApp.tsx` (upstream #942, deep links): the host takes upstream's `path` and
    `navigatePath` before the fork's optional `adminResourceControl`, and its `dispose` is now
    the private `#dispose` behind `GatekeeperAppHostImpl.controls()`. Admin frames pass
    `path="/"` and still reach the host only through `AdminGatekeeperAppRpcTarget`, which does
    not expose `subscribePath`/`navigatePath`, so an admin frame cannot navigate the Workshop.
  - `ChatComposer.test.tsx` is byte-identical to upstream again: the fork's voice-conversation
    cases moved to the Tier-1 `ChatComposer.fork.test.tsx` (they conflicted with upstream's
    voice-typing tests), including a copy of the add-connection case that carries the fork's
    `canStartConversation` assertions.
  - `patches/capnweb-validate@0.3.2.patch` replaces the `0.3.0` one (upstream #1252 bumped
    capnweb to 0.13.1 and capnweb-validate to 0.3.2, which still wraps native Workers
    capabilities). Same two hunks, re-made with `pnpm patch` against the new hashed file names.
  - Admin workspace writes (upstream #1075: `stopAgent`, `restartWorkspace`) are adopted as is.
    They are off unless the environment sets `ADMIN_WORKSPACE_WRITES=on`, are audited before they
    run, and `restartWorkspace` uses upstream's `scheduleAccessRestart()` directly: it revokes
    nothing, so it does not go through the fork's revocation gate.
- **2026-11-20 sync (foundation `7f9f7a8f`): no new seams.** Five gatekeeper commits (#1217, #1232,
  #1215, #1213, #1238), no conflicts. The five files changed on both sides auto-merged and still
  carry only their recorded fork lines: the alarm-guard calls in `gatekeeper-gitlab/src/gitlab.ts`,
  `gatekeeper-google/src/google.ts` and `gmail-hooks.ts`, the idle-alarm test include in Google's
  `vitest.worker.config.ts` (now beside upstream's `gmail-group.test.ts`), and the fork's entries in
  the golden manifest.
  - Upstream #1232 dropped the kit `ObserverTracker`'s `maxObservers` option and its cap of 10
    collaborators; no fork gatekeeper passed it.
  - Upstream #1213 adds a Google Group resource type to the Google gatekeeper (Gmail for a group,
    shared with its members). Under the fork's opt-in `enabledResources` it is off until an admin
    enables it. It adds no `alarm()` handler, Durable Object class or migration. Google's connect
    links stay unbound (`OUT_OF_SCOPE` in `connect-initiator-enforced.test.ts`).
  - `reviewedSurvivors`: the 2026-11-19 ack no longer matched and was dropped; one added for a
    GitLab docs URL in a comment of upstream's own `gitlab.ts` (#1238 removed its other mentions).
- **Seams added by the 2026-11-19 sync (foundation `303e0d71`).**
  - Snapshot sharing (upstream #1173, #1189, #1227): adopted as is, on by default
    (`snapshotSharingEnabled`). A view grant is a "use" grant whose holder gets a static copy of the
    gadget (`GadgetSnapshotClientImpl`) and is verified as no observer, which is how the fork's
    audience attestation already treats a "use" admission (it claims nothing). The owner-only tier
    is unaffected: `createShareLink`/`newShareLinkKey` still refuse first, view grants pass
    `beforeAuthorityExpansion` like any other, and an owner-only workspace has no collaborators to
    keep a view. Snapshots run the same commit modules and UI bundle as the live gadget, so the
    prompt blindfold needs nothing new.
  - `overseer.ts`: upstream moved the facet proxy out of `getGadgetFacet` into the module-level
    `facetRpcStub()`; the fork's lease renewal is its optional fourth argument (see "Workspace
    client-activity lease", which now covers snapshot clients too). `removeCollaborator` takes
    upstream's `keepView` inside the fork's revocation gate: `requireSnapshotSharing()` is awaited
    before `assertCanRemoveCollaborator()`, so everything after it stays synchronous.
  - `sharing.ts`: upstream renamed the live-ceiling helper to `#existingCeiling` (a ceiling now keeps
    a view grant's `mode`); the fork's re-resolving redemption and post-mint rechecks call it.
    `removeCollaborator` keeps `assertCanRemoveCollaborator()` and takes `keepView`.
  - Release manifest (upstream #1079, the `pdf-renderer` internal worker): `limits` now travel
    verbatim into the manifest, so the fork's "limits are read and dropped" rule is retired, as its
    own comment said it would be once the contract had a field. The backend's and AI Executor's
    `cpu_ms: 300000` therefore reach customer manifests (upstream's `pdf-renderer` ships the same
    value). `placement` is still dropped. Upstream's "a worker without limits carries none"
    assertion checks the router, not the backend, which sets `cpu_ms` in the fork.
  - `scripts/preview/`: upstream's internal-worker tier sits beside the fork's
    standalone-gatekeeper filter, Access secrets and browser-binding rebuild.
  - Fork fixtures: `AdminSettingsView` gains `snapshotSharingEnabled`; the fork's
    `ObserverConfigModal` test (still inside upstream's test file) passes the new `subject`.
    `__tests__/fixtures.ts`' `openFakeOverseer` returns a real `SharingManager` whole (upstream's
    new `gadget-snapshot` test passes one); only plain-object fakes get the fork's preflight stubs.
  - `reviewedSurvivors`: the two 2026-11-18 acks no longer matched and were dropped; one added for
    the live UI-bundle reader in `overseer.ts` (upstream #1173 kept the same three uses the fork has).
- **Seams added by the 2026-11-18 sync (foundation `941b36e9`).**
  - `overseer.ts` `runAlarmTasks`: upstream #1184 made the alarm's work one run that may span
    invocations (each held open for at most `ALARM_HANDLER_BUDGET_MS`, then re-armed at once), and
    moved the after-the-last-retry wake-up from `#runAlarmTasksOnce`'s `finally` into
    `runAlarmTasks`'s `catch`. The fork's `guardWillGiveUp` condition (see "Alarm guards") moved
    with it, unchanged. A handed-off invocation returns normally, so the guard counts it as a
    success and its flood detector sees one run per budget.
  - `user.ts` `saveFile` (upstream #1178, save a gadget's export to a connected account): it calls
    `#assertResourceEnabled` like the two mints; the fork passes the account's
    `autoProvisioned` flag as `getGatekeeperClassFor()` does, or the opt-in check would refuse
    every save through an ambient account (see "Gatekeeper resources are opt-in").
  - Admin workspace and user inspection (upstream #1026, #1066): adopted as is. The view is
    metadata-only, audited, and gated by the admin-set `adminWorkspaceAccess`; it does not consult
    the fork's owner-only tier (`prohibitWorkspaceSharing`), which governs sharing with
    collaborators, not deployment admins. See Open questions.
  - Imports, storage-schema fields (`createdAt`/`titleRev`/`directoryRev` beside
    `prohibitWorkspaceSharing`), `ADMIN_SETTING_METHODS` (`setAdminWorkspaceAccess` beside the
    fork's voice/preset setters) and the `AdminApi` doc comments keep both sides. Fork
    `AdminSettingsView` fixtures gained `adminWorkspaceAccess`.
  - `reviewedSurvivors`: the six 2026-11-17 acks no longer matched and were dropped; two acks
    added for #1187 false positives (see the file).
  - Upstream tests edited for fork divergences: `admin-workspace-view.test.ts` (its
    `ObserverBindingNeed` constants carry the fork's `ambient` field), `connection-creator.test.ts`
    (a collaborator's `withClient` open adds a real `workspace` grant, since the fork's `open()`
    re-checks `getEffectiveAccess` after its last handoff guard), and `worktrees.test.ts` (the
    fold's failed pull reports the fork's categorical message, not the remote's; see "Git pull
    failures are reported categorically"). The fork's `authorized-collaborator-bookkeeping.test.ts`
    stubs `syncDirectory`, which now reads the owner's profile on open, as upstream's tests do.
- **Seams added by the 2026-11-17 sync (foundation `30df0fb5`).**
  - Resource policy by stable type ID (upstream #1031): see "Gatekeeper resources are opt-in"
    below. Kernel lines: `admin-config.ts` (`enabledResourceTypeIds` parse/lowercase/reader,
    the opt-in `isResourceDisabled`/`filterEnabledResources` with a trailing `ambient`),
    `admin-settings.ts` `setResourceEnabled` (upstream's catalog lookup, then the inverted
    allow-list edit), and `user.ts` callers threading `ambient` after upstream's new
    `advertisedResources` argument.
  - `overseer.ts` `requestConnection`: the fork's connector-side `resolveGatekeeperResource()`
    now runs beside upstream #1031's explicit `resourceTypeId`. A connector reading is adopted
    only when no type was named, when it refuses the URL, or when it agrees with the named type;
    a connector-resolved URL then skips upstream's pattern-mismatch check (the connector exists
    for URLs the pattern grammar cannot read). Without this the connector could have overridden
    an explicit type and bypassed upstream's mismatch refusal.
  - `ConnectInitiator` threading (see "Connect links are bound…"): upstream #1031 renamed
    `connectAccount`/`ensureAccountResources`/`ensureResources` arguments to `resourceTypeIds`;
    the fork's trailing `initiator` is re-applied on each, and in the Cloudflare, Microsoft and X
    gatekeepers' `ensureResources`/`setCallback`.
  - `GadgetUI.tsx`: upstream #1143 moved the frame's console and Escape reports from
    `postMessage` to RPC on `GadgetFrameRoot`; the fork's idle-lease `activity` signal stays a
    `postMessage` (the one remaining branch of `handleMessage`).
  - `GadgetEditor.tsx`: upstream #1148 split the selected chat into `workingChatId`/`shownChatId`
    and moved `isAgentActive` onto `paneChatId`; `useWorkspaceIdle(isAgentActive)` and
    `useInitialVoiceChat(id, workingChatId)` now follow that definition, and `ChatInterface` gets
    `initialVoice` beside upstream's `codeChatId`/`returnChatId`.
  - `reviewedSurvivors`: the four 2026-11-14 acks no longer matched and were dropped; six acks
    added for false positives (see the file).
  - Approval summaries vs upstream #1112 (chat notifications on first participation): the fork's
    approval-continuation summary is stored as a `message` authored by the approver, so upstream's
    `isChatParticipation` read it as that user's first participation (enabling notifications on
    approval, which #1112 deliberately avoids) and counted it as their unread message.
    `src/fork/approval-continuation.ts` now exports `isApprovalSummaryMessage`/
    `isUserChatParticipation`; `overseer.ts` uses the latter at its three participation checks and
    excludes summaries in its local `isCountableChatMessage` (one clause). Upstream's
    `workshop-chat-notifications.test.ts` approval case pins it unchanged.
  - `AdminPage.tsx` `handleResourceToggle`: upstream #1031 added a refresh after a successful save
    (with a "saved, but could not refresh" toast) beside its error-path refresh; the fork already
    refreshes once in `finally`, after the row stops being busy, so a failed write rolls back
    (B-PARENT-004/005). Resolved to that single refresh, with upstream's toast when the write had
    succeeded. Upstream's `AdminPage.test.tsx` "refresh fails" case now fails both attempts, since
    the fork's `reloadResources()` retries once.
  - `admin-settings.ts` `isCatalogConflict` (fork AI executor): upstream #1152's workerd
    1.20261113 delivers a remote error over Workers RPC as a plain `Error` whose message starts
    with the original name, so the name/stack test no longer matched and a profile revision
    conflict surfaced as "service unavailable". It now also checks the message prefix
    (`ai-executor-admin-rpc` integration test). Fork test fakes of the Overseer's `users`
    namespace also gained `idFromName`, which #1112 calls when a message is stored.
  - `ChatInterface.tsx` effort selector: its mount-time `getModelReasoning` read returns early with
    no `authenticatedApi`, as upstream's new `ChatInterface.codeChat.test.tsx` renders without one.
- **Seams added by the 2026-11-14 sync (foundation `9e8acadb`).**
  - `overseer.ts` `#resumeAgent`: upstream #1128 split the `wait.pending || isPreparingChatMessage`
    return in two (the second now calls `staysStopped()`); the fork's approved-action summary
    follows both, unchanged.
  - `overseer.ts` `createShareLink` and `sharing.ts` `createShareLink`: upstream #1126 added
    `default` links, where a repeat request stores the new key as an alias of the caller's existing
    default link. The fork's sharing-prohibited refusal stays first in the Overseer, and
    `beforeAuthorityExpansion()` runs before both writes (the alias is a new bearer key too).
  - `api.ts` / the denying Overseer: upstream's `readBlob` (#863) and the `ChatMetadata`
    `spawnerId`/`awaitingDecision` fields (#1128) sit beside the fork's
    `uploadChatAttachment`/`deleteChatAttachment` and `reasoningEffort`/`promptRef`.
  - Spreadsheet download name: upstream #1133 moved chat-attachment downloads out of
    `ChatInterface.tsx` into `features/chat/attachments/AttachmentViewer.tsx`. The fork's
    `attachmentDownloadName()` (in `attachmentFormatting.ts`; saves a converted spreadsheet as
    `<name>.summary.md`, since its stored bytes are the summary, not the workbook) is now one call
    there, and `attachmentFile.ts`'s `AttachmentFile` gains an optional `convertedFrom`.
    `ChatInterface.tsx` no longer carries any of it. Retire when upstream converts attachments
    itself or stops storing a summary under the original name.
  - Always-on recipient requirements: upstream #1126 moved the share dialog's
    "Recipients must prove…" list into a Protected-resources panel (`ProtectedResourceList` in
    `ShareModal.tsx`). The fork's ` (always on)` suffix for ambient requirements and the
    explanatory line under the list are re-applied there; the fork's test in
    `ShareModal.test.tsx` opens the panel first. Superseded by the 2026-11-24 sync: both now live
    in fork-owned files and `ShareModal.tsx` carries nothing of the fork's.
  - `overseer.ts` `applyPendingAction`: upstream #1118 opens with `using _decision =
    claimDecision(record.id)`; the fork's `assertNoRevocationPending()` fence moved above it, so a
    revocation or deletion in flight is refused before any decision is claimed (and
    `knitli-deletion-fence.test.ts` exercises the fence, not the claim).
  - `integration-tests/__tests__/workshop-lifecycle.test.ts`: the fork's `assertDeletionRestart()`
    (it observes the deleter's session being severed, since the fork's revocation restart holds the
    input gate) still accepted the old "removed collaborator" reason; upstream's `deleteSelf` has
    restarted with "…because the workspace was deleted." since `e39537b4`. Only a race exposes the
    reason text, so this failed intermittently (first seen on PR #93's CI). The list now accepts the
    deletion reason and rejects the collaborator one.
  - `reviewedSurvivors`: the Google fingerprint ack no longer matched and was dropped; four acks
    added for false positives (see the file).
- **Seams added by the 2026-11-13 sync (foundation `769474eb`).**
  - `worktree-session.ts` `writeBytes`: upstream #1081 rechecks writability after a re-root, around
    the fork's blindfold refusal and pre-write schema validation; upstream's post-write
    `validateCodeChangeSchema` stays dropped (the fork validates before the blob is stored).
  - `user.ts` `createResourceGatekeeper`: upstream #1106 validates a suggested `configuration`
    first; the fork's ambient-vendor `#assertResourceEnabled(..., ambient)` follows.
  - `ChatInterface.tsx`: upstream #1119/#1124 made the remembered model per-user and server-synced
    (`getStoredSelectedModel(userId, ...)`, `modelsLoading`); the fork's initial-voice model choice
    passes `userId` through, and the prompt-option load sits beside upstream's model load (reading
    `authenticatedApiRef`, as upstream's does).
  - `GadgetEditor.tsx`: upstream #1121's `isAgentActive` already requires a selected chat, so
    `useWorkspaceIdle(isAgentActive)` dropped the fork's own guard.
  - `GadgetUI.tsx`, `useWorkspaceOpen.ts`: upstream #1116's `await gadget` and reopen backoff sit
    beside the fork's pause waits, do-reset reopen and heartbeat; the fork's deferred `giveUp` timer
    sets upstream's `{ message }` error shape. The fork's do-reset tests still live in upstream's
    `useWorkspaceOpen.test.tsx` and conflicted again; moving them to a fork-owned file is the next
    cheap win.
  - Upstream test fakes extended additively, as the other `ChatInterface.*.test.tsx` fakes are:
    `ChatInterface.activity.test.tsx` (new upstream, #1121) gets a stable `authenticatedApi` with
    `getModelReasoning`/`listLibraryBlueprints` and `listPromptPresets` on its overseer;
    `useWorkspaceOpen.test.tsx`'s `openOverseer` gets `getMetadata` for the fork's heartbeat.
  - `worktree-replica.test.ts` (new upstream, #1081) opens gatekeeper sessions on connection 7
    without a record; the fork's `assertGatekeeperObserverReadiness()` gate in
    `openGatekeeperSession` refuses a missing connection, so the test seeds `{id: 7}`. The fork's
    `knitli-workspace-audience` fake gains upstream's `sessionWatchers`, and two fork tests'
    `capnweb-validate` mocks gain `skipRpcValidation` (now used by `worktree-session.ts`).
  - Upstream #1081's native Git test bundles `agent.ts` with plain esbuild, which cannot load a
    binding `.txt` import. `agent.ts`'s fork import of `fork/workbook-agent.ts` reached
    `workbook-upload.ts`'s `workbook-binding.txt`; `fenceUntrustedFileName` moved beside
    `UNTRUSTED_SPREADSHEET_NOTICE` in `chat-attachment-workbook.ts`, so `workbook-agent.ts` no
    longer imports `workbook-upload.ts`. Keep fork modules that upstream files import free of
    `.txt` imports.
  - `reviewedSurvivors`: all 31 acks no longer matched and were dropped; one added for
    the Google gatekeeper's simulation-cache fingerprint field (upstream's own copy keeps it).
- **Seams added by the 2026-11-12 sync (foundation `34412000`).**
  - `overseer.ts` `#resumeAgent`: upstream #1092 moved the resume-budget clear out of the resume path
    and into `commitAgentStep` (a persisted step is progress). The fork's approval-continuation
    recovery (`recoverApprovalTurn`, the approved-waiters fall-through and the summary message) still
    sits before `#runAgentTurn`, but no longer clears `resumeAttempts` itself: neither the summary
    message nor a suspend counts as progress, and a suspend deletes the execution row anyway.
  - Upstream #1086 dropped `authorizeWebFetch`'s `mayRequestApproval` argument; the fork had no
    caller or test of it, so nothing re-applied.
- **Seams added by the 2026-10-30 update (foundation `0483e888`).**
  - `fork/reasoning-levels.ts`: `APP_PROVIDER_PI_SHAPE` is keyed by every `AiModelConfig["provider"]`, so
    upstream #935's `cloudflare-auto-router` needed an entry (the typecheck catches a new provider).
    Auto Router declares `reasoning: false` upstream, so it resolves to no levels (`null`).
  - `server.ts`/`admin-settings.ts` import lines: upstream's list (it dropped `AiModelProvider` from
    `server.ts`; #935 added `MAX_ALLOWED_MODELS`/`isAllowedModelName`) plus our `ModelReasoningInfo`,
    `WebPushSubscriptionInfo`, `SESSION_IDLE_CLOSE_CODE` and `enabledResourcePatterns`.
  - Upstream #875 reshaped `notification-service` calls in `user.ts` (`#notificationSubject`); our single
    `deliverWebPush()` call in `publishNotification()` is untouched.
- **Seams added by the 2026-10-27 sync (foundation `fd624bcd`).**
  - Upstream #895 renamed the `AuthenticatedApi` gadget methods to workspace names (`openWorkspace`,
    `newWorkspace`, `newWorkspaceFromBlueprint`, `listWorkspaces`), the gadget metadata types to
    `WorkspaceMetadata*`, the open-gadget error-code family to `OPEN_WORKSPACE_*`, and the User DO
    methods (`getWorkspace`, `setWorkspaceLastActive`,
    `recordSharedWorkspaceOpen`, ...). Fork code and tests were renamed to match; the fork-owned
    `collaborator-bookkeeping.ts` option followed. The integration-test session's own `openGadget`
    is not that API and keeps its name.
  - `server.ts` import line: upstream's list plus `ModelReasoningInfo`, `WebPushSubscriptionInfo`,
    `SESSION_IDLE_CLOSE_CODE`. `api.ts` keeps `WebPushSubscriptionInfo` beside upstream's
    `WebPushSubscription` (different shape, different RPC), and `SESSION_IDLE_CLOSE_CODE`.
  - Upstream's root `AGENTS.md` became an index of per-package guides; the fork paragraph sits above
    it, and the `#enforceGatekeeperResourcePolicy()` sentence moved to `workshop-backend/AGENTS.md`.
  - `reviewedSurvivors`: acks added for four false positives (a test constant, a private
    skill-parsing method and two DOM style properties; see the file); the stale `isWorktreeId` ack was dropped.
- **Seams added by the 2026-10-23 sync (foundation `ec22b00`).**
  - `overseer.ts` `openGatekeeperSession`: upstream's agent-spawner queue choice
    (`AgentSpawnerQueueImpl` vs `ApprovalQueueImpl`, #808) sits between our two collaborator-coverage
    checks. `spawnAgent`/`spawnCallableAgent` moved to that queue class and are upstream's again.
  - `overseer.ts` turn teardown: upstream's `cacheWarmer.start(...)` (#738) runs before our
    `willResume` check, and `runAgent` now returns the last request while still taking our
    `RunAgentOptions`.
  - `AgentSpawnerQueueImpl.#createSpawnedChat` wraps the creator's User DO stub in `wrapUserDo()`:
    upstream #808 moved the code and dropped the wrapper its `restartIfLoopLimited` recovery needs
    (one line; drop it once upstream restores it).
  - `workshop-backend/cloudflare.config.ts` carries upstream's `CF_VERSION_METADATA` beside our `ASSETS`;
    `scripts/release/manifest-lib.ts` keeps `send_email` beside `version_metadata`.
  - `server.ts` import line: upstream's list plus `ModelReasoningInfo`, `WebPushSubscriptionInfo`,
    `SESSION_IDLE_CLOSE_CODE`. `reviewedSurvivors`: ten acks no longer matched and were dropped; one
    added for `isWorktreeId` (upstream's own helper).
- **Seams added by the 2026-10-21 sync (foundation `a679442`).** Each is a place where our code now
  sits inside an upstream change; re-check them when upstream next touches the file.
  - `overseer.ts` turn teardown: the approval-continuation resume is kept and everything else ends
    through upstream's `#finishAgentTurn(chatId, {aiModel, initiator, initiatorUserId})`, so queued
    steers (#809) still reach the next turn. `sendChatMessage` skips the steer path when
    `hasSpeech` is set, so a speech message keeps its marker and prompts instead.
  - `adminTab.ts`: `ADMIN_TABS` carries our `openapi`, `executors` and `voice` tabs beside
    upstream's, because the tab now lives in the URL. `AdminPage.tsx` keeps `openedConnectorManagement`.
  - `GatekeeperModal.tsx`: our always-on/ambient logic rides on upstream's card model
    (`awaitingGrant`, `resources`); `initialResourceUrlPattern` still picks the pre-filled type.
  - `gatekeeper-context/src/library-read.ts`: the private-collection attribution of the top-level
    listing now reads `listPrivateLibrary()`, since upstream dropped the cached enabled set.
    2026-11-03 sync (upstream #881/#896): reads report collections as `subresources` for the kernel
    ledger to check, so the same listing now reports its private collections that way (upstream
    still reports none for the top-level listing); `library-read.test.ts` pins it.
  - `overseer.ts` observer admission (2026-11-03, upstream #881 `ObserverLedger`): `ensureObserver`
    keeps the fork's per-profile serialization and `admittedAs` stamp around upstream's
    ledger-based body (`observerScope()`, scope-change re-passes). Where upstream returns early for
    a profile with no in-scope connection, the fork still persists an empty observer record so the
    attestation and later scope expansion can see that collaborator. `authorizeObservation` is
    upstream's ledger callback plus the owner-only tier (`prohibitWorkspaceSharing` check and latch)
    and the `runRevocationCleanup` routing for the `ownerInvitesOnly` latch.
    `#prepareChatMessage` takes upstream's `chatId` before the fork's `hasSpeech`/`allowEmpty`.
  - `rateLimitedCapability.ts`: retired in the 2026-11-25 sync. Upstream #1267 adopted the fork's
    disposal behaviour, so the file is byte-identical to upstream again and
    `rateLimitedCapability.fork.test.ts` is deleted.

### Credential mutation transaction hook

- **Where:** `packages/gatekeeper-kit/src/credentials.ts`, existing credential tests, and fork-owned `packages/gatekeeper-kit/__tests__/workerd/credential-mutation.test.ts`.
- **What:** Optional synchronous `mutation(change, apply)` encloses complete connect, refresh/rotate, legacy publication, and clear writes once. The default calls `apply` directly; lazy identity/connection initialization and empty migration reads retain upstream behavior. Upstream #460's generation fencing and publish/commit split are preserved inside the hook rather than replaced by it.
- **Why:** Hosted Account credential publication must share its real storage transaction with generation and enrollment receipts, including rollback after credential writes. Source and existing tests remain upstream-audited; only the exact new test path is fork-owned.

### OpenAPI host protocol (retired 2026-09-12)

The authenticated host binding, connect authority, approval registration, deferred blueprint
setup and their fixtures were removed once knitli-site's native OpenAPI connector
(`apps/os/packages/gatekeeper-openapi`) shipped on the ordinary vendor/account protocol.
`scripts/fork/openapi-host-retired.test.ts` fails if any of it comes back. DO storage rows those
features wrote are left in place; typed-storage ignores undeclared collections.

### Connect links are bound to the initiating Access identity in seven of sixteen hand-rolled gatekeepers

- **Where:** `packages/observability/src/fork/connect-initiator.ts` (fork-owned), called from the
  `fetch` handlers and `UserAccount` classes of `packages/gatekeeper-{github,linear,email,cloudflare}`,
  and from the `handleMcpHttpRequest` options in `packages/gatekeeper-{mcp,mcp-portal}`.
- **What:** the Workshop attaches `{ initiator: { email } }` to every connect and reconnect
  (knitli-os#25). Each gatekeeper's account stores it beside the connect nonce, carries it across
  the OAuth stage where there is one, and the HTTP routes refuse a browser whose own Cloudflare
  Access assertion names anyone else — 403, `WRONG_ACCOUNT_HTML`, logged as
  `connect.initiator.mismatch`. Every added parameter is optional and trailing, so an upstream
  caller that passes nothing behaves exactly as before.
- **Why:** the connect URL's nonce was the whole authorization. Anyone who obtained the link —
  a forwarded message, a shared screen, a shoulder — could complete the connection into the
  initiating user's account. #25 closed it for the MCP family and the OpenAPI connector; this
  closes it for seven of the gatekeepers that hand-roll their own account Durable Object.
- **Scope, and the nine that are deliberately not fixed:** sixteen gatekeepers hand-roll that
  account shape. Seven are fixed — `gatekeeper-{github,linear,cloudflare,email,microsoft,x,pagerduty}`,
  the ones this installation uses (pagerduty from the 2026-11-11 sync, upstream #1050, with the kit
  `putInitiation` pattern: `initiator` rides the nonce record, `initiatorMatches()`, and
  `refuseForeignBrowser()` above the authorize redirect and the callback). The other nine —
  `gatekeeper-{google,confluence,gitlab,notion,slack,supabase,spotify,zoominfo,homeassistant}` — are left exactly as upstream wrote them, by the repository owner's
  explicit decision on 2026-09-12, because this installation does not use them; their connect links
  are still good for whoever holds the nonce. That decision is recorded as `OUT_OF_SCOPE` in
  `scripts/fork/connect-initiator-enforced.test.ts`, which discovers the hand-rolled set from source
  rather than trusting a hardcoded list: a seventeenth that appears in neither list fails the suite,
  so adopting one of the nine forces the fix rather than inheriting the gap silently.
- **Scope expansion too, not only connect:** `GatekeeperUserImpl.ensureResources` mints a reconnect
  link when a connected Cloudflare account is missing an observability scope, and it was the one
  link-minting route left unbound among the four fixed vendors. `GatekeeperUser.ensureResources`,
  `UserDurableObject.ensureAccountResources` and the `AuthenticatedApi` RPC now thread the initiator
  the way `connectAccount`/`reconnectAccount` already did. The other vendors' one-parameter
  `ensureResources` implementations need no change *to keep compiling or working*: TypeScript allows
  an implementation to declare fewer parameters than its interface, and capnweb-validate truncates
  an argument the target does not declare (the same shape `reconnect({initiator})` already relies
  on). That is a compatibility guarantee, not a security one — `gatekeeper-google` and
  `gatekeeper-slack` also mint their own unbound reconnect links from `ensureResources`, and remain
  so under the same owner decision recorded above, not because the bug doesn't apply to them.
- **Known cost:** fail-closed. A gatekeeper with no `CF_ACCESS_AUD` refuses every *bound* link,
  including one issued moments before a deploy that removed the variable. Links issued without an
  initiator (a deployment with no Access; everything `integration-tests` issues, since
  `packages/integration-tests/src/harness.ts` sets no `CF_ACCESS_AUD` on the backend) are
  unaffected.
- **Upstream-preserving default:** `initiatorAllows(undefined, …)` is `true` and every new
  parameter is optional, so an unchanged upstream caller sees identical behaviour — proven by the
  "lets anyone finish a link the host did not bind" and "still redirects an unbound link" cases in
  `packages/mcp-shared/__tests__/fork/connect-initiator.test.ts` and each gatekeeper's workerd suite.
- **Structural-only for email:** `packages/gatekeeper-email` has no test harness, so its guard is
  pinned by `scripts/fork/connect-initiator-enforced.test.ts` rather than a behavioural test.
  Standing a workerd project up for that package is the follow-up.
- **`jwtVerify` algorithms are pinned** in `packages/observability/src/access.ts`
  (`CF_ACCESS_JWT_ALGORITHMS`), read from the live certs endpoint on 2026-09-12.
- **Coexists with upstream's token-bound handoff (adopted 2026-09-14):** upstream #464/#473 replaced
  the bearer completion URL with a ticket the popup redeems over the initiator's own session plus a
  browser-held nonce. The fork adopted that flow wholesale and kept this guard in front of it: the
  HTTP route still 403s a foreign browser before any code exchange or staging happens, so a leaked
  link fails at the gatekeeper instead of merely failing to redeem at the Workshop.

### Prompt presets + reasoning controls

- **Where:** `packages/workshop-backend/src/fork/reasoning-levels.ts` and
  `packages/workshop-backend/src/fork/prompt-files.ts` (fork-owned policy), seam-scale Tier-2
  hooks in `workshop-backend` (`agent.ts`, `overseer.ts`, `worktree-session.ts`, `user.ts`,
  `admin-config.ts`, `admin-settings.ts`), additive RPC in `workshop-shared/src/api.ts`, and
  `packages/workshop-frontend/src/features/chat/controls/` (Tier-1) plus `ChatComposer`/
  `ChatInterface`/`AdminPage` wiring.
- **Introduced:** `9e6a3a6f` (slice 0: reasoning resolver), `754e19c5` (slice 1: per-chat
  effort), `6e40c955` (slice 2: admin presets + swap), `119df7fe`/`d68f699a`/`5163d1d1`/
  `8e0c3cc7` (slice 3: prompt files, marking, pins, selector).
- **What:** per-chat reasoning-effort override threaded into the stream options (fixing the two
  cloudflare `makeHandle` branches that dropped `thinkingLevelMap`); deployment prompt presets
  (admin CRUD, mirrored to KV) that swap the static system slot with a cache-break warning;
  and the `PROMPT.md` convention: a gadget whose head carries a root `PROMPT.md` publishes a
  prompt-marked blueprint, hidden from the agent's blueprint list, selectable as a chat prompt
  pinned to its commit/version. The agent is blindfolded to prompt files everywhere it could
  see them (file tools with missing-file error parity, listings, replay, user-change diffs,
  blueprint notes, worktree grep/diff) while the author-visible copies keep working.
- **Why:** the gadget-assuming system prompt confuses workspace models asked to do anything
  else, there was no prompt selection UI, and the parameter-sensitive Workers AI models need
  per-turn effort control. Unset chats run the legacy prompt byte-identical; unmarked content
  behaves exactly as upstream.
- **Known cost:** none observed; the blindfold is covered by sabotage-proven tests
  (`knitli-blindfold`, `knitli-prompt-blueprints`, `knitli-prompt-refs`), and the gadget-kind
  prompt pin has no selection UI yet (backend-ready; the selector offers admin presets and
  library prompt blueprints).
- **2026-09-22 sync:** upstream #493 moved the compaction loop inside `runAgent`
  (`runAgentPass` + `loadChatHistory`/`commitChatCompaction` hooks), so the turn options now
  thread through a trailing `RunAgentOptions` parameter on both; upstream #513's unpinned-read
  rewrite moved the replay-diff blindfold onto the new loop and renamed the pin-base
  `WorktreeTurnAccess` hook the tests fake. The `knitli-*` turn harnesses now supply
  history via `loadChatHistory`.
- **2026-09-25 sync:** upstream #494 extracted the worktree grep scan into shared `grep.ts`
  and added the agent `grep` tool plus `readFile` windows; the fork's `#grepFiles` was deleted
  and its three blindfold guards moved into `scanWorkpieceForGrep`, which blindfolds the new
  agent tool too (the `knitli-blindfold` grep cases pin the shared scan through the binding).
  Upstream #522's `sawRevertedContent` replaced the replay's message-status check under the
  blindfold, and upstream #556's pi 0.87.1 renamed `shouldStopAfterTurn` to `finishTurn` — the
  effort spread is kept, since pi still forwards the whole loop config into stream calls
  (verified against 0.87.1's `streamAssistantResponse`).
- **2026-09-26 sync:** upstream #570 added `assertMayModifyWorkpiece` to `writeFile`/`editFile`;
  the prompt-file blindfold now runs right after it. Both refusals are independent of the
  filename, so the order discloses nothing about prompt files.
- **2026-09-30 sync:** upstream #572 replaced the hand-added model API with the redacted
  form (`addModel`/`getModelConfig`/`updateModel` over `RedactedAiModelConfig`), adopted
  wholesale; the fork's `getModelReasoning` sits beside it unchanged. Upstream #595 wrapped
  the turn body in `traceAgentTurn`; the effort/prompt-ref reads and `runAgent` options are
  re-applied inside the traced callback.
- **2026-10-04 sync:** upstream #609 sends the system prompt as static + dynamic blocks
  (`SystemMessage` with `content`/`sections`); the preset swap now feeds slot 0 of that form,
  so each preset is its own cache prefix and the `knitli-chat-prompt` prefix assertions hold
  unchanged. Upstream's pi 0.99 compat work added its own `supportsReasoningEffort` after the
  catalog spread; the fork's pre-spread twin was deleted (catalog-wins became force-true —
  a preset effort can no longer be silently vetoed by catalog data). Upstream #611's
  `SelectedModel` object form is adopted in the composer tests; #616's gateway-model
  management is disjoint (chat LLMs vs speech models), and `getModelReasoning` was ported
  onto the new `#resolveModel` helper.

### Gatekeeper resources are opt-in (`enabledResources`, `enabledResourceTypeIds`)

- **Where:** `AdminConfig` in `packages/workshop-backend/src/storage-schema/admin-settings-storage.ts`,
  `normalizeAdminConfig`/`parseAdminConfig`, the `AdminSettings` resource toggles, and the
  `isResourceDisabled`/`filterEnabledResources` readers
- **Introduced:** #24
- **What:** upstream's `disabledResources` (opt-out: unlisted is on) is replaced by
  `enabledResources` (opt-in: unlisted is off). Vendor ids lowercase on the way in.
- **Why:** this deployment starts every gatekeeper resource off until an admin enables it.
- **2026-09-22 sync:** upstream #474 extracted `normalizeAdminConfig` around the opt-out field;
  the fork re-pointed it at `enabledResources` (plus `promptPresets`, which the shared normalize
  would otherwise drop for both the KV-mirror and AdminSettings read paths).
- **2026-09-30 sync:** upstream #586's admin-policy test provisions its account ambiently
  and expects resource refusal at minting; the fork keeps the ambient exemption (next entry) and
  adapts the test to connect a regular account for the resource assertions instead.
- **2026-10-04 sync:** upstream #639 moved `AdminConfig`/`DEFAULT_ADMIN_CONFIG` into
  `storage-schema/`; the fork fields (`enabledResources`, `promptPresets`, `voice`) moved with
  it, and the normalize function is the union of the fork parsers with #616's gateway-model
  sanitizers. `disabledResources` now appears nowhere outside comments.
- **2026-10-04 sync, test-import trap:** #639 also moved `ADMIN_CONFIG_KEY`,
  `FEATURED_BLUEPRINTS_KEY`, and `serializeFeaturedBlueprints` out of `blueprint-archive.ts`
  without a re-export. Backend `tsconfig`s only include `src`, so the stale imports in eight
  fork test files passed `tsc` and became silent `undefined`s at runtime (the bundler does no
  link-check). After any upstream move, grep the fork's test files for imports from the old
  module — a green typecheck does not cover them.
- **Upstream integration tests edited for it (2026-11-11 sync):** `github-observers.test.ts` (new
  upstream) gets the one-line `enableBoundGatekeeperResources(harness)` call every sibling suite
  carries. `workshop-admin-audit.test.ts` pins the audit excerpt of a value past the cap through
  `enabledResources`: no single pattern passes the cap (2 KiB each), so it enables five near-limit
  patterns and asserts the fifth's before/after excerpts (offset 100 before the lists' first
  difference), then disables them; upstream's version disables one 12,000-character pattern.
- **Upstream integration tests edited for it (2026-11-13 sync):** `google-drive-comments.test.ts`
  and `google-drive-sharing.test.ts` (new upstream, #1065/#1068) get the same one-line
  `enableBoundGatekeeperResources(harness)` call.
- **2026-11-17 sync (upstream #1031, stable resource type IDs):** upstream keyed admin policy
  by vendor-scoped type ID (`disabledResourceTypeIds`), kept `disabledResources` as legacy
  patterns, and made `setResourceEnabled(vendorId, resourceTypeId, …)` accept only an advertised
  type (or clear an existing legacy entry). The fork mirrors that shape, inverted:
  `enabledResourceTypeIds` beside the legacy `enabledResources`; a resource is on when its ID
  (`getResourceTypeId`) or its exact current pattern is listed; editing a vendor upgrades exact
  legacy matches to IDs. Deliberate differences from upstream: an unmatched legacy entry fails
  closed by enabling nothing, so the fork has no `unresolvedResourceRestrictions` and no
  "Unavailable resource type" rows (upstream needs both because an unmatched opt-out restriction
  must keep the vendor blocked); an unbound vendor's stale entries can still be removed; the
  per-vendor cap and config-size cap still apply when enabling. The fork's 2 KiB pattern cap and
  `URLPattern` validation were retired: the setter no longer stores admin-supplied patterns.
  Rollback note (upstream `docs/gatekeeper-resource-types.md`): a Workshop that reads only
  `enabledResources` would turn ID-enabled types *off* — fail-closed, unlike upstream's case.
  The fork's allow-list unit tests moved out of upstream's `admin-config.test.ts` into fork-owned
  `__tests__/knitli-resource-allow-list.test.ts`. Upstream tests edited for it:
  `resource-type-identity.test.ts` (two migration cases restated as allow-lists, and the
  "blocks the vendor" expectation inverted), `resource-creation.test.ts` (the two stable-ID admin
  cases restated for opt-in; the discovery fake user gains a null `resolveGatekeeperResource`),
  `admin-settings-audit.test.ts` (records enabling, not disabling), `AdminPage.test.tsx` (the
  fork's `promptPresets`/`voice` view fields), and integration `workshop-admin-audit.test.ts`
  (audits `enabledResourceTypeIds`; upstream moved the long-value excerpt case to
  `restrictedWebFetchHosts`, so the fork's five-pattern variant is gone).
- **2026-11-18 sync (upstream #1178, `saveFile`):** the third `#assertResourceEnabled` caller
  threads `autoProvisioned` as the mint does; a save to a type the admin has not enabled is
  refused before the file is read.

### Ambient-provisioned accounts bypass resource policy at minting

- **Where:** `getGatekeeperClassFor()`'s policy calls in `packages/workshop-backend/src/user.ts`
  (pass `account.autoProvisioned`), `createResourceGatekeeper()`'s (passes the vendor's
  `autoProvisionsAccount`, since a creation names no account), the `ambient` branch of
  `isResourceDisabled()` in `packages/workshop-backend/src/admin-config.ts`, and the matching
  bypass in `filterEnabledResources()` for listings.
- **What:** an account provisioned without an OAuth flow skips the resource-allowance check when
  a capability is minted, and its resources list unfiltered. Vendor-level checks still apply: a
  disabled gatekeeper, or an ambient vendor the admin set to "disabled", is refused the same way.
- **Why:** auto-provisioning vendors have no resource toggles — the admin UI offers the
  disabled/optional/enabled mode instead — so there is nothing to check an ambient account's
  binding against. Refusing instead would make ambient minting un-enableable with no UI recourse.
  The fixture's test vendor is auto-provisioning, so the suite mints through this exemption
  everywhere it provisions ambiently.
- **2026-09-30 sync:** upstream #586's admin-policy test provisions ambiently and expects resource
  refusal at minting; the test now connects a regular account for the resource assertions (the
  ambient mechanism there was harness convenience, not what the test pins).
- **2026-10-10 sync:** upstream #694 added a second mint-time policy assert
  (`#assertResourceEnabled`, called from `getGatekeeperClassFor` and the new account-less
  `createResourceGatekeeper`) that takes no ambient flag. Under upstream's opt-out check that is
  correct; under the fork's opt-in check it refused every ambient mint, so the fork threads
  ambience through both callers. The admin-policy test's new creation hunk is adapted the same
  way the minting assertions were: a disabled pattern still blocks a regular account's mint,
  while the ambient-vendor creation queues.

### Worktree commits require full 40-hex SHAs (retired 2026-09-26)

Upstream #570 adopted the same rule: `GitCache.resolveCommitId()` accepts only 40 lowercase hex
digits and never expands a prefix, on the same bearer-capability reasoning. The fork's version, its `formatExceptions` entry for
`worktree-binding.d.ts` and its prompt/doc wording were dropped in the 2026-09-26 sync
(`worktree-binding.d.ts` is byte-identical to upstream again). One behavioural difference goes
with it: the fork lowercased its input, upstream refuses an uppercase id. The fork's
`rejects another chat's commit prefixes before reading or creating a worktree` case stays in
`worktrees.test.ts`, re-pointed at upstream's error, since it also pins that the refusal
happens before any object read.

### Thin-pack delta bases are scoped to the pulling gatekeeper

- **Where:** `WorkspaceGitCache.consumePackFromGatekeeper()`'s `resolveBase` in
  `packages/workshop-backend/src/git-cache.ts`, via the fork's `#isVisibleToGatekeeper()`, which
  `readForGatekeeper()` shares
- **Introduced:** `3ddf0bb6`
- **What:** upstream resolves a thin pack's external delta base from any locally stored object.
  The fork resolves it only when that object is `onRemote` or `pendingPush` for the pulling
  gatekeeper -- exactly what `GitCache.get()` would serve it -- and otherwise leaves the base
  unavailable, so decoding fails.
- **Why:** naming a base OID is not proof of possession. A gatekeeper could send a copy-only
  delta against another connection's (or a local-only) object and have its bytes attributed to
  itself, reading content it was never given.
- **Test:** `thin-pack gatekeeper isolation` in `packages/workshop-backend/__tests__/git-cache.test.ts`.
- **At sync:** Tier 2. If upstream reshapes the pack decode, keep `resolveBase` behind the same
  visibility check as the scoped read view.
- **2026-11-13 sync:** upstream #1081 added `selfContained` packs (bases must come from the pack
  itself) and a null `gatekeeperId` for a worktree replica's submission. Both checks now apply:
  upstream's `usable()` and the fork's `possessed()`. A null gatekeeper has no scoped view, so it
  borrows a stored base only when the pack is `selfContained` (the one caller,
  `worktree-replica.ts`, always is); otherwise it fails closed.

### Git pull failures are reported categorically

- **Where:** `WorkspaceGitCache.ensureGitObjects()` in `packages/workshop-backend/src/git-cache.ts`
- **Introduced:** `3ddf0bb6`
- **What:** upstream logs the caught pull error and quotes the last one in the exhausted-sources
  error. The fork logs only the event, gatekeeper id, object count and an 8-hex OID prefix, and the
  thrown error names the object by that prefix and asks the user to reconnect the connection
  that provides it, quoting nothing from the remote.
- **Why:** a remote's error message and stack can carry full capability OIDs or response bodies,
  and both the log and the thrown error (which reaches the agent) outlive the request.
- **Known cost:** the agent and the logs no longer say *why* a pull failed; the gatekeeper's own
  logs still do.
- **Test:** `pull failure privacy` in `packages/workshop-backend/__tests__/git-cache.test.ts`, plus
  the exact-message assertions in `worktrees.test.ts` and `worktree-session.test.ts`.

### Optional native OpenAPI SDK publisher (2026-09-22)

`workshop-backend/src/openapi-publisher.ts` and its exact publisher unit/integration test
paths are Tier 1 (declared in the boundary manifest). The existing reviewed module remains
at its standalone path; all publisher policy lives there behind the small `server.ts` seam.
`server.ts`, `env.d.ts`, package dependencies, test configuration, and the workspace lockfile
remain Tier 2: preserve upstream changes and reapply only publisher additions at each sync.

The exact opt-in flag and deployment vendor list expose a stateless JSON MCP endpoint through
existing Access/bearer authentication and owner-only native workspace capabilities. Native
Gatekeeper sessions still own catalog visibility, grants, approvals and execution; the SDK
does not acquire provider credentials or alternate authority. Execution has no outbound
network, bounded request/code/spec sizes, and request-owned callback draining and disposal.
SDK versions stay pinned; schemas containing own `__proto__` keys fail explicitly because
the pinned SDK cannot represent those keys faithfully. This is distinct from the retired
OpenAPI host protocol above and adds no vendor/account protocol or durable session interface.
The facade (`mcp-shared/src/openapi-publisher.ts`) rewrites the message of a pending call for
these chatless callers, pointing them at the Activity panel instead of a chat card; its action
ids are facet-local, not Activity ids.

### Always-on vendors can complete a connection request

- **Where:** `Overseer.getAmbientGatekeeper()`, `Overseer.ambientVendorStatus()` and
  `AmbientVendorStatus` in `packages/workshop-shared/src/api.ts`; their implementations on
  `OverseerClientInterface` (default-deny on `UseOverseerInterface`),
  `OverseerImpl.ownerAmbientVendorStatus()`, and a queue in front of
  `OverseerImpl.ensureAmbientCapsules()` in `packages/workshop-backend/src/overseer.ts`;
  `ProvidedAccountInfo.credentialsValid` in `packages/workshop-backend/src/user.ts`;
  `ownerAmbient`/`addsAmbientToChat` in `packages/workshop-frontend/src/GatekeeperModal.tsx`
- **Introduced:** knitli-os #41
- **What:** when the connection-request accept modal lands on the requested vendor, it asks the
  workspace **owner's** availability (`ambientVendorStatus`: it provisions no capsule; like
  `open()`, it may create the owner's admin-forced auto-provisioned accounts) and, when the owner
  holds a usable singleton account, offers "Add to this chat": the workspace's ambient gatekeeper
  for that vendor (reconciled first via `ensureAmbientCapsules()`) is passed to the unchanged
  `onCreated` -> `acceptConnectionRequest` path, so the chat gets it under the requested binding
  name. Upstream says "nothing to add here" and the request can only be denied. The owner's
  status decides, not the viewer's accounts: the capsule comes from the owner's account. While
  the status is in flight the modal says it is checking -- unless the viewer holds a
  non-singleton account of the vendor, which can't be ambient, so its configurator starts at once;
  an answer that takes over 5 s is treated like a failed query. An owner whose singleton expired keeps
  the chooser's Reconnect, a collaborator is told the owner must reconnect, a viewer whose own
  singleton the owner lacks is told so (as is a collaborator with no account of an
  auto-provisioning vendor the owner lacks -- "ownerAbsent"; the owner still gets Connect), and a failed query falls back to the viewer's own
  accounts (the add itself is authoritative). The status is re-asked when the viewer's accounts
  of the vendor change, so an owner who connects the singleton in the modal can then add it.
  `ensureAmbientCapsules()` queues each run behind the previous one (upstream runs them
  concurrently), so overlapping runs can't provision two capsules for one vendor; the queue link
  gives up on a run after 30 s, so one hung run can't wedge later reconciles. The reconcile binds
  one account per vendor and prefers a valid one (upstream: the vendor's last account, and every
  unbound account is added), so it binds the account `ambientVendorStatus` calls "available".
- **Collaborator path:** build scope includes every ambient capsule, and the ambient step of
  `ensureObserver` requires a build collaborator's own account of the vendor to open the
  workspace. So a collaborator clicking "Add to this chat" when the capsule is new triggers the
  restart below; on reopen the host prompts them to connect their own account of the vendor;
  then the retry succeeds.
- **Why:** `prepareChatBindings` freezes a chat's ambient set at first use, so a chat started
  before the owner connected e.g. Knitli Messaging never gets `env.MESSAGING`; the agent's
  `requestConnection` for it was a dead end.
- **Known cost:** `acceptConnectionRequest` still does not check that the accepted gatekeeper's
  vendor matches the request (upstream's accept flow lets the user pick any connection type,
  AI models and agent spawners included, so a strict check would break it). The vendor match is
  enforced by the modal, which only offers the requested vendor's ambient gatekeeper. The ambient
  gatekeeper is the owner's, as in every new chat. When the reconcile provisions the capsule while
  any build collaborator is connected, `addGatekeeper` schedules a restart (`ctx.abort()` resets
  the whole DO) and marks the capsule pending, so `getGatekeeperById` -> `assertGatekeeperUsable`
  throws the host's retryable message to every caller, owner included; the modal shows it. The
  request card stays pending, and the retry after reconnecting finds the capsule already there.
  A reconcile run hung past the 30 s queue bound may overlap the next and add a duplicate again.
  Each request-modal open costs one read of the owner's accounts.
- **Test:** `packages/workshop-backend/__tests__/knitli-ambient-connection-request.test.ts` and the
  always-on/owner-availability cases in `packages/workshop-frontend/src/GatekeeperModal.fork.test.tsx`.
- **At sync:** Tier 2. If upstream reshapes the modal's always-on branch or the accept flow, keep
  the request case offering the ambient gatekeeper rather than a dead end.

### Remove connection from a workspace's connection list

- **Where:** fork-owned `packages/workshop-frontend/src/features/connections/RemoveConnection.tsx` and
  `packages/workshop-backend/src/fork/connection-removal.ts` (Tier 1). Upstream edits:
  `Connections.tsx` imports `RemoveConnectionRow` and uses it in place of the `<div>` that wraps the
  delete confirmation's row (the open and close tags, three lines in all); `GatekeeperClient.remove()`
  in `overseer.ts` calls `removeConnection()` where it called `removeGatekeeper()`: a static import
  plus that call, the same shape as the other fork seams in `overseer.ts` (for example
  `capExecuteCodeOutput` from `fork/turn-guards`).
- **Why three lines is the minimum:** the row has to wrap upstream's own Delete and Cancel so a
  disabled fieldset can disable them while a removal runs, and replacing the wrapper tags is
  fewer upstream lines than prop edits on each button. Moving the whole row into the fork file
  would delete upstream lines instead, which conflicts on every sync.
- **Introduced:** knitli/knitli-site#607
- **What:** upstream's delete confirmation only unbinds the connection from this gadget. The fork adds
  Remove connection, which calls `GatekeeperClient.remove()` (pipelined from `getGatekeeperById`),
  so a connection that stays listed after its connector was disconnected can be destroyed. It
  works for any connector. The row remembers the target the confirmation opened for, acts only on
  it, and dismisses itself if a refresh rebinds the name to another connection. The in-flight lock is shared per
  target across rows, so a connection bound under several names cannot be removed twice, and a row
  replaced mid-removal does not dismiss the newer confirmation. All three buttons are disabled while the removal is in flight, and a
  refusal's message is shown in the failure toast.
- **Backend change to `remove()`:** `removeConnection()` refuses ambient connections, and
  account-requiring ones that supplied restricted data (both below).
  It used to re-put the metadata of every chat that had a pending binding to the connection; upstream's
  `removeGatekeeper()` now re-broadcasts those chats itself (`#rebroadcastChatMeta`, adopted in the
  2026-10-23 sync), so that half was retired. Upstream deliberately leaves a removed
  connection's queued actions pending and refuses their approval with "removed from the
  workspace" (`workshop-connections.test.ts`, "removing a connection cuts off its pending action").
  Rejecting one works: see "Rejecting an action on a removed connection".
- **Restricted data pins its connection (knitli/knitli-site#987).** `removeConnection()` refuses a
  connection that requires an account (a vendor, or a legacy record with no creation spec, as
  `#inScopeGatekeepers` counts them) once one of its observation records has
  `containsRestrictedData`. Admission checks only current connections, so after a removal nobody
  admitted would be checked against that account while the data it supplied may remain. The
  workspace flag is checked first, so the action-log scan runs only in a workspace that holds
  restricted data. A just-created connection that read nothing can still be discarded. Not covered:
  unbinding the connection from every gadget, which drops it from the use role's scope (the
  residual under the observer attestation).
- **Ambient connections are refused.** `removeConnection()` rejects a connection whose creation spec
  is `ambient` ("Always-on connections cannot be removed from a workspace."): `ensureAmbientCapsules()`
  (`#reconcileAmbientCapsules`) re-adds any missing ambient record under a new id on every open, so
  removal would only look like it worked. The UI names this in the confirmation text and shows the
  server's message in the failure toast; `GadgetBindingInfo` carries no creation spec, so the button
  is not hidden (that needs a shared API field).
- **Effects the copy states:** `OverseerImpl.removeGatekeeper()` clears every gadget's bindings to
  the connection and deletes every hook bound through it, including hooks that wake other
  gadgets. It deletes the connection record, which restores shareability for an owner-only
  connection nothing has read yet; it does not clear the sticky `prohibitWorkspaceSharing` flag
  that a read sets, so a workspace stays latched after a read (#602 exe.2).
- **Known limit:** the list shows only connections bound to this gadget (`listBindings`). A
  connection with no binding, such as one orphaned by a lost follow-up bind (see "A new connection
  survives the restart"), is not listed and cannot be removed here; that needs a host RPC to list
  connections.
- **Test:** `Connections.fork.test.tsx` (UI) and `workshop-backend/__tests__/knitli-connection-removal.test.ts`.
- **At sync:** Tier 2 for the three `Connections.tsx` lines and the one `remove()` line. If upstream
  adds its own remove control, drop both fork files and the edits.

### Opening a connection session activates a provisional workspace

- **Where:** `GatekeeperClientImpl.openSession()` in `packages/workshop-backend/src/overseer.ts`
- **Introduced:** `d62cbc74`
- **What:** one added `if (this.caller.from === "user") this.impl.bumpLastActive()` after the
  final `assertGatekeeperUsable`, so a successful direct (user-caller) session open sets the
  workspace's `lastActive` in the owner's User DO and lists it. Binding loopbacks
  (`startGatekeeperSession`, gadget/agent callers) do not bump. Upstream bumps only on chat
  activity and code changes.
- **Why:** a workspace used only through the native OpenAPI publisher never chats, so it stayed
  provisional and hidden from the owner's workspace list. The publisher opens with the default
  `{from: "user"}` caller. Loopbacks are excluded because every gadget binding call, including a
  "use" collaborator's, would otherwise re-sort the owner's list. Bumping in
  `addGatekeeper`/`newGatekeeper` instead would list abandoned home-page drafts
  (`routes/index.tsx` creates connections on the provisional workspace), and bumping in
  `submitAction` would miss read-only publishers.
- **Test:** in `packages/workshop-backend/__integration__/openapi-publisher-auth.test.ts`,
  `PUB-R09 a publisher session lists a provisional workspace with no chat activity` (removing the
  line fails it at the listing `waitFor`) and `PUB-R09 binding loopback sessions do not list a
  provisional workspace` (removing the `from === "user"` guard fails it).
- **At sync:** Tier 2. If upstream reshapes `openSession()`, reapply the one guarded line after
  the final `assertGatekeeperUsable`.

### A new connection survives the restart its creation triggers

- **Where:** fork-owned `packages/workshop-frontend/src/connectionRestartRecovery.ts`, called from
  two upstream files now: `features/chat/composer/useComposerResources.ts` (`createCapsule`
  and `attachCreated` go through `consumeCreatedConnection`; a new optional `getOverseer`
  option, whose absence keeps upstream's behaviour) and `features/chat/composer/ChatComposer.tsx`
  (passes `getOverseer` through).
- **Introduced:** knitli/knitli-site#640
- **2026-11-11 sync:** the Connections panel's half is retired. Upstream #1018 ("Bind a new
  connection after the restart its creation causes", 62d5bd2e) now keeps the pending bind in
  `Connections.tsx` and runs it once the session is replaced (pinned by upstream's
  `Connections.test.tsx`), so the fork's `Connections.tsx` call, latest-render ref and unmount guard
  are gone, and the two `Connections.fork.test.tsx` cases for them were deleted. The composer path
  and the helper stay; the modal's `onCreated` is upstream's `(gatekeeper, id)` and the modal now
  pipelines `getId()` onto the creation, which the re-bind case in `GatekeeperModal.fork.test.tsx`
  mimics. The panel's old note about connections lost to the restart applies to the composer only.
- **What:** adding a connection while a "build" collaborator is connected restarts the workspace.
  The record is saved first, then the picker's follow-up (Connections' `bindWithSuggestedName`,
  the composer's `describe`/`getCreationSpec`) is refused or severed. On a restart-class failure
  once the id is known, the fork retries against the same id through the current stubs (the
  reopened gadget, or `getGatekeeperById` on the reopened overseer), polling every 250 ms for up
  to 30 s, and never calls `newGatekeeper` again: each creation restarts the workspace anew. A
  connection lost to the restart is not removed as unused; one whose picker was cancelled
  mid-recovery is still reached through the reopened overseer and removed, as upstream would. Upstream leaves an unattached
  connection behind and shows a generic failure.
- **Why upstream behaves this way:** the refusal is upstream code, not ours.
  `OverseerImpl.#gatekeepersPendingRestart` and `assertGatekeeperUsable` (called from
  `GadgetClientImpl.bindWithSuggestedName` and `getGatekeeperById`) block a connection added
  under a live build session until `scheduleAccessRestart`'s reset lands, and upstream's own
  picker does not retry. This is an upstream bug; the fix belongs upstream, and a sync that
  reshapes those files could silently drop this patch.
- **Known cost:** if the session drops before `getId()` returns, the id is lost and the user is
  told to try again, which creates a second connection; nothing lists unbound connections and
  `newGatekeeper` does not dedupe, so the first is orphaned. The same orphan is left when
  recovery passes its 30 s deadline (reported as `do-reset.connection.restart-recovery`). Closing
  it needs a host RPC to list connections, or an idempotent `newGatekeeper`. No attempt has its
  own timeout, so a reconnect that never resolves stalls the retry as it stalls everything else.
- **Test:** `packages/workshop-backend/__tests__/knitli-connection-restart-bind.test.ts` pins the
  host contract (refused before the reset, bound after it); `connectionRestartRecovery.test.ts`,
  `features/chat/composer/useComposerResources.fork.test.tsx` and the re-bind case in
  `GatekeeperModal.fork.test.tsx` pin the client.
- **At sync:** Tier 2 for the two upstream call sites. If upstream starts retrying the
  follow-up itself, or stops refusing the bind, drop the fork module and its call sites; if it
  reshapes `onCreated`, `createCapsule` or `attachCreated`, reapply the single call each.

### The test watchdog's wall-clock cap can be rebudgeted by the environment

- **Where:** `scripts/with-timeout.ts` (`parseArgs` and `parseMaxOverride`),
  `TESTS_WITH_TIMEOUT_ENV` in `scripts/vitest-task-vite-config.ts`, the `forwarded` entry in
  `scripts/env-passthrough.test.ts`, and the watchdog bullet in `AGENTS.md`
- **What:** `TESTS_WITH_TIMEOUT_MAX_SECONDS=<secs>` replaces the `--max` every test command is
  given (upstream bakes `--max 600` into the command string, for every command, with no way to
  change it). Unset or empty means no override. The value must be a positive number of seconds and
  at most 86400, and a bad one exits 2 before the command starts. It is declared in
  `TESTS_WITH_TIMEOUT_ENV` beside `TESTS_WITH_TIMEOUT_DISABLE`, so a cached `vp` task receives it and
  fingerprints it. `withTestTimeout` and `TOTAL_TIMEOUT_SECONDS` are unchanged, which is why
  upstream's `vitest-task.test.ts` (it pins `--max 600` in the command string) stays green in an
  environment that sets the variable. The idle threshold is untouched.
- **Why:** on GitHub's 2-vCPU runners `packages/workshop-backend` (about 83 files, each booting
  workerd) needs 300-600+ seconds, and was killed at 600s while still making progress. The limit is
  a property of the machine, so the environment that needs more (knitli-site's nested OS test step)
  sets it, and every other run keeps upstream's 600s. It lives in `with-timeout.ts`, not a
  fork-owned module, because that file is the only place that can hold it: the module runs on import
  and cannot be imported for a helper, and the override reuses its `parseSeconds` and `fail`.
- **Test:** `scripts/fork/with-timeout-max-override.test.ts` (Tier 1) runs the real watchdog with
  the variable set, unset, empty, at the ceiling and invalid, and pins the `cache.env` declaration.
- **At sync:** Tier 2. If upstream gives `with-timeout.ts` or `withTestTimeout` its own wall-clock
  override, drop ours and keep theirs; otherwise reapply the two lines in `parseArgs`.
- **2026-10-04 sync:** upstream moved the task env declaration under `cache.env` (vp 1.0.0
  schema); the override list and test pin the nested form now. Nothing else changed.

### The integration suite turns off Vitest's module cache

- **Where:** `packages/workshop-backend/vitest.integration.config.ts`, one `fsModuleCache: false`
  line in `test`, with its comment.
- **What:** Vitest 5 caches transformed modules on disk by default. Once that cache holds a
  file's modules, the pool replies to a file's start with every warm module's code in a single
  WebSocket message. Two or more backend-importing files in one run reach about 2.3 MB, workerd
  rejects that with 1009 ("Message is too large"), and the next file's worker exits with "Worker
  exited unexpectedly during started state". The shared task route already passes
  `--no-fsModuleCache`; the direct `test:integration` script did not, so the crash showed only there.
  `vitest.config.ts` (the unit suite) already sets the same option for the same reason.
- **Why:** the four files named in the 2026-12-05 report (`open-gadget-rpc`, `openapi-publisher-auth`,
  `user-directory-rpc`, `voice-session-rpc`) and `knitli-session-lease` were not failing on their
  own assertions. They each passed alone, and the other failures in those logs ("idle session
  lease expired", "Too many enabled resources") are expected rejections the suites assert on.
- **Test:** `pnpm --filter workshop-backend test:integration` (all eight files; 43 passed, 4
  skipped, the skipped block being `open-gadget-rpc`'s pre-existing `describe.skip`).
- **At sync:** Tier 2. If upstream sets `fsModuleCache` on this config, keep that; otherwise
  reapply the line. The upstream `@cloudflare/vitest-plugin` pool sends all warm modules in one
  message, which is the defect to report upstream if the cache is ever re-enabled.

### Agent turn guards (ported from twinprime19/cloudflare-os)

- **What:** a turn ends visibly after 3 consecutive steps whose tool calls all failed with
  identical input, or at 30 steps, with a plain agent text notice committed in that step's
  barrier. A step that stops on `length` with no text and no tool calls gets an explanatory
  notice instead of an empty bubble. executeCode console output is capped at 32 KiB, before the
  exception suffix, and the tool description says so.
- **Where:** all policy is in the fork-owned `src/fork/turn-guards.ts` (Tier 1). Upstream seams:
  `agent.ts` (`runAgent` owns a `TurnBudget`, passed as an optional `runAgentPass` parameter;
  `finishTurn` calls `recordStep`; `turn_end` commits the notice and the length notice; one
  `${EXECUTE_CODE_OUTPUT_ADVICE}` line in the executeCode intro) and `overseer.ts` (one
  `capExecuteCodeOutput` call).
- **Source:** fork commits edea30a0, ecf88cae (length notice only), 9a4fa1ad (decide in
  `finishTurn`); Apache-2.0. Not ported: the Workers AI `reasoning_effort: low` change, because
  `ai-models.ts` here already maps reasoning levels per model.
- **Test:** `__tests__/knitli-turn-guards.test.ts` (Tier 1).
- **At sync:** Tier 2. Upstream has no step cap; if it adds one, fold it into `TurnBudget`.

### Workspace client-activity lease (ported from twinprime19/cloudflare-os)

- **What:** the Overseer ends its own incarnation (`ctx.abort`, after `storage.sync()`) once 10
  minutes pass with no browser call, no finished agent turn and no outstanding agent work. The
  front Worker then closes the socket with `SESSION_IDLE_CLOSE_CODE` (4001) so the browser can
  park instead of redialling. Behaviour, races and billing: `docs/workspace-idle-lease.md`. The lease is
  opt-in: it enforces only while KV key `.sessionLease` = `on` in `BLUEPRINTS` (no deploy needed).
- **Where:** state, decision, reap and the call wrapper are in the fork-owned
  `src/fork/idle-lease.ts` (Tier 1). Upstream seams in `overseer.ts`: the `idleLease` /
  `clientActivity` fields; `#hasAgentWork()` extracted from `#updateAlarm` (plus two lines adding
  the lease deadline); `noteWorkEnded()` in `#unregisterRunningAgent`; `alarm()` also calls
  `reapIdleSession()`; `open()` takes `notifyClosed(reason?: "idle")`, arms the lease and
  registers a notifier with a `using`; both client interfaces register/release a notifier;
  browser mints wrap their capability in `ownedByClient(...)`; `getGadgetFacet` and
  `getSnapshotFacet` take an optional `activity` callback, which upstream's module-level
  `facetRpcStub()` takes as its fourth argument (`onCall`, since the 2026-11-19 sync); six
  `renewOnClientCalls(Class)` lines (`GadgetSnapshotClientImpl` added for upstream #1173). `server.ts`: per-open counting,
  `IdleSessionError`, and the idle close code in the abort listener. `blueprints-kv.ts`: the
  reserved key. `workshop-shared/src/api.ts`: `SESSION_IDLE_CLOSE_CODE`.
  `vitest.integration.config.ts` and `__tests__/fixtures.ts` gain the expected-abort filter and
  two fake impl members.
- **Source:** fork commits cec0f237, 7256a6a6 (backend half), 571da329, 260801e6, 053c0622;
  Apache-2.0. Not ported: the in-flight call accounting (removed upstream of the final design),
  the `workspace.session.*` / `session.closed` diagnostic logging and its observability fields.
- **Tests:** `__tests__/knitli-idle-lease.test.ts`, `__integration__/knitli-session-lease.test.ts`
  (Tier 1).
- **Alarm guard:** `alarm()` runs the tasks and the reap together inside `guardedAlarmFor`, so
  the reap's re-arm precedes any retry alarm the guard sets, and a kill-switched (`ALARMS_DISABLED`)
  object does not reap.
- **At sync:** Tier 2. Re-check that new browser-facing capability mints are wrapped in
  `ownedByClient`, or their calls will not renew the lease.
- **Frontend half:** new fork-owned `connectionPause.ts`, `useConnectionPaused.ts`,
  `useWorkspaceIdle.ts`, `components/ConnectionChip.tsx` (Tier 1). Upstream seams: `main.tsx`
  (owns the `WebSocket` to read its close code, parks `reconnect()` while paused, drop handler);
  `GadgetEditor.tsx` (idle hook, `ConnectionChip` replacing `ReconnectingChip` at four sites);
  `GadgetUseView.tsx` and `AppShell.tsx` (chip); `GadgetUI.tsx` (pause-aware waits, iframe
  `activity` forwarding); `useWorkspaceOpen.ts` (pause-aware catch, dialog cancel, heartbeat skip);
  `ChatInterface.tsx`, `ChatComposer.tsx`, `useResolveAction.tsx` (`resumeConnection()` calls).
  Source: fork commits 1bd0baa4/d489f587 (#23), 7256a6a6, 94a99094, 053c0622. Not ported:
  the `?open=` reason parameter (it only fed the dropped session log).

### Alarm guards (`ALARMS_DISABLED` kill switch, circuit breaker)

- **Where:** `packages/observability/src/fork/alarm-guard.ts` (Tier 1), re-exported to gatekeepers
  by `packages/gatekeeper-kit/src/fork/alarm-guard.ts` (Tier 1); a one-line seam plus one import in
  each of the 20 upstream `alarm()` handlers; `docs/alarm-audit.md` lists them; one row in the
  `packages/gatekeeper-kit/README.md` module inventory (Tier 2).
- **What:** every `alarm()` starts with `haltIfAlarmsDisabled(this.ctx, this.env, key)`, which
  skips the work and re-arms an hourly probe when the Worker var `ALARMS_DISABLED` is `"true"`, so clearing it resumes every object without recovery code. The four handlers that
  re-arm (`OverseerDurableObject`, `ScheduleDriver`, Google `ChatHookDriver` and `GmailHookDriver`)
  call
  `guardedAlarmFor(ctx, env, key, run)` instead: a flood detector of `MAX_ALARM_RUNS_PER_MINUTE` (6,000) runs per clock minute, derived in `docs/alarm-audit.md` (counted and persisted before each run, so eviction or a killed run cannot hide a loop), and a throwing run is
  replaced by an exponential-backoff alarm instead of being rethrown to the platform. The
  scheduler's "reports and rethrows alarm infrastructure failures" test now asserts the backoff
  alarm instead.
- **Why:** Cloudflare has no spend cap, and a self-re-arming failing alarm is an unbounded bill.
  Ported from XcityUS/xct-os (Apache-2.0), commits bca8a50221 (guard module), 7967b00e33 and
  23b2cf894a (handler wiring), 4aa392421e (coverage test).
- **Test:** `packages/observability/__tests__/knitli-alarm-guard.test.ts` (guard behavior) and
  `packages/gatekeeper-google/__tests__/workerd/knitli-hook-alarm-idle.test.ts` (idle hook drivers keep no guard key; one include line in `vitest.worker.config.ts` is Tier 2) and
  `scripts/fork/alarm-guard-coverage.test.ts` (each `alarm(` method body, async or not must call the
  guard; checked per method, and fails if the guard is removed from any one). Exceptions: `schedule-driver.test.ts` is an upstream test edited for the backoff.
- **At sync:** Tier 2 for each seam. A new upstream `alarm()` fails the coverage test until it gets
  the one-line check and a row in `docs/alarm-audit.md`. If upstream adds its own alarm guard, drop
  ours. The overseer breaker only bounds an undeliverable user-update or unread-delivery loop (see the audit);
  it does not delete the record. Since upstream #1184 (2026-11-18 sync) the Overseer's alarm work
  can span invocations; the guard wraps each invocation, and the fork's give-up wake-up lives in
  `runAlarmTasks`'s `catch`.

### Email send action (ported from michielappelman/cloudflare-os)

- **Where:** `packages/gatekeeper-email/src/fork/send.ts` (Tier 1) and `__tests__/fork/send.test.ts`; the address and header checks (`isAddress`, `addresses`, `messageIds`, `singleLine`, `displayName`) live in `packages/gatekeeper-kit/src/fork/email-checks.ts` (Tier 1), moved there from `send.ts` and tested in `packages/gatekeeper-kit/__tests__/knitli-email-checks.test.ts`; one-line seams in `src/email.ts` (`#send` field, session `send()`, `getAutoApprovableActions`, `applyAction`/`rejectAction`/`revertAction`, `EMAIL_DOMAIN`, inbound `messageId`/`references`) and additive hunks in `src/types.d.ts`. Also `SEND_EMAIL` in `cloudflare.config.ts` (and the generated `wrangler.jsonc`/`worker-configuration.d.ts`), the `send_email` passthrough in `scripts/release/manifest-lib.ts` and its golden file, `withTests` in the package's `vite.config.ts`.
- **What:** `EmailSession.send()` queues an approval-backed "Send email" action (`await-decision`, `claimBeforeApply`, no revert); the kind is advertised via `getAutoApprovableActions()` and the Workshop's per-binding rule (`${gatekeeperId}:${tag}`) decides auto-apply. Source commits `162f9d7`, `a090c84`; Apache-2.0.
- **Divergences from the source fork:** durable rolling-hour cap of 100 recipients that also binds auto-approved sends (checked at submit, charged at apply); stricter address, Message-ID, MIME type, filename and `fromName` validation; messages whose approval view would truncate are refused.
- **Fail closed:** sending needs `EMAIL_DOMAIN` and `EMAIL_SEND_PREFIX` (administrator-set worker vars; the manifest has no input for a non-installable gatekeeper) so users cannot claim `admin@` and send as it.
- **At sync:** Tier 2 seams in `email.ts`/`types.d.ts`; if upstream adds sending, drop this entry and the port.

### GitLab: recorded CI-data roles stay required (2026-11-21)

- **Where:** `packages/gatekeeper-gitlab/src/fork/legacy-ci-roles.ts` (Tier 1). Seams:
  `project-subresources.ts` (a recorded `project/<id>/role/<role>` ID parses with a
  `minAccessLevel`), `gitlab.ts` (`checkSubresourceAccess()` requires that membership; the
  verifier's `hasProjectAccess` takes an optional level, and `hasProjectPathAccess` is upstream's
  again), and `gitlab-gatekeeper.ts` (the legacy tracker's `hasCollectionAccess`, which checks
  the pinned project id; `denyMessage`). Re-applied on upstream's job-based model in the
  2026-12-01 sync, which had made the recorded role the project alone.
- **What:** upstream #1238 reports CI reads by job and, for what earlier releases recorded,
  reads a role ID as the project alone and admits any member for the marked `ci-logs` /
  `ci-test-reports` sets. The fork keeps the role for those records: Developer for
  `role/developer` and `ci-logs`, Maintainer for `role/maintainer` and `ci-test-reports`. New
  reads are upstream's, unchanged.
- **Why:** nothing rewrites a workspace's recorded requirements, and the data read under them may
  still be in the workspace. `REVIEW.md` asks an existing gatekeeper's migration to keep old
  enforcement until the historical requirements are imported.
- **Tests:** two upstream tests pinned the relaxed behaviour and are edited in place:
  `observers.test.ts` "holds the role IDs earlier releases reported to their role" and
  `ci.test.ts` "admits only the role %s needed" (upstream's pre-#1238 case).
- **At sync:** Tier 2 for the seams. Drop it once a kernel importer rewrites recorded role
  requirements as job requirements, or the maintainer accepts upstream's relaxation.

### Workshop route table

- **Where:** `packages/workshop-backend/src/fork/workshop-routes.ts` (Tier 1), its snapshot `packages/workshop-backend/workshop-routes.json`, and `__tests__/knitli-workshop-routes.test.ts`. No upstream file is edited.
- **What:** the routes the Worker serves, as data (`name`, `method`, `path`). knitli-site's WAF route check reads `workshop-routes.json` instead of regex-scanning `server.ts`. `server.ts` does not use the table.
- **Test:** every row has a probe that only its handler answers, run through the real `fetch`; every route literal `server.ts` tests `url.pathname` against (constants resolved) has a row; an unknown path is the router's 404.
- **At sync:** nothing to merge. A route upstream adds to `server.ts` fails the test until it gets a row (and a probe).
