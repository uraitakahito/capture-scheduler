---
title: Development
description: Round-tripping changes between git and Windmill, what is deliberately out of scope, and the licence
---

## Changing things

Whatever you touch in the Windmill UI has to come back to git.

```sh
pnpm run windmill:diff   # what differs between the UI and git (does not push)
pnpm run windmill:pull   # take the UI's changes into git
pnpm run windmill:push   # make git authoritative and apply it
```

**Both directions delete.** `push` removes remote items that are absent locally;
`pull` removes local files that are absent remotely. Commit before syncing and
push before pulling — see [Windmill CE](/windmill-ce/).

`windmill/wmill.yaml` keeps `includeSchedules: true` although this repository holds no schedule: with
schedules out of the sync, `windmill:push` would not remove one made in the UI or pushed earlier. An old
checkout's `windmill:push` can bring one back, and it would start crawls apart from capture-ledger's
schedules, so doctor's `schedule` line checks that none is left. Variables are not synced, secret or not
(`skipVariables: true`; `skipSecrets: true` is set too); `u/admin/ledger_client` (the flow's app client, a secret) is injected through the API by
`scripts/capture-ledger-token.ts`.

Folders are synced (`skipFolders` is not set, so the default applies). `windmill/f/<name>/folder.meta.yaml`
is the source of truth, and **a folder absent locally is deleted by push** — one created through the
API or the UI disappears on the next push (confirmed with `windmill:diff` on 2026-11-01). The folder for
capture script secrets, `f/waggle_secrets`, is made that way. The variables inside it are not synced, so a push
neither removes nor adds them ([Following links](/crawl/)). A new folder shows up in `windmill:diff` once
more after its first push, as `~ folder` — Windmill adds the creator to `owners` and `extra_perms` when it
creates the folder, which differs from the local `owners: []` (measured with `f/waggle_secrets`). The next
push is expected to write the local shape; `f/waggle` has `owners: []` on the remote too. The "push" line of
doctor compares script contents only, so this difference does not turn it ✗.

When you change the arguments of a script's `main`, regenerate its `.script.yaml` (schema),
`.script.lock` and `wmill-lock.yaml` with `pnpm run windmill:metadata` (`wmill generate-metadata`) and run
`pnpm run format` afterwards (the output is not in prettier's shape). The generator may count scripts
you did not touch as "stale" and rewrite them too — its staleness hash covers the yaml's formatting, so
after `format` everything is stale. You need not commit the regenerated files of scripts you did not
touch; push only warns about stale metadata, it does not stop. `pnpm run windmill:cli <wmill arguments>`
runs any other `wmill` command (`variable add`, for one) against the connection in `.env`.

When you delete a script or flow, delete its lines in `wmill-lock.yaml` by hand — no `wmill` command removes them. If you forget, `test/wmill-lock.test.ts` names the key.

### After regenerating a lock, check when each version was published

This repo only uses dependency versions published more than 72 hours ago. For the dependencies in
`package.json`, pnpm enforces this through `minimumReleaseAge` (4320 minutes) in `pnpm-workspace.yaml`:
install stops on a younger version. Script imports carry no
version, so each `.script.lock` asks for its dependencies as `latest`, and `windmill:metadata` has the
Windmill server resolve **whatever is newest at that moment** — a version younger than 72 hours can slip in
silently. These locks never pass through a local pnpm install, so no pnpm setting protects them
(in CAPTURE-507, regenerating would have pulled windmill-client 1.895.0, published hours earlier).
After regenerating, check the following before you commit. The CI audit job runs the same check (1) on
every PR, every push to main and once a day, so if you skip it the PR's CI fails and you find out (CAPTURE-515). main is not protected, so check that
CI is green before you merge.

1. Check the versions in the locks against their publish times. This reads every lock under `windmill/f`,
   asks the npm registry when each version was published, and fails, naming the package, the version and
   the locks it is in, if any version is younger than 72 hours (it needs the network; if the registry
   cannot be reached it fails rather than pass a version it cannot date):

   ```sh
   pnpm run check:lock-age
   ```

   A PR that brings in a young version passes once you re-run CI after the version turns 72 hours old.

2. If a version is younger than 72 hours, roll it back. The following lists the lines whose version
   moved, under the heading of their lock file (`+++ b/…`). `git add -N` brings the lock of a new script
   (untracked) into the diff, and comparing with `HEAD` also shows changes you have already staged:

   ```sh
   git add -N windmill/f
   git diff HEAD -U0 -- windmill/f | grep -E '^(\+\+\+ |[-+] +"[^"]+": \[")'
   ```

   For a lock whose script imports did not change
   (you only changed the arguments of `main`), restore the whole file with
   `git restore --staged --worktree <that .script.lock>` (this also restores the lines of dependencies the
   version brought along). For a lock whose imports changed, write the line back by hand to its `-` line
   (the previous version and integrity). If there is no previous line (a newly added dependency), pick the newest version older
   than 72 hours from `pnpm view <name> time --json` and write the line with the value of
   `pnpm view <name>@<version> dist.integrity`. When you edit by hand, also fix the lines that
   appear only as `+` or only as `-` (dependencies the version added or dropped) to match the version you
   wrote back. Editing a lock does not touch the hash in `wmill-lock.yaml` (the hash covers only the
   dependency declarations, the script body and the yaml), so it does not make the script stale. After
   rolling back, run 1 again.

3. Check that each dependency has the same version across scripts (otherwise each deployed script runs a
   different client version):

   ```sh
   grep -ho '"[^"]*@[0-9][^"]*"' windmill/f/*/*.script.lock | sort | uniq -c
   ```

   Align the versions here too when you leave the regenerated files of untouched scripts out of the
   commit (the paragraph above).

## Re-taking the screenshots

The PNGs on [The UI](/windmill-ui/) are generated by `scripts/docs-shots.ts` —
none are taken by hand. Re-take them when the UI changes (i.e. when you bump
the Windmill pin in `docker-compose.yml`). `shots-manifest.json` records, for each
picture, the Windmill version it was taken on. `check-doc-refs` fails when any of them
disagrees with the compose pin, so CI stops you if you forget.

```sh
# 1. Bring the stack up and create the run history that three of the pictures open:
./setup.sh && container-compose up -d -b   # + the capture-ledger API / IdP (identity provider)
#    - one successful crawl_level           (05-run-flow.png, 06-run-step.png)
#    - one failed report_level, any failure (08-run-error-report.png)
# 2. Capture (Chromium is fetched by hand the first time; puppeteer is docs-only)
./node_modules/.bin/puppeteer browsers install chrome
pnpm run docs:shots                      # all of them
pnpm run docs:shots 09-flow-detail.png   # only the ones you name
```

Without a run it needs, the script skips that picture, takes the rest, names what it skipped and
exits with 1. Naming pictures leaves every other picture, and its line in `shots-manifest.json`,
untouched.

When you drop `puppeteer`, drop its `//devDependencies` note in `package.json` too.

## Layout

| path                                           | what                                                                                             |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `windmill/f/waggle/*.ts`                       | the scripts Windmill runs, under Bun                                                             |
| `windmill/f/waggle/crawl_level.flow/flow.yaml` | the flow that runs one crawl level                                                               |
| `windmill/f/waggle_secrets/folder.meta.yaml`   | the folder for capture script secrets; the variables inside are placed by a person, never in git |
| `test/`                                        | unit tests; **never put these under `windmill/f/`** — `sync push` would deploy them              |
| `scripts/*.ts`                                 | host-side helpers (bootstrap, tokens, checks)                                                    |
| `.env.local`                                   | **written by the tools** (`WINDMILL_TOKEN`); git ignores it                                      |
| `.dev/capture-ledger.env`                      | the lines for capture-ledger. **Its `pnpm run connect` reads them**                              |

Adding an environment variable is a three-part contract, checked in both
directions by `scripts/check-env.ts`: `.env.example`, the name lists in
`scripts/env.ts`, and a literal-string read.

### There are two settings files

Every runnable script except `docs:shots` hands node `.env` and then `.env.local` (two
`--env-file-if-exists` flags). **The later one wins**, so a name present in both
takes its value from `.env.local`. `docs:shots` passes neither: it reads `WINDMILL_URL`,
`WINDMILL_EMAIL` and `WINDMILL_PASSWORD` from the shell, with the development defaults.

They are split because they have different owners. `.env` holds what a person
decided; `.env.local` holds **what only running things can decide** (the Windmill
token). When a tool reorders or drops a line a person wrote, nobody can tell
afterwards what happened.

**Write only inside your own repo; to cross, read.** `windmill:bootstrap` is a
command you run in capture-scheduler, so it never writes into capture-ledger —
the lines for capture-ledger go into `.dev/capture-ledger.env`, and fetching them is the other
side's `pnpm run connect`. A repo changing because of a command typed somewhere
else is not what the person typing it expects.

When you suspect a stale `.env.local`, the fastest fix is to **regenerate both**:
run `pnpm run windmill:bootstrap` again, then `pnpm run connect` in
capture-ledger. Both are safe to repeat (tokens accumulate, and the old ones
stay valid).

## Out of scope

1. **Nobody is told when it fails.** A failed run of the flow leaves a red entry in
   the run history and waits to be noticed. A scheduled run that fails also shows in
   [capture-workbench](https://github.com/uraitakahito/capture-workbench), on a band
   across its views; nothing sends it anywhere.
2. **No production topology is decided.** Apple Container is for development.

## Licence

Windmill itself is AGPLv3. Running it internally for your own purposes is
unconstrained; redistributing it as part of a product means complying with
AGPLv3 or buying a commercial licence.
