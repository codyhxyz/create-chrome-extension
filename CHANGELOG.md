## [0.5.1] — 2026-12-31

### Fixed
- **`submit` can take a private item public.** When the visibility changes, the store asks a second time, and `submit` didn't answer. It now does with `--change-visibility`. Without the flag it stops, submits nothing, and quotes the store's question.
- When `submit` or `cancel-review` gives up, the error quotes any dialog that is open.

## [0.5.0] — 2026-12-31

### Added
- **Updates need no API credentials.** `cws-dashboard.mjs upload <itemId> <zip>` puts a new version in the item's draft and reads the version back. Then `fill` and `submit`, as for a first submission.
- `watch <itemId>` reads the status every 30 minutes and ends when the review is over.
- `npm run test:dashboard`, also in CI: runs the script against a stand-in for Chrome and the dashboard.

### Changed
- `cws-ship` and the publishing directive no longer hand an update's zip to the user. Private to Public is written down: change `visibility`, `fill`, `submit`; no new version.
- `js` returns objects, numbers and `null` as they are, no longer as text ("[object Object]"). A snippet that throws or does not parse is now an error.
- `submit` and `cancel-review` exit 1 with `status-did-not-change` when the store does not confirm.

### Fixed
- `submit` reported `ok: false` for an update that had gone through: the open page keeps its old status. It now loads the page again. `cancel-review` had the same flaw, and reported `ok: true` whatever happened.
- When Google wants the user to sign in again, every command says `not-signed-in`, where it used to say `dashboard-did-not-load`, and `doctor` loads the dashboard before it says ok. Other pages that don't load are quoted in the error.
- Commands could read the page they were leaving instead of the one they had asked for.
- `save` loaded the form again before saving it, which could drop what `set` had filled in.
- `create --dry-run` no longer opens the upload dialog.

## [0.4.0] — 2026-12-30

### Added
- **First submissions need no dashboard work.** `cws-dashboard.mjs create <zip>` makes the item, and `fill <itemId>` sets every field and picture on the Store listing, Privacy and Distribution tabs from `store/listing.json`, saves, and reads back what the store kept. First used to submit List Search for Google Maps.
- `add-me-as-tester`, for private test releases.

### Fixed
- The dashboard script talks to the Chrome the user signed in to, by process. By name, macOS could send commands to a headless Chrome that another program had started.
- Helper code ran once per page and then failed without an error, so `submit` and `cancel-review` could report the wrong status.
- Finding a tab takes 0.1 s instead of several seconds with many tabs open, and commands no longer take over a dashboard tab that is open for something else.
- `--dry-run` counts wherever it appears on the command line.

## [0.3.1] — 2026-11-26

### Changed
- **New project icon at `assets/icon.svg`**: a puzzle piece carrying a publish arrow, replacing the blue "E" placeholder. It is the one source for the icon: `@wxt-dev/auto-icons` builds the extension's icons from it, `plugin.json` names it in `icon`, the README header shows it, and `marketing/og.config.mjs` points the og card at it (`icon` field, og-card in create-claude-plugin 0.5.2+). `assets/og.png` is re-rendered with it.

## [0.3.0] — 2026-10-29

### Added
- **Listing-copy lint** (ship mode): `listing-copy-placeholder` (`Lorem ipsum`; uppercase `TODO` / `TBD` / `FIXME`), `listing-copy-test-wording` ("debug build", "for testing purposes"), `listing-copy-other-store` (Firefox / Edge / Opera add-ons, App Store, Google Play: Yellow Argon risk), all warn; `listing-copy-unfinished` ("coming soon", "public beta", "pre-release"), info. Checks the title, summary, their `_locales` translations and `store/listing-description.txt` (with line numbers). Ported from the content checks in `asc validate`.
- `validate-cws.ts --strict`: warnings block too. New `info` severity that never blocks. The JSON envelope gains `strict`, `summary.info` and `summary.blocking` (additive).
- `publish-cws.ts --dry-run` (also `npm run ship -- --dry-run`, `CWS_DRY_RUN=1`): exchanges the token and reads the item to prove the secrets work, reports what it would upload and publish, changes nothing.
- `cws-dashboard.mjs --dry-run` for `set`, `save`, `submit`, `cancel-review` and `js`: reads the page and reports the diff / button state / blockers without filling or clicking.
- cws-ship marks every command it runs as read-only, local or remote.

### Changed
- **`publish-cws.ts` exit codes are one per terminal state:** 0 live, 1 rejected, 2 setup, 3 failed / upload-failed, 4 error, 7 in-review, 8 timeout. `in-review` used to exit 0 and is now 7, the normal result of a submission, so `npm run ship` exits non-zero on success-pending. The JSON envelope gains `exitCode` and `dryRun`.

### Fixed
- CI on main was red: the validator snapshot test still expected 16 structural / 22 ship rules, and compared the ship findings against the error set although the warn rule `ship-ready-promo-tiles` also fires on the factory. It now counts 17 / 26 and compares error findings only.

## [0.1.0] — 2026-04-19

### Added
- First plugin release packaging the six existing factory skills:
  - `cce-init` — onboarding interview that strips unused entrypoints, delegates content/screenshots/video, confirms structural-green
  - `cws-content` — fills listing copy (name, description, host origins, welcome) and clears the four content rules
  - `cws-screens` — interviews + generates the five Chrome Web Store screenshots
  - `cws-ship` — gates on the validator, version-syncs, and submits via the CWS API (with manual-zip fallback)
  - `cws-video` — interviews + generates the 30-second promo video via the external hyperframes skill
  - `setup-cws-credentials` — walks Google Cloud project + OAuth client setup and harvests refresh tokens
- `.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json` so the repo is installable via `/plugin marketplace add codyhxyz/create-chrome-extension`.
