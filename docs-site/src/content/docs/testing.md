---
title: Testing
description: Unit tests that need nothing, end-to-end tests that need the whole stack, and why both layers are required
---

```sh
pnpm run test        # unit tests, no stack, a few seconds
pnpm run test:e2e    # end-to-end tests, need the stack
pnpm run check       # every check to run before pushing (the list is package.json's check)
```

`pretest:e2e` runs doctor with `--e2e` first and names what is missing — the checks of
[the quickstart's "Check it"](/quickstart/#check-it-take-one-capture), plus web-fixtures, no
scheduled run in progress, and the crawl permission for `capture-scheduler-e2e`, the shared IdP (identity provider) test user the test signs in as (capture-ledger's `dev:up` grants it in its `grant` step; by hand, `pnpm run idp:grant --user capture-scheduler-e2e` in capture-ledger). It checks not just that things are up but that a crawl can run to the end — miss any of
these and a crawl fails only at its level report, staying `running`. Full-text search is part of
that: capture-ledger does not start without OpenSearch (`CAPTURE_LEDGER_OPENSEARCH_URL`, which its
`dev:up` writes). OpenSearch can still stop, or be recreated without its index, while the API runs;
doctor's `search route` searches with a token from the flow's app client and says so. It lives outside vitest
deliberately: vitest prints "No test files found, exiting with code 1" whenever a global setup
throws, and no message written inside can survive that.

The endpoints can be overridden through environment variables (`E2E_WAGGLE_URL`,
`E2E_FIXTURES_URL`, `E2E_FIXTURES_HOST_URL`, `E2E_SUBJECT`, `E2E_LEDGER_DIR`; the defaults are at the top
of `test/e2e/helpers/stack.ts` and `crawl-level.e2e.test.ts`). The tests get their tokens from
capture-ledger's `pnpm run --silent idp:token --user capture-scheduler-e2e --org acme`, and the test that drives the
ledger's CLI runs there too, so they assume a capture-ledger checkout at `../capture-ledger`. When
running from a git worktree, pass `E2E_LEDGER_DIR=<capture-ledger checkout>` (without it the tests fail
with `spawnSync pnpm ENOENT`). doctor's check reads `CAPTURE_LEDGER_DIR` for the same place.

`pnpm run test:e2e` also runs the screen test (`exemptions-screen.e2e.test.ts`,
[below](#the-exemptions-screen-follows-authzdesk)): it needs Chrome installed once, capture-workbench and
authzdesk, and it sets new passwords for `capture-scheduler-e2e` and `capture-scheduler-exemptions-check` on every run. It adds
`E2E_WORKBENCH_URL` (default `http://127.0.0.1:7080`), `E2E_AUTHZDESK_URL` (default `http://127.0.0.1:8805`),
`E2E_EXEMPTIONS_USER` (default `capture-scheduler-exemptions-check`), `E2E_IDP_URL` (default `http://127.0.0.1:8814`,
the shared IdP), `E2E_IDP_POOL_NAME` (default `shared-dev`) and `E2E_IDP_POOL` (a pool ID; default: the pool named
`E2E_IDP_POOL_NAME`). The two test users are made by the common DevOps in the shared pool, in the group `acme`
([The shared IdP](https://uraitakahito.github.io/capture-ledger/shared-idp/)); the tools neither create them nor add them to groups.

## Why both layers

The defects this repository actually produced fall into two groups that **do not
overlap**:

| defect                                             | unit | e2e |
| -------------------------------------------------- | ---- | --- |
| `respect_robots` arrived `null`, robots never read | ○    | ○   |
| level-boundary gap collapsed 3000 ms → **521 ms**  | ○    | △   |
| `content-type` on a bodyless POST → 400            | ○    | ○   |
| `hostParallelism` in camelCase arrived `null`      | ✗    | ○   |
| schema defaults not applied on webhook runs        | ✗    | ○   |

The bottom two are invisible to unit tests **by definition**: arguments are
passed by `flow.yaml`, not by TypeScript. Pick one layer and half of the holes
stay open.

## The unit tests need nothing

The scripts import `windmill-client`, and `plan_level.ts` alone also imports
`robots-parser`. Both are dev dependencies, so the scripts import into vitest directly. IO is stubbed:
`vi.stubGlobal("fetch", …)` and `vi.mock("windmill-client", …)`. `plan_level`'s `fetch` answers robots.txt and, only when
the User-Agent needs resolving, BrowserHive's `GET /status` (`serving` in `test/plan-level.test.ts`, which also records the
User-Agent sent).

One unit test reads `flow.yaml` itself (`crawl-level-flow.test.ts`): every argument of `plan_level`,
`compile_scripts`, `crawl_host`, `report_level` and `fail_crawl` (their `.script.yaml` schemas) must be carried by an
`input_transforms` entry of its step (`fail_crawl` is the failure_module). It also pins where values come
from — `secret_archive`, `record_random`, `level_key`, `depth` and `robots_exemptions` from the flow's input, the
host's `userAgent` and `robotsOverrides` from `plan_level`'s group, `overridden` from `plan_level`'s result —
that the step that deposits the originals (`deposit_scripts`) sits after the compile and before the captures, that `level_key` is required, and that the report step retries five times, 30 seconds apart. It sees the
shape only — whether Windmill delivers the value is still the e2e's question.
`crawl-host-main.test.ts` calls `crawl_host`'s `main` itself, with `windmill-client` and `fetch` stubbed, to see
that what the flow hands it (`secret_archive`) reaches the BrowserHive request.

`captureHost` is exported from `crawl_host.ts` so the pacing loop can be driven
with a fake endpoint — `captureHost` takes the BrowserHive endpoints (`Endpoint`) as an
argument, and `Endpoint.capture` only returns an answer (`Answer`), so the fake is
a plain object holding a name (`target`) and one function. Its `retry` argument — how long to wait when every BrowserHive
is busy — exists so tests run on **real timers at millisecond scale**; fake
timers were tried against capture-style sleeps elsewhere in this workspace and
cost a round trip.

## The end-to-end tests start real crawls

Each test starts a crawl through capture-ledger's API — **not** Windmill's run endpoint —
because the point is to carry the arguments capture-ledger actually sends:
`crawl_id`, `depth`, `level_key`, `frontier`, `per_host_delay_ms`, `host_parallelism`,
`capture_formats`, `signing`, `scripts`, `variables`, `secrets`, `secret_archive`, `user_agent`, `record_random`,
`artifact_sink` where capture-ledger serves the sink, and `robots_exemptions` from a capture-ledger that knows
robots.txt exemptions. **`respect_robots` is not among them.**

Crawls that name no User-Agent (most of the e2e) need **BrowserHive v32.3.0 or later**: `plan_level` reads
robots.txt under `browser.userAgent` from `GET /status`, and fails the level when the field is missing.
`user-agent.e2e.test.ts` and `robots-exemptions.e2e.test.ts` also see that robots.txt arrives under the same value as the pages.

The first one asserts five things:

1. **web-fixtures never received `/links/hidden`**, which its robots.txt disallows. The
   verdict comes from the _other end's_ request log, because the ledger can only
   say what it recorded.
2. the crawl succeeded and captured at least one page
3. after the last level's run has finished, that run (whose last module is the index step) made at least
   one document (`pages`), `GET /api/search?q=hub&crawlId=<crawl>` returns at least one hit and every hit
   is a `/links/` page captured by this crawl (`capturedAt` not before the crawl started), and every archive
   of this crawl is in the index (`pending` is 0 in `POST /api/crawls/:id/index`). The test waits for the
   run, not just for `succeeded`: the ledger marks the crawl `succeeded` at the level report, before the
   flow's replay bundle and index steps run. The search is narrowed to the crawl because it returns only
   the top 50 hits; once the same pages have been crawled enough times, an unnarrowed search no longer
   reaches a new crawl's documents. It needs a capture-ledger with the `crawlId` filter (CAPTURE-514; an
   older one answers 400). The search runs before `POST …/index`, which also indexes whatever is left, so
   the hits show what the flow's index step indexed. Hits are judged by `capturedAt` rather than against
   `GET /api/archives`, because view permissions reach OpenFGA every 5 seconds and a list read earlier can
   miss archives the later search sees. The filter is only told apart from no filter when the index already
   holds `hub` documents from earlier crawls; on a freshly rebuilt index the check passes either way
4. the ledger points at a replay bundle of the crawl (`replayBundle` in `GET /api/crawls/:id`): no
   `error`, a revision of 1 or more, the key `org/acme/crawls/<crawl>/r<revision>/replay.json`, and at least
   as many page rows as the crawl has archives. A green run does not show this — the replay bundle
   step does not throw when the ledger answers 200 with a failure, so that one failure cannot stop the crawl
5. if capture-ledger serves the sink — an unauthenticated `PUT /api/sink/…` answers
   401 rather than 404 — every archive of the crawl has an `objectKey` under
   `org/acme/<YYYY-MM>/`. A flat key means the sink was never handed out and
   BrowserHive wrote into its own bucket. That is what happened from capture-ledger
   #226 until it was fixed, and such a crawl passes the first four.

Breaking `?? true` in `plan_level.ts` and deploying turns **both** the unit test
and the e2e red, and the e2e shows web-fixtures receiving the forbidden page. That pair
was checked once on purpose: if only one layer goes red, the other is watching
something it thinks it is watching and is not.

### What runs inside the page

Most of the rest look at the capture scripts a crawl runs in the page, again from web-fixtures' request
log, which counts every request by its full URL, query string included.

- **Registered capture scripts run, and only when asked.** Named, autofetch requests
  `/assets/hero-2x.svg`, which a 1280px browser at DPR 1 never asks for itself. Two controls go to
  the same page: one sends `scripts: []`, the other no `scripts`, leaving the choice to the ledger's
  defaults, which leave out autofetch (from capture-scripts v0.5.0). Nobody requests it in either.
- **A capture script that does not type-check fails the level at compile**, with the number of
  diagnostics and the first five in the crawl's `error`: once through the ledger (its CLI adds and removes a broken capture script),
  once as an inline script.
- **An inline script runs in the order it was asked for.** It fetches
  `/plain-html?inline=<token>&state=<document.readyState>`, which leaves a mark in the log:
  `loading` when it ran before navigation, `complete` after load.
- **The same inline script asked again as `preload` runs before navigation.** Both crawls send the
  same source, so the second one hits ts-compile-service's cache. A cache that remembered whole
  answers handed back the first crawl's `behavior`, and the mark said `complete`; that is how
  ts-compile-service v0.2.2 and earlier behave, and this test is red against them.
- **However many type errors a capture script has, the crawl closes as `failed` and blocks nothing.** The
  inline script raises hundreds of diagnostics. The test checks that `error` names the count and
  stays within the ledger's 2,000 characters, and that the next crawl is accepted. Up to v0.24.2
  the reason carried every diagnostic, the ledger refused it, and the crawl stayed `running`.
- **A per-crawl variable reaches the page.** The value sent as `variables` on `POST /api/crawls` is
  read by an inline script through `defineParams` and fetched as
  `/plain-html?var=<value>`. The same value appears in the ledger's `GET /api/crawls/:id` under
  `variables` and in the `datapackage.json` of the capture's WACZ under
  `browserhive:capture.settings.variables`. That WACZ conforms to the
  [BrowserHive WACZ Profile](https://uraitakahito.github.io/browserhive-specs/wacz-profile/1.25.0/)
  (a BrowserHive WACZ).
- **A required variable left out is refused before the crawl starts.** `400 missing variables` with
  `BH0001` in `diagnostics`; no crawl row is created and web-fixtures receives nothing. A value that
  does not fit the declaration (an empty string for `.min(1)`) is `400 invalid variables`.
- **A secret reaches the page and leaves no trace in the records.** The test puts a random value in
  `f/waggle_secrets/e2e_probe`; the inline script sends only the length of `__bh.secrets.e2e_probe`
  as `/plain-html?len=<length>`. The value itself is in none of the WACZ members, the ledger's
  answers, or the arguments of the Windmill runs; `settings.secrets` carries the name only. The
  control is a capture that sends the same value as a variable — the same search finds it in that
  WACZ.
- **A hidden secret sent over the network leaves no trace in the BrowserHive WACZ** (BrowserHive
  v29.0.0). The inline script sends the value as `/echo/text?v=<value>`, and web-fixtures sends it
  back in HTML. The value is random, has characters that change under `%`, HTML and JSON encoding, and
  carries a random 12-character hex nonce. The witness is the request log: the nonce shows the value
  reached the site. Neither the value's spellings nor the nonce is in any member of the BrowserHive
  WACZ (hex survives every encoding, so a form the list of spellings missed is still caught); the
  ledger's `archive` is `null`, `settings.secretArchive` is `{}`, and the
  [BrowserHive WARC](https://uraitakahito.github.io/browserhive-warc-spec/1.4.0/) has
  `BrowserHive-Redacted` and `/echo/text?v=***`.
- **A secret declared `keep` travels ledger → flow → crawl_host → BrowserHive and stays in the WARC as it
  was** — the control for the one above. Same sending, with `archive: "keep"` in the declaration: the ledger's
  `archive` is `"keep"`, the crawl_host step's run arguments carry `secret_archive`, `settings.secretArchive`
  names it, and the nonce is found in the WARC. A flow that forgets to carry `secret_archive` turns only this
  test red.
- **A required secret missing from Windmill is refused by the ledger with a 400 that names it, and
  no crawl row is created.**
- **Zod in a capture script works on a page with a strict CSP** (`zod.e2e.test.ts`). The seed is
  web-fixtures' `/csp/strict`, whose `script-src 'self'` forbids eval and reports violations to
  `/csp/report`. An inline script defines a `z.object` synchronously, calls `parse` after an `await`,
  then fetches `/plain-html?zod=<mark>`. The mark arrives and `/csp/report` is hit 0 times. The control
  is a capture script on the same page that calls `new Function` after an `await`, and its report does arrive.
  The control waits too because during the synchronous part of `page.evaluate`, CDP allows eval and
  the CSP is not consulted.
- **BrowserHive waits for a capture script that reads Zod to finish.** After a capture script that awaits 1.5 seconds,
  N in the page log's `script … finished after N ms` is at least 1,500. JavaScript wrapped in a
  function loses the Promise as its completion value and looks finished within milliseconds.
- **The JavaScript that ran stays on record.** The `source` in the BrowserHive WACZ's
  `behaviors/custom.jsonl` has `// zod <version> (MIT)` and no `import`.
- **A value of the wrong shape leaves the crawl succeeded and names the field.** With `safeParse` and
  `__bh.log.error`, the crawl succeeds and the page log's error line has the field's name.
- **An `import` in a form that is not accepted fails the crawl at compile**: `import { z as zod }`
  ends failed with `BH0003` in `error`.
- **The random values the page's JavaScript receives are recorded only when asked** (`random-record.e2e.test.ts`;
  needs BrowserHive v31.1.0 or later and web-fixtures v0.36.0 or later). The seed is web-fixtures'
  `/random/pick`, which draws once with `Math.random`. With `recordRandom: true` the BrowserHive WACZ has
  `random/values.jsonl`, `browserhive:capture.random` is `recorded: true` with as many draw lines as `draws`, and the
  crawl_host step's run arguments carry `record_random: true`. With `false`, `recorded` is `false` with
  `skipped: "not-requested"` and there is no `random/` entry.

- **Capture scripts whose code is kept out of the archive leave only an alias and a digest, and can be shown later**
  (`hidden-scripts.e2e.test.ts`; needs BrowserHive v35.1.0 or later and capture-ledger v0.130.0 or later). One crawl
  carries two hidden inline scripts, one after load and one before navigation, and one that is not hidden. Each has a
  random mark in its code and in its name. The requests web-fixtures received first show that all three ran. No member of
  the BrowserHive WACZ holds the marks or names of the two hidden ones, and their lines have only `profile`, `id`
  (`hidden-1` and so on) and `digest`. The third is found by the same search. The ledger's
  `pnpm run capture-scripts disclose` then writes the code and the random values, and the SHA-256 made from the two
  equals the `digest`. Neither the random values nor a SHA-256 of the code alone is anywhere in the WACZ, and the random
  values are not in the API's answer.

### robots.txt exemptions

`robots-exemptions.e2e.test.ts` registers rows through capture-ledger's `POST /api/robots-exemptions` and
starts crawls from web-fixtures' `/exempt/hub`, which robots.txt forbids (`Disallow: /exempt/`) and which
links to `/exempt/status/1`, `/exempt/status/2` and `/exempt/likes` (web-fixtures v0.39.0 or later).

- **With no row, the seed is skipped** with the reason `robots`, and web-fixtures never receives it.
- **With a row for the hub (`/exempt/hub$`, `seeds`) and one for the status pages (`/exempt/status/*`,
  `links`)**, web-fixtures receives the hub and the two status pages and never `/exempt/likes`. Every
  request under `/exempt/` carries the rows' User-Agent. The ledger's page rows name the row
  (`robotsExemptionId`), and the hub's WACZ has `browserhive:capture.robotsOverride`.
- **After both rows are revoked, the next crawl skips the seed again.**

**The subject the test signs in as must be allowed to edit the organization's exemptions.** From
capture-ledger v0.122.0, registering and revoking a row is decided by the permission service authzdesk
(`can_edit` on the area `webcapture/acme/robots-exemptions`): make the e2e user's sub a manager of the
tenant `webcapture/acme` (`authzdesk manager add webcapture/acme user:idp/<sub> --by <name>`) or give it
edit on the area. OpenFGA's `admin` (`fga:grant admin`) no longer grants this; without it the API answers
403 `no permission to edit robots exemptions`. capture-ledger must take its identity from JWTs, and the stack needs a
capture-ledger and a BrowserHive that know exemptions. The test revokes the rows it made; it also revokes
any active row on the web-fixtures host before it starts, so that a row left by a failed run does not
turn the next registration into a 409.

### The exemptions screen follows authzdesk

`exemptions-screen.e2e.test.ts` drives a real Chrome (puppeteer) through the real sign-in pages. It checks that
capture-workbench's robots.txt exemptions screen (`/exemptions`) changes as permissions are granted and
revoked in authzdesk (area `webcapture/acme/robots-exemptions`), with two people in separate browser
contexts:

- **The manager** is the e2e user (`E2E_SUBJECT`), a manager of the tenant `webcapture/acme`. It grants and
  revokes on authzdesk's area page. authzdesk has no API or CLI for granting `viewer`/`editor` (its API is
  `/api/check` only), and its "最近の付け外し" (recent changes) only records changes made through that page, so
  the test presses its buttons.
- **The checker** is `capture-scheduler-exemptions-check` (`E2E_EXEMPTIONS_USER`), a member of the IdP group `acme` who is not a
  manager. The test looks at the checker's screen:
  - **No permission**: no tab, and `/exemptions` says only that the user may not see it. The Capture scripts
    screen (`/capture-scripts`) says the user may not see capture scripts, and does not say that none are
    registered (CAPTURE-524).
  - **viewer**: the table is shown, a note replaces the registration form, and no row offers 取り消す (revoke).
  - **editor**: the registration form and 取り消す appear.
  - **Both revoked**: back to no permission, and authzdesk's recent changes show the four rows.
- The manager's screen shows the link to authzdesk's area page (CAPTURE-522); the checker's never does.
- In every state the band at the top (`#trouble`) stays hidden. The checker cannot start crawls, so capture-ledger
  answers its capture scripts list as if none were registered (an empty 200; 404 `not found` up to v0.124.0).
  capture-workbench tells "no permission" from `canSubmit` in `/api/me`, and shows it in the list, not as a
  failure in the band.

The words are not copied into the test: it reads them from capture-workbench's `/i18n/ja.json` by key.

**Passwords are set by the test and kept only in memory.** On every run the test gives both users a new random
password through Floci's `AdminSetUserPassword` and signs in at once; nothing is written to a file or a log.
This is what capture-ledger's `idp:token` already does for test users. So a password someone set by hand for
`capture-scheduler-exemptions-check` stops working after a run, and two e2e runs at the same time can sign each other out of
`capture-scheduler-e2e` (the test then fails saying so). The user pool is looked up by name with Floci's `ListUserPools`; the test does
not read capture-ledger's `.dev/idp.env`.

**It leaves nothing behind.** Before it changes anything, it checks that the checker has neither relation;
if it has one, someone granted it outside the test (or a run was killed halfway), and the test stops without
touching it — revoke it on authzdesk's area page and run again. It also checks that the checker is listed in
authzdesk's "add a person" form before pressing anything: that list always has someone selected, so pressing
without the checker in it would grant the first person instead. Before adding its exemption row, it revokes any
row a killed run left on its own host. Afterwards it
revokes only what it granted and is still granted, and revokes the one exemption row it added (on the host
`exemptions-screen.e2e.invalid`, never crawled — 取り消す is shown only on an active row). This also runs
when a test fails.

doctor (`pretest:e2e`) does not look at what this test needs — capture-workbench, authzdesk, the checker in
`acme`, the e2e user as manager. The test fails with the reason when one is missing. To run it alone, without
doctor:

```sh
./node_modules/.bin/puppeteer browsers install chrome   # once; install does not fetch Chromium
pnpm exec vitest run --project e2e test/e2e/exemptions-screen.e2e.test.ts
```

### Scheduled runs

The clock is in capture-ledger ([Schedules](https://uraitakahito.github.io/capture-ledger/schedules/));
this repository only runs the levels it is handed. So `schedule.e2e.test.ts` looks end to end: it makes a
schedule with `POST /api/schedules` and asks for one run with `POST /api/schedules/:id/run` (run now).
The run goes through the real flow, the page is captured, and the crawl's row names the schedule. The
same file pauses, resumes and deletes a schedule, and checks that the ledger refuses an unreadable cron,
a cron that runs too often, and a name already in use.

**No test waits for a scheduled run.** doctor checks once, before any test: with `--e2e`, its 定期の回
(scheduled run) line is ✗ while one is running. Once the e2e is going, the latest crawl is always recent,
so the tick holds due runs back for quiet (10 minutes by default).

## What is not covered

A run that starts on its due time does not go through the e2e: it waits for quiet, so the test uses run
now, which does not. The tick's choices are left to capture-ledger's unit tests and its
`schedules-smoke`.

Run now does not wait for quiet during an e2e either. Press it on another schedule and a run can start
between two tests, and the test after it gets 409.
