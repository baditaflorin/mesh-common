# Changelog

## Unreleased

### Added

- Two tests keep apps small: no module may do anything just by being imported,
  and an app that only uses `useYRoom` must get only the room code.
- `scripts/probe-live.cjs` checks published apps: three tabs on an invite link,
  and a new visitor on the plain link. It reports blank tabs, page errors, error
  boundaries, loops, an ignored invite link and a shared "default" room.

### Changed

- **New apps from the scaffold work again, with a clean `npm audit`.** A new
  app failed its first build (no `@types/node`). The template now has it, moves
  to vite 7.3.8, vitest 5 and jsdom 29, pins Playwright to the 1.60.0 that this
  repo uses, and type-checks `mesh-common` against the app's own React types.
  Vitest 4 is not used: npm 10 cannot install it next to `../mesh-common`
  (`Cannot read properties of null (reading 'edgesOut')`).
- **Apps get about 95 KB smaller (compressed) on their next build**, a third of
  their first load. `package.json` now declares `sideEffects`, so a bundler
  leaves out the modules an app does not use, with the packages only they need.
  If you add code that must run on import, the tree-shaking test will fail: move
  it into a function the app calls.
- **The front page says "more than 200 apps"** instead of 134, and shows the
  current version. The demo list gains recordings for codenames, most-likely,
  picker and reaction, so it now holds 205 apps.
- **The plain link of an app no longer puts strangers in one room.** Apps fell
  back to a room called "default", so everyone who opened the bare address met
  there. `initialMeshRoomId(config)` now picks the room: the one named by the
  link (`#r=…`), else the one this browser was in last, else a new private name
  such as `k7mq-2xrd-9wpt` (`generateMeshRoomId()`, about 59 random bits). A
  "default" saved by an older build counts as no choice and is replaced once;
  typing "default" or opening a link to it still works. The scaffold uses it;
  published apps need the one-line change in `App.tsx` and a rebuild.
- It also reads the invite link itself, so apps with a hand-written config (32
  of them) follow `#r=` links. Before, they ignored the link, and phones met
  only because every phone was in "default".
- An invite opened in a tab that already shows the app now switches rooms.
  Only the hash changes in that case, and `MeshShell` ignored it.
- The Room ID field no longer lets a phone keyboard capitalise the first letter,
  which opened a different room.

### Fixed

- **`useOfflineQueue` no longer leaves an item waiting forever.** An item added
  right after the last one was sent, before React had rendered the empty queue,
  stayed in the queue while online until something else changed it: the drain
  loop had ended, and the queue length looked the same as before, so no new one
  started. This also made the back-off test fail at random.
- **Scanning somebody inside an app works from a private room.** Apps take only
  the peer id from a scanned code, so with a room each, Ben scanned Ana and
  stayed in his own room, next to an unknown person. `useQRScanner` and
  `QRExchange` now see that the code is a link of the same app to another room:
  the shell moves there in place (what was typed stays), waits for the other
  person's entries, and hands the same scan to `onScan`, once. It asks first
  when somebody else is, or was, in the room being left. Everything else goes to
  `onScan` as before: codes of the same room, `mesh://` codes (printed eggs and
  posters), links of other apps, and codes with a marker such as `STEP` instead
  of a peer id. An app names the markers that do belong to one room with
  `roomMarkers: ["STAMP"]`. A paste box that calls `parseScanPayload` itself asks
  `scanner.followRoom(text)` first. Published apps need a rebuild.
- **`CrdtInspector` stopped refreshing its list.** It recomputed only when the
  room object changed, which no longer happens on presence updates (#133). It now
  refreshes on every document update and once a second.
- **`meshNow()` could return half a millisecond.** With an even number of
  clocks, two phones being the common case, the median is the average of two
  values, so shared timestamps such as `mesh-snap`'s shutter fire time ended in
  `.5` whenever the two offsets differed by an odd number. It now returns whole
  milliseconds, like `Date.now()`.
- **Settings could blank the whole app.** With the room busy, opening Settings
  could end in React error #185 (an update loop inside the old Radix dialog
  ref handling) and unmount the page. The six Radix packages move to current
  releases (`react-dialog` 1.3.6). In Shared Timer's browser suite the loop
  showed up in 9 of 10 runs before and 0 of 10 after. Bundles grow by about
  18 KB of uncompressed JavaScript. Published apps need a rebuild to get this.

### Security

- **BREAKING (`useFairRng` wire format and timing):** a commitment is now bound
  to its room, key, reroll count, player list and peer, so a copied one no
  longer verifies (with the old XOR seed, a copy could cancel its original).
  Each listed phone freezes the commitments before revealing, and the seed is a
  SHA-256 over their salts. `seed` is now null, and `shuffle` returns its
  input, until every listed peer has revealed; before, it was built from
  whichever reveals had landed. A changed player list is a new round, and going
  back to an earlier list brings its result back. A phone that is not in
  `peerIds` only watches. The draw waits for every listed peer: phones must
  pass the same list, or those that see an extra player stay at null. An app
  that freezes its list must refresh it when it rerolls (`mesh-picker` does this
  today and needs that change before its next build). Rerolls are stored differently, so they can't be
  blocked by writing a huge number. All phones in a room need a build with this
  change. Writes are still unsigned: a hostile peer can stall a round, make
  phones disagree, force rerolls, or edit the list that `peerIds` comes from.
- `useCommitRevealHook` lists a peer's reveal only when it matches that peer's
  own commitment; before, `entries` held whatever had been written.
  Commitments made by older builds still open.
- `useFileShare` checks what it receives. Files whose manifest is malformed,
  larger than `maxBytes` or claims too many chunks are not listed, and a file is
  `complete` only when its bytes add up to `size`. `blobOf` types anything other
  than raster images, audio, video, plain text and PDF as
  `application/octet-stream`, so a shared HTML or SVG file can no longer run on
  the app's origin. Download names lose path and control characters. `send`
  rejects a `chunkBytes` so small that receivers would ignore the file.
  New chunks no longer re-read earlier ones, and progress renders at most every
  100 ms.
- Junk values written by a peer (a `BigInt`, say) no longer crash
  `useFairRng`, `useCommitRevealHook` or `useFileShare`.
- `SafeMarkdown` / `renderMarkdownToSafeHtml` now check links with the URL
  parser through `safeUrl()` (http, https, mailto, tel) instead of a scheme
  regex on the raw attribute. Obfuscated links such as `jav&#x09;ascript:` or
  a leading control character previously passed the filter and rendered as
  clickable `javascript:` links; `data:`, `blob:` and `file:` links are now
  removed too. The normalized URL is written back to `href`, and rendering
  uses a private `Marked` instance instead of changing the global `marked`
  options.
- `useSignedWrite` and `useModerator` now fail closed: a record or claim
  verifies only when the author has a TOFU registry entry whose pinned pubkey
  matches. Before, an unregistered peer, or an impostor who had overwritten
  the victim's registry entry, was accepted. `setSigned` and `claim()`
  publish the author's registry entry in the same Yjs transaction.
- **BREAKING (signed-record format):** `useSignedWrite` signs a
  domain-separated envelope that includes the room, map and entry key, so a
  valid record replayed under another key, map or room no longer verifies.
  Records signed by older builds no longer verify; rooms are not persisted,
  so this only affects old and new tabs mixed in one live room.
- Moderator claims may last at most one TTL and may not start more than five
  minutes in the future, so a claimant can no longer hold the role
  indefinitely. With `autoRegister: false`, the app must register the peer
  itself before claiming.
- Fleet-identity handoff links (`#fp=`) can no longer take over an identity
  silently. A link that would replace this browser's credentials or a
  different fleet persona is held as `pendingHandoff` until the user accepts
  it in `FleetIdentityPanel` (`acceptHandoff` / `dismissHandoff`); before, any
  link anyone sent overwrote the stored write token. `MeshShell` now reads
  the link on mount and opens Settings when a decision is waiting.
- The `fp` parameter, which carries a write token, is now always removed from
  the address bar, from any position and when invalid. Before, it stayed in
  the URL unless it was the first parameter and parsed cleanly, so it ended
  up in history, shared links and copied diagnostics. `MeshErrorBoundary`
  diagnostics now redact the whole URL fragment, and `createMeshConfig` keeps
  `fp` (instead of wiping it) when it cleans a room deep link.
- **BREAKING (`useOfflineQueue` default):** without a `storageKey` the queue
  is now in-memory only. The old default key `mesh-offline-queue` was shared
  by every app on the GitHub Pages origin, so one app replayed another app's
  queued items through its own `flush`; that key is no longer read. Pass a
  key naming your app and room. Persisted items are now shape-checked and can
  be filtered with the new `validate` option.
- Dependencies with open security alerts are updated. `zod`, the one runtime
  dependency affected, now has a floor of `^4.6.6` (memory exhaustion while
  validating, GHSA-mrhx-c7xc-m3w5), so an app can no longer resolve the older
  4.4.x against this package. In this repo's own lockfile: `vite` 8.3.8,
  `vitest` 4.1.12, `undici` 7.30.2, `source-map-js` 1.2.2, `ws` 8.23.0 and
  `parse5` 8.1.1. The exact `overrides` for `undici` and `@vitest/mocker`,
  which held both at vulnerable versions, are removed.

### Fixed

- `useYRoom` now returns the same object while the room and peer count are
  unchanged, instead of a new one on every presence update. An app that built a
  clock with `useMemo(() => createClockSync(room.provider), [room])` looped
  forever (React error #185), because publishing the clock produced a new room.
  Presence updates still re-render. A memo or effect keyed on `room` no longer
  re-runs for them.
- `useRoomLifecycle` reads the `{ connected }` that y-webrtc actually sends. It
  looked for `{ status }`, so every status event read as disconnected; the new
  room object on each presence update had been hiding that.
- `useThreadedMessages` no longer hangs the tab on hostile records. A record
  whose `id` differed from its map key could splice itself into its own
  subtree and loop the tree walk forever; such records, and records with a
  non-string `by`, a non-finite `at` or a non-string `parent`, are now
  ignored. The walk is iterative and visits each id once, so a reply chain
  thousands deep no longer overflows the stack.
- `useTypedArray().delete(i)` now deletes the `i`-th item of `items` (the
  validated view). It used the raw Y.Array index, so one invalid entry from a
  peer made it delete the wrong item. Deletes run in one transaction and still
  hit the rendered item if a remote insert shifted positions.
- `useOfflineQueue` no longer stops draining when an item is enqueued during
  a retry back-off (the back-off timer was cleared but its wait never
  finished), and a key change mid-flush settles the delivered item under the
  old key without writing the old room's items into the new key.
- `buildHandoffUrl` with a target that already has a fragment now appends
  `&fp=…`; it used to produce `#r=room/&fp=…`.

- `clockSync` no longer drifts: a peer is re-sampled only when its published
  timestamp changes. Before, every awareness change re-read the old timestamp
  against the current time (a peer 250 ms ahead read as up to -1250 ms) and
  kept a silent peer's sample from expiring. The median now includes this
  peer's own clock, so peers agree on mesh time instead of each adopting the
  other's clock, and clocks more than 10 minutes off are ignored.
- `useMultiRoom` no longer tears down every room when the room list changes:
  `add()` used to replace existing rooms with new, empty docs. Rooms are now
  torn down only when removed, on unmount, or when the endpoints change.
- Room boot no longer hangs: the TURN credential fetch times out after 3 s
  and falls back to STUN, and signaling/TURN URL reads fall back to the
  defaults when `localStorage` is blocked.
- Fixed `useScheduledCue.scheduleIn()` rejecting a delay exactly equal to `minLeadMs` when a shared clock advanced between internal reads. A one-second cue can now be scheduled reliably at its configured one-second minimum.
- Permission gates now retain an explicit Enable path on Safari and embedded
  browsers when `navigator.permissions` is absent or rejects a particular
  descriptor; a successful gesture-bound request becomes the truthful ready
  signal. Camera errors clear for a later gesture retry, and persisted media
  consent never opens a camera on mount.
- Room diagnostics keep retry/stale state through peer-awareness wrapper
  updates, recovered lifecycle connections clear old errors, and session
  rosters no longer collapse simultaneously connected tabs by browser id.
- Countdown/cue visuals no longer announce every tick to assistive technology;
  optional announcements occur only on meaningful lifecycle transitions.
- Legacy `MeshShell` apps keep their full-height dark layout while adopting
  semantic theme variables. Apps whose features own a room after an explicit
  gesture no longer show a fabricated lifecycle state or connection panel.
- Opening Settings with an awareness-backed room no longer enters a React
  update loop. `useNetworkQuality` now keys its ping lifecycle to the stable
  Yjs document and callback rather than the awareness API or transient room
  wrapper recreated by awareness updates.
- Generic browser probes now recognize the accessible `Settings` dialog used
  by `MeshShell`. First-visit onboarding sheets are closed only for assertions
  that require the underlying page or a clickable feature control, so smoke,
  mesh, performance, and leak checks remain meaningful without changing an
  app's onboarding behavior.
- `useCrdtUndo` now accepts concrete Yjs shared types such as
  `doc.getText()`, `doc.getArray()` and `doc.getMap()`. `CrdtUndoScope` was
  `Y.AbstractType<unknown>`, which rejected all of them at compile time; it is
  now `Y.AbstractType<any>`, the type `Y.UndoManager` itself accepts.
- `useSpeechSynthesis` unsubscribes from and cancels the speech engine it
  subscribed to on unmount, instead of re-reading `window.speechSynthesis`,
  which threw when the global had been replaced or removed in the meantime.
- `scripts/check-docs-updated.sh` now lists exports with the TypeScript
  compiler API (`scripts/list-public-exports.mjs`), so it sees all 747 public
  exports of `src/index.ts`, including multi-line and type-only
  `export { … }` and `export * from` re-exports. The old awk parser saw 122.
  `--range A..B` compares against the merge-base, unknown revisions exit 2,
  and `_`-prefixed names are ignored as documented.
- The test suite no longer uses `environmentMatchGlobs`, which Vitest 4
  dropped; DOM tests select jsdom with their `@vitest-environment` docblock. A
  shared setup file runs React Testing Library `cleanup()` after each test, and
  the per-test timeout is 15 s so slow tests do not time out on a loaded host.
  Tests that spawn node, bash or git, or load the TypeScript compiler, get
  60 s (`tests/timeouts.ts`).
- `tsc --noEmit` now type-checks `testing/` and `tests/` as well as `src/`.

### Added

- Woodpecker CI (`.woodpecker.yml`) on pull requests and pushes to `main`:
  `npm ci`, `tsc --noEmit`, `vitest run`, `npm run demo:check`, and on pull
  requests the docs gate against `origin/main`.
- `defineInteractiveArtifact` / `parseInteractiveArtifact` for strict,
  versioned, public-only interactive-artwork manifests; `useArtworkTarget`
  normalizes QR, marker, and adapter-provided reference-image detections with
  confidence and stale-tracking bounds.
- `useMicrophone`, `useSpeechSynthesis`, and `useVoiceTurn` for explicit
  microphone lifecycle, browser-native speech output, and an abortable,
  provider-neutral local conversation turn. They intentionally do not ship
  AI-provider keys, model prompts, analytics, or visitor persistence.

- **Visual foundation for product-quality first views:** `createMeshConfig`
  now separates a stable `appName` from a human `displayName` and optional
  `visualProfile`. `MeshAppBar`, `MeshVisualProfileProvider`, `MeshSurface`,
  `MeshButton`, `MeshStatusPill`, `MeshPresence`, and `MeshLaunch` give apps a
  calm visual vocabulary for entry states, hierarchy, presence, and primary
  actions without forcing a single app skin. Apps opt into the text-first
  `MeshShell` utility bar with an explicit `shellLayout`, replacing emoji
  floating controls and permanent source/tip/version footer; source, support,
  version, and commit now live in Settings → About. `meshAccentText()` and
  `MeshThemeProvider` automatically select a readable black/white action
  foreground when an app supplies only a hex accent.

- **Fleet UX foundation (20 composable improvements):** `MeshAppProvider`,
  `MeshAppFrame`, `useRoomDiagnostics`, `MeshRoomGate`,
  `MeshConnectionPanel`, `MeshCapabilityGate`, `MeshReadinessPanel`,
  `MeshAsyncAction`, `MeshThemeProvider`, responsive layout primitives,
  accessible form/listbox primitives, `MeshRoster`, `MeshSessionProvider`,
  `useMeshMediaFlow`, `MeshCountdown` / `MeshCueBanner`,
  `defineSharedEntity`, `MeshOnboarding`, and `evaluateMeshUxContract`.
  New apps can now share capability/readiness gates, connection diagnostics,
  accessible feedback, mobile-safe layout, explicit media flows, and a
  deterministic fleet UX release check rather than rebuilding them per app.
- The application scaffold now composes `MeshThemeProvider`,
  `MeshAppProvider`, and `MeshAppFrame`, and `MeshUiToaster` follows the
  active mesh theme instead of always rendering dark.
- **Fleet compatibility bridge:** every existing `MeshShell` app now receives
  `MeshThemeProvider`, `MeshAppProvider`, and `MeshSessionProvider` without a
  source-tree rewrite. Room-backed apps also get contract-safe lifecycle
  markers and progressive connection diagnostics inside Settings. The shell
  uses the new `useNetworkOnline({ probeUrl: false })` passive mode, so this
  shared context and newly scaffolded apps do not add a third-party
  reachability request to every visit. Feature-owned room apps can report an
  honest post-gesture connection through `MeshShellConnectionBridge` rather
  than creating a second transport just for shared chrome.
- `fleet-ux-check.mjs` is a catalog-driven, read-only 20-app batch verifier
  with bounded typecheck/unit/smoke/e2e execution and unique Playwright ports.
  `install-ux-foundation-probe.sh` installs the observable per-app shell
  contract test before an app release. It also refreshes generic smoke/mesh,
  performance, and opt-in memory-leak probes: they derive the app path from
  `package.json`, handle first-visit Settings sheets safely, ignore disabled
  controls, and give an explicitly enabled long leak run a duration-aware
  timeout.
- `useImageCapture` now provides `captureBlob()` for an explicit, local JPEG
  Blob capture path; `useFileShare` yields between bounded chunk batches so a
  camera image cannot monopolize the mobile browser main thread while sharing.
- `useFileShare` writes the room's stable per-app `deviceId` into each manifest
  when available, so gallery UIs can attribute shared items across a browser
  reload without exposing a fleet-wide identifier.
- `useScheduledCue`: a validated, timestamped one-shot cue for shared-clock rehearsal flows, with bounded lead time, cancellation, expiry, and lateness diagnostics. It is transport-agnostic by design so an installation can retain the app API while moving beyond a small WebRTC room.

- `useSharedStickyBoard`, `useSharedWordRelay`, `useSharedPixelGrid`,
  `useSharedCaptionContest`, and `useSharedBingoBoard` for bounded,
  peer-attributed creative play and facilitation without service-side state.
- `useSharedBookmarks`, `useSharedMessages`, `useSharedCountdowns`,
  `useSharedInvites`, and `useSharedChoices` for browser-local shared sessions.
- `useSharedRatings`, `useSharedWordCloud`, `useSharedLottery`,
  `useSharedMilestones`, and `useSharedPlaylist` for group feedback and facilitation.
- `useSharedPairings`, `useSharedTurnOrder`, `useSharedBudget`,
  `useSharedCardStack`, and `useSharedHost` for small group activities.
- `useSharedPoll`, `useSharedRoles`, `useSharedNotes`, `useSharedRound`, and
  `useSharedReactions` for small browser-local sessions without app-specific
  CRDT plumbing.
- `useSharedRsvp`, `useSharedAgenda`, `useSharedScoreboard`,
  `useSharedPromptDeck`, and `useSharedResponses` for peer-attributed event,
  facilitation, game, and response state without a service-side database.
- `useSpeechRecognition`, `useGamepad`, `usePointerLock`,
  `useLocalGeolocation`, and `useFileDownload` for explicit local input,
  location, and export capabilities.
- `useFullscreen`, `usePageVisibility`, `useInstallPrompt`, `useNotification`,
  and `useBeforeUnload` for explicit browser presentation, lifecycle,
  installation, notification, and unsaved-work flows.
- `useSharedChecklist`, `useRoomCapacity`, `useImageCapture`, `useFileDrop`,
  and `usePermission` for validated checklist/capacity state and explicit,
  browser-local capture, file selection, and permission flows.
- Central demo taxonomy: every recorded app now resolves a category,
  subcategory, and multi-use-case list into `docs/demos/taxonomy.json`; the
  catalog provides corresponding searchable filters. New app scaffolds include
  `mesh-service.json` as the repository-level declaration contract.
- Catalog recording gate: `npm run demo:check` verifies every app scenario
  has an `OK` status plus non-empty `demo.gif` and `preview.png` before a
  catalog build can proceed.
- `useAvailabilityGrid`, `useRankedBallot`, `useSharedForm`,
  `useMediaRecorder`, and `useScreenShare` for shared scheduling/voting/form
  state and safe browser capture lifecycles.
- `useSharedSet`, `useSharedCounter`, `useCrdtMigrations`,
  `useSharedSearchIndex`, and `useSharedTagIndex` for validated shared data
  membership, attributed counts, schema evolution, and local collection views.
- `useRoomLifecycle`, `useMediaSession`, `useHapticPattern`,
  `useOrientationLock`, and `useIdleDetector` for room status, browser media
  integration, device feedback/orientation, and privacy-safe idle state.

All notable changes to `@baditaflorin/mesh-common` are recorded here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

The `scripts/check-docs-updated.sh` pre-commit hook fails any commit that
adds a new `src/index.ts` export without a corresponding entry here and a
mention in `README.md`.

### Added

- **Third primitive wave:** consensus actions, CRDT snapshots, resilient retry
  state, a QR sharing dialog, and rate-limited live announcements.

- **Second primitive wave:** capacity reservations, soft turn locks, quorum
  state, peer capability negotiation, and an accessible permission gate.

- **First primitive wave:** `useSharedCollection`, `useSharedQueue`, and
  `useSharedTimer` provide validated list coordination, expiring FIFO claims,
  and drift-free shared timing without app-specific CRDT copies.
- **`useCrdtUndo` and `useClipboard`:** scoped Yjs history with explicit
  capture boundaries, plus resilient copy/read capability state and feedback.
- **`MeshDialog` and `MeshConnectionStatus`:** public, accessible shared
  chrome for standard modals and consistent room/network health feedback.

## [0.13.0] — 2026-08-18 — TRL audit: signing, sealed bids, unauthorized writes

Five fixes from a broader source-vs-claims audit of the library (the same
kind of audit that found the `useFairRng` gap fixed in 0.12.0).

### Fixed

- **`identity.ts` (`canonicalize`) — security fix.** `signPayload` /
  `verifyPayload` / `hashPayload` canonicalized a payload via
  `JSON.stringify(payload, Object.keys(payload).sort())`. That looks like a
  sorted-keys canonicalizer but isn't one: `JSON.stringify`'s array-form
  replacer applies the _same_ top-level key allowlist recursively, so any
  nested object whose keys aren't also top-level names of `payload`
  serialized as `{}`. `useSignedWrite`'s `SignedRecord` always wraps writes
  as `{ payload: T, peerId, ts }` — for any object-shaped `T` (the common
  case), the actual payload content was never part of what got signed, so a
  peer could swap it in a "signed" record without invalidating the
  signature. Replaced with a real deep canonicalizer that sorts keys at
  every nesting level. **Signatures/hashes over nested payloads now differ
  from before** — anything persisted with the old (broken) signing no longer
  verifies; this only affects payloads that contain nested objects.
- **`useBid` (`src/multiplayer/useBid.ts`) — security fix.** Revealed bids
  were included in `revealed`/`winner` synchronously, before their async
  `verifyReveal()` check resolved; a failed verification only logged a
  `console.warn` and never excluded the bid. A peer could reveal an amount
  that didn't match their commitment and still win. Reveals are now
  verified before being counted, mirroring `useFairRng`'s async-gated
  pattern.
- **`useChallenge` (`src/multiplayer/useChallenge.ts`) — security fix.**
  `accept`/`decline`/`cancel` had no ownership check — any connected peer
  could resolve or cancel a challenge between two other peers. `accept`/
  `decline` now require `room.peerId === challenge.to`; `cancel` requires
  `room.peerId === challenge.from`.

### Changed

- **BREAKING: `useXP`'s `awardTo` now no-ops unless authorized.** It was
  documented as "moderator-issued" but had no check at all — any peer could
  grant arbitrary XP to anyone. Added an opts.`canAwardTo(peerId)` predicate,
  checked before every `awardTo`; it defaults to always-false, so `awardTo`
  is disabled until an app explicitly wires an authorization check (e.g.
  `canAwardTo: () => moderator.isMe`). `awardXP` (self-award) is unaffected.
- **BREAKING: `useTeams`'s `balance()` now no-ops unless authorized.** Any
  single connected peer could call `balance()` at any time to unilaterally
  reassign everyone's team, including mid-match. Added an
  `opts.canBalance()` predicate, checked before every `balance()`; it
  defaults to always-false. `switchTo` (self-assignment) is unaffected.

## [0.12.0] — 2026-08-04 — useFairRng: real commit-reveal

### Fixed

- **`useFairRng` (`src/useFairRng.ts`) — security fix.** It previously wrote
  each peer's raw random salt straight into a shared `Y.Map` and never used
  this repo's own `commit()`/`verifyReveal()` primitives, despite
  `useCommitRevealHook` (added in the same original commit) already existing
  to do exactly this. Because Yjs syncs live, any peer could watch every
  other peer's salt land before contributing (or withholding) its own, and
  `rerollMine()` let a peer republish unlimited fresh salts while watching
  its own live-updating result — so a patient or rushing peer could steer
  the "fair" outcome. `useFairRng` is now built on `useCommitRevealHook`:
  peers publish a SHA-256 commitment first, reveal only once every peer in
  a new required `peerIds` option has committed, and a reveal that doesn't
  verify against its commitment is dropped before combining. `mesh-mafia`'s
  independent role-dealing implementation already did this correctly and
  was the reference for this fix.

### Changed

- **BREAKING:** `useFairRng(room, key, opts)` — `opts.peerIds` is now
  required (pass your room's live roster, e.g. `useRoster().present`); it's
  the quorum the hook waits on before allowing a reveal.
- **BREAKING:** `rerollMine()` is replaced by `rerollRound()`. A reroll now
  resets the _whole room_ to a fresh blind commit-reveal round instead of
  letting one peer swap out only their own already-revealed salt — the
  in-place swap was itself part of the exploit (spam-reroll while watching
  your own screen for a result you like).
- `src/multiplayer/usePairing.ts` updated to the new `useFairRng` signature.

## [0.11.2] — 2026-06-24

### Changed

- Updated the demos dashboard to link directly to running GitHub Pages sites for Rootless Computing and `mesh-common`.
- Integrated a styled info banner explaining the rootless computing paradigm on the demos page.
- Made the demos build script search for `services-registry` dynamically across both sibling and parent directories.

## [0.11.1] — 2026-05-31 — useTone pitch glide

### Added

- `ToneSpec.glideTo` — optional target frequency the pitch ramps to over the
  note's `duration` (a chirp). Lets `useTone` faithfully reproduce the
  frequency-glide cues in mesh-firefly-walk (880→440) and mesh-pair-rotation
  (560→800), which the fixed-frequency API could not express.

## [0.11.0] — 2026-05-31 — three consolidation primitives: useTone, useSharedStrokes, useHotkeys

A fleet survey found three patterns still hand-rolled across apps despite the
~90 existing primitives. Each new primitive is backed by real consumers (not
speculative API surface), and `mesh-clap-track`/`mesh-tap-symphony` even
shipped a byte-identical `drums.ts` copy.

### Added

- **`useTone` / `createToneEngine`** (`src/useTone.ts`) — WebAudio cue engine.
  Owns one lazily-created `AudioContext`, plays short oscillator tones with an
  exponential gain envelope, and `resume()`s the (browser-suspended) context on
  first use — the autoplay-resume step every hand-rolled copy quietly relied on
  being inside a click handler for. `play(spec)` / `sequence(specs)` / `beep()`.
  React-free engine + `useTone()` hook that closes the context on unmount.
  Replaces the duplicated oscillator+gain code in mesh-doorbell, mesh-metronome,
  mesh-firefly-walk, mesh-pair-rotation and ~6 more.
- **`useSharedStrokes`** (`src/useSharedStrokes.ts`) — collaborative freehand
  drawing over `Y.Array<Stroke>`. The app keeps the canvas + pointer handling
  (draw locally for low latency); the hook owns replication, `add(points,
style)` (commit on pointer-up), `clear()`, `undoLast(peerId?)`, and a
  `replay(ctx, { clear })` helper that lifts the duplicated `strokes.forEach(…
ctx.stroke())` loop. `Stroke` matches the flat `[x0,y0,x1,y1,…]` shape
  pictionary/exquisite-corpse/brain-write/light-paint/retro defined locally.
- **`useHotkeys`** (`src/useHotkeys.ts`) — normalized keyboard-shortcut binding.
  Case- and modifier-order-independent combos (`"space"`, `"ctrl+enter"`,
  `"shift+?"`, `cmd`/`option` aliases), skips events from input/textarea/select/
  contenteditable by default (so a spacebar shortcut never eats a typed space),
  and reads the handler map via a ref so passing a fresh object literal each
  render does not re-subscribe. Replaces ad-hoc `addEventListener("keydown")`
  in mesh-applause, mesh-debate-clock, mesh-lunch-roulette, mesh-mind-meld,
  mesh-storyworm.

### Tested

- `tests/useTone.test.ts` — oscillator scheduling + context resume via an
  injected mock `AudioContext`, no-op when WebAudio is absent, stable engine +
  context-close-on-unmount.
- `tests/useSharedStrokes.test.tsx` — commit/tag-by-peer, odd/short-list
  rejection, cross-peer replication on a shared doc, targeted `undoLast`, and
  `replay` draw-call order against a mock 2D context.
- `tests/useHotkeys.test.tsx` — bare keys, modifier-order independence,
  `preventDefault`, form-field suppression toggle, disabled + unmount detach.

## [0.10.4] — 2026-05-31 — useNamedPeer is fleet-wide; openNPeers test helper

### Fixed

- **Display name now carries across apps on first try.** A name typed in one
  `baditaflorin.github.io/<app>` app was not remembered by sibling apps: it
  was written only to the per-app `<prefix>:displayName` key, and the
  `createMeshConfig` fleet bridge only publishes at module load — i.e. before
  the user has typed anything. The name reached the shared fleet store only
  after an extra reload of the first app, so opening a second app showed no
  name. `useNamedPeer` now (a) adopts the same-origin fleet persona (L1, key
  `mesh-fleet:v1:fleet`) when it has no per-app name on first render, and
  (b) mirrors every name change back into that persona immediately. Names are
  strict-ASCII gated (matching the persona allowlist) and the write is
  merge-preserving, so a non-conforming name stays app-local and never
  clobbers an existing fleet name/avatar.

### Added

- `openNPeers(browser, url, { storagePrefix, count })` in
  `@baditaflorin/mesh-common/testing` — opens `n` pages in one browser context
  joined to one room, for e2e tests of games that need 3+ peers (hidden-role
  assignment, quorum voting, rotating turns). Companion to `openTwoPeers`;
  returns `{ context, peers, cleanup }` (type `MeshGroup`).

### Tested

- Two new `useNamedPeer` cases: a name set in app A is read by a fresh app B on
  first render (no reload); a non-ASCII name stays app-local and does not
  overwrite an existing fleet name. Full suite green (407 tests).

## [0.10.3] — 2026-05-20 — bridge all three per-app name-key conventions

### Fixed

- 0.10.2 only bridged `<prefix>:myName`, but the fleet uses three
  conventions across ~134 apps (surveyed 2026-05-20):
  - `<prefix>:displayName` — ~54 apps via `useNamedPeer` (canonical)
  - `<prefix>:name` — ~7 apps directly (e.g. mesh-mafia)
  - `<prefix>:myName` — ~2 apps (e.g. mesh-applause)
    `createMeshConfig` now reads/writes all three. Hydrate writes the
    fleet nickname into all three keys (harmless — apps read only their
    own convention); publish takes the first non-empty value and also
    mirrors it back into the other keys so same-tab consumers in the
    same app stay consistent.

### Tested

- `tests/configBridge.test.ts` expanded to 9 cases — one per key
  convention for both hydrate and publish, plus the same-tab mirror
  invariant.

## [0.10.2] — 2026-05-20 — bridge per-app `myName` ↔ fleet persona

### Fixed

- Each `mesh-*` app's existing name input writes to a per-app
  `${storagePrefix}:myName` key and used to be independent of the
  fleet persona shown in the settings drawer — so typing a name in
  one app and opening another in the same browser produced an empty
  field, not the cross-app suggestion. **Now `createMeshConfig`
  bridges the two synchronously at module load**, _before_
  `App.tsx`'s `useState(() => localStorage.getItem(...))` runs:
  - If `<prefix>:myName` is empty and `mesh-fleet:v1:fleet` has a
    nickname → hydrate the app key from the fleet.
  - If `<prefix>:myName` is set and fleet is empty → publish the
    name into the fleet (strict-ASCII-allowlist gated; non-conforming
    names stay app-local).
    No per-app code changes required — just rebuild.

### Tested

- 6 new vitest tests in `tests/configBridge.test.ts` covering
  hydrate, no-overwrite-L0, publish-from-app, allowlist refusal,
  corrupt-fleet-tolerance, and `name`-fallback-when-`nickname`-empty.

## [0.10.1] — 2026-05-20 — `MeshShell` integrates `FleetIdentityPanel`

### Changed

- **`MeshShell`** now renders `FleetIdentityPanel` inside the settings drawer
  by default, so every app gets cross-app identity for free on rebuild — no
  per-app code changes required. Apps that want to opt out (kiosks, apps that
  own their own identity flow) can pass `fleetIdentityServiceUrl={null}`.
- Apps that want to override the service URL (e.g. point at a staging
  instance) pass `fleetIdentityServiceUrl="https://staging.example"`.

## [0.10.0] — 2026-05-20 — fleet identity (`fleetPersona`)

### Added — cross-app + cross-origin display identity

- **`useFleetPersona({ appName, serviceUrl? })`** — per-app hook that returns
  `{ persona, source, label, avatarSeed, setNickname, setName, setAvatar,
setPersona, forgetLocal, forgetEverywhere, mode, setMode, buildHandoffUrl,
importHandoff, hasRemoteCredentials, suggestion, loading }`. Three-tier
  resolution — L0 (per-app local) > L1 (same-origin shared) > L2 (optional
  remote service). The L2 fetch is 2 s timeout, fire-and-forget, never blocks
  the UI. `FleetPersona` carries both **nickname** and **name** so apps pick
  what to render; the **avatar** (seed + variant + palette) rides along.
- **`FleetAvatar`** — drop-in avatar for the current persona, built on
  `PeerAvatar`. Same seed → same picture across every fleet app, no network.
- **`FleetIdentityPanel`** — drop-in settings UI: nickname + name + avatar
  picker, sync mode radio (off / same-browser / cross-domain), QR-able handoff
  URL generator, and a "Forget me everywhere" kill switch. `serviceUrl`
  defaults to the canonical fleet service; pass `null` to disable L2.
- **`DEFAULT_FLEET_PERSONA_SERVICE_URL`** — canonical public URL
  (`https://fleet-persona.0exec.com`) baked in so apps don't have to hard-code.
- Low-level helpers: `readLocalPersona`, `writeFleetLocalPersona`,
  `ensureAnonId`, `fetchRemotePersona`, `publishRemotePersona`,
  `deleteRemotePersona`, `buildHandoffUrl`, `consumeHandoffFromHash`,
  `sanitizePersona`, `isValidPersonaField`, `resolvePersonaSync`.

### Wire surface

Strict ASCII allowlist (`^[A-Za-z0-9_\- .]{1,32}$`) on every text field — same
regex on the client and on the server, neutralising stored-XSS / homoglyph
concerns. anonId + writeToken are 128-bit hex; the writeToken never leaves
the primitive's module so app code can't accidentally exfiltrate it.

### Tests

39 new vitest tests (`tests/fleetPersona.test.ts` + `tests/useFleetPersona.test.tsx`)
covering validation, L0/L1 storage isolation, mode toggling, resolution order,
anon/token lifecycle, handoff URL round-trip, and service-client fetch/publish/delete
under success, failure, timeout, and 5xx.

### Companion service

`github.com/baditaflorin/go-fleet-persona` — Go binary, pure-Go SQLite,
argon2id writeToken hashing, fixed-window rate-limit, daily-rotated salted
IP-hash, deployed at `https://fleet-persona.0exec.com` via the standard
fleet IaC chain (services-registry + fleet-runner + dockerhost compose).

## [0.9.0] — 2026-05-19 — consolidation batch 2 (13 primitives)

### Added — presence layer (built on `useAwareness`)

- **`usePresenceCursors(room, opts)`** — Figma-style live cursors throttled
  to ~30 Hz. Returns `{ peers, setLocalCursor, CursorLayer }`. Deterministic
  per-peer color. Replaces ad-hoc per-app cursor implementations.
- **`useTypingIndicator(room, { name?, idleAfterMs? })`** — "alice is typing…"
  with auto-expiry. Wire `bump()` to your input handler; the hook returns
  `typing[]` + display `names[]` for everyone else.
- **`useNetworkQuality(room, opts)`** — per-peer RTT via awareness ping/pong.
  Returns `{ rtts, median, mine }`. Use the median to decide whether to
  auto-degrade cursors / animations.

### Added — messaging

- **`useReadReceipts(room, { mapName? })`** — per-peer monotone "last seen at
  message N" over a `Y.Map<peerId, number>`. `markSeen(n)` is monotone
  (backward writes are ignored); `readersOf(n)` returns peers ≥ `n`.
- **`useThreadedMessages<T>(room, { mapName? })`** — `Y.Map<msgId, {parent,
body, by, at, sig}>` with `post()`, `reply()`, and a pre-flattened
  `threads` array (parent-first, depth-first) ready for render. `remove(id)`
  drops a message; replies become orphans (callers can re-parent).

### Added — network + lifecycle

- **`useNetworkOnline({ probeUrl?, probeIntervalMs?, retryIntervalMs? })`** —
  augments `navigator.onLine` with a periodic HEAD probe. Distinguishes
  "really online" from "interface-up-but-captive-portal". Default probe
  target is `https://www.gstatic.com/generate_204`.
- **`useOfflineQueue<T>({ online, flush, storageKey?, retryMs?, maxAgeMs?,
maxItems? })`** — buffer writes when isolated, replay on reconnect.
  Persisted to `localStorage` so writes survive a tab reload. At-least-once
  delivery; make `flush` idempotent via the caller-supplied id.

### Added — media

- **`useFileShare(room, { mapName?, chunkBytes?, maxBytes? })`** — chunked
  file share through the existing Yjs transport. Default 16 KB chunks,
  5 MB cap. `send(blob)` returns the file id; receiver gets `download(id)`
  and `blobOf(id)`. Honest: files live in Yjs history until the room is
  GC'd; not for secrets — use `useRoomSeal` first if you care.
- **`useVoiceActivity({ stream, rmsThreshold?, zcrMin?, zcrMax?, hangoverMs? })`**
  — voice activity detection by RMS energy + zero-crossing rate. Pure Web
  Audio, no ML payload. Returns `{ active, rms, zcr }`. Good enough for
  "alice is speaking", not for speech-to-text gating.

### Added — rendering

- **`SafeMarkdown` / `renderMarkdownToSafeHtml(source, gfm?, inline?)`** —
  markdown rendering via `marked` (single file, 0 deps) plus an allow-list
  HTML sanitizer. Permitted: paragraphs, emphasis, lists, headings, code,
  blockquote, `<a>` with `href` (scheme-validated, `javascript:` and
  `data:text/*` rejected), `<span class>`. Adds `rel="noopener noreferrer"
target="_blank"` to every anchor. No raw HTML pass-through.

### Added — lifecycle UX

- **`useChangelogToast({ appName, version, onUpgrade, skipFirstInstall? })`** —
  one-shot "what's new in vX.Y" toast on the first session after a version
  bump. Per-app key in `localStorage`. First install is silent by default.

### Added — dev tooling

- **`CrdtInspector`** — `?inspect=1`-gated overlay showing shared types,
  sizes, updates/sec, peer count, your peerId. Don't ship default-on
  (observing every doc update is non-zero overhead).
- **`useFakeTime` / `time` / `setFakeTime(ms)` / `advanceFakeTime(deltaMs)`
  / `resetFakeTime()`** — test fixture: in production every call returns
  `Date.now()`; in tests you freeze and step the clock. `clockSync` now
  reads through this so awareness-based timing logic is deterministic
  under Vitest / Playwright.

### Changed

- `clockSync.ts` reads `now()` from `useFakeTime` instead of calling
  `Date.now()` directly. Default behavior is unchanged (no fake time set →
  `Date.now()` passthrough).
- `package.json` adds `marked@^16` (one file, zero transitive deps).

### Not changed

- Net new runtime payload (gzipped): `marked` (~14 KB) + the 13 hooks/
  components (~10 KB combined). The `CrdtInspector` (~2 KB) is dev-only and
  trivially tree-shakes if you don't import it.

---

## [0.8.0] — 2026-05-19 — consolidation batch 1 (5 primitives + docs-sync gate)

### Added

- **`useAwareness<T>(room)`** — typed wrapper around `y-protocols/awareness`
  for ephemeral per-peer state (cursors, "typing…", live reactions). Sister
  to `useRoster` (heartbeat-based, persistent) and `usePerPeerValue`
  (CRDT-persisted) but explicitly _ephemeral_ — disappears on disconnect,
  not part of CRDT history. Replaces ad-hoc `provider.awareness.on(...)`
  copies in apps.
- **`PeerAvatar`** — deterministic inline-SVG avatar seeded from a peerId
  or pubkey. Zero network, zero PII, zero new deps (uses existing
  `@noble/hashes`). Two variants: `beam` (soft blob) and `grid`
  (5×5 horizontally-symmetric identicon). Pairs with `tofuRegistry` for
  soft "same person" recognition.
- **`useRoomSeal({ roomId, passphrase })`** (security) — room-wide AES-GCM
  envelope. Key derived from PBKDF2-SHA256 (200k iterations) over the
  passphrase + room-scoped salt. Pure-function variants `deriveRoomKey` and
  `sealerFromKey` for non-React contexts. Use when the room URL alone
  shouldn't grant read access (e.g. sealed votes, forwarded invites).
  Honest: metadata still leaks; pair with `useSignedWrite` for provenance.
- **`useMultiRoom(config, [roomIds], { initialActive })`** — run several
  Yjs WebRTC rooms in one tab without cross-talk. Tab-strip facilitator
  pattern (`tabs.setActive("beta")`), each room gets its own Y.Doc + provider.
- **Feature contract (Zod)** — `useTypedMap`, `useTypedArray`,
  `defineFeatureContract`. Validates every read; filters out invalid
  entries written by old/hostile peers and surfaces them via `lastInvalid`.
  New runtime dep: `zod@^4` (zero transitive deps, ~14 KB gzip).
- **Long-press gesture** — `useGesture({ longPressMs, onLongPress })` now
  fires a dedicated `longpress` kind after the hold threshold (default
  600 ms), with optional `navigator.vibrate(40)` haptic feedback when
  available.
- **`scripts/test-record.sh`** — interactive `playwright codegen` wrapper.
- **`scripts/mesh-doctor.sh`** — single-app or `--fleet` drift audit.
- **`scripts/check-docs-updated.sh`** — diff `src/index.ts` against HEAD;
  fail if new exports landed without README + CHANGELOG entry.
- **`scripts/install-hooks.sh`** — installs the pre-commit gate.

### Changed

- `GestureKind` widened to include `"longpress"`.

### Infrastructure

- Vitest `environmentMatchGlobs` extended for the new jsdom-needing tests.
- `package.json` adds `zod` to `dependencies`.

## [0.7.0] — 2026-05-19 — ecosystem batch 3

### Added

#### Components

- **`<MeshErrorBoundary>`** — class component that scopes crashes to the
  Feature subtree. Renders a fallback card with `try again`, `copy
diagnostics` (clipboard-writes a structured blob with app/version/UA/
  stack/component-stack), and `reload page`. Accepts a custom `fallback`
  render-prop and `onError` side-effect handler. Until this landed every
  mesh-\* app crashed the whole tab on any Yjs observer throw; one drop-in
  wrapper fixes the entire fleet.

#### Hooks + helpers

- **`useMeshLink(config)`** — canonical encoder + parser for the
  `#r=<roomId>&p=<peerId>&x=<extra>` deep-link fragment that every app
  needs for QR / share / paste flows. Pure-fn variants
  `makeMeshLinkFragment` and `parseMeshLink` are exported for use in
  workers and non-React contexts. JSON-encodes object payloads, raw
  strings pass through unchanged. Wire-format versioned via `&v=` so
  future schema bumps stay parseable.

#### Presets

- **`@baditaflorin/mesh-common/eslint`** — shared ESLint flat config.
  Wraps `typescript-eslint`'s recommended set, adds `react-hooks/*`,
  enforces house style, disables rules that conflict with prettier.
  Consumer's `eslint.config.js` is one import + one spread.
- **`@baditaflorin/mesh-common/prettier`** — shared formatter preset
  (100-char lines, 2-space, semicolons, double quotes). Consumer's
  `package.json` adds `"prettier": "@baditaflorin/mesh-common/prettier"`.
  Required peer deps for the eslint preset (one-time install per app):
  `eslint typescript-eslint eslint-plugin-react-hooks eslint-config-prettier`.

#### Scripts

- **`scripts/generate-privacy-section.mjs`** (also `bin: mesh-privacy`) —
  walks `src/**` for `@baditaflorin/mesh-common` imports, maps each
  capability-bearing hook to a privacy implication, rewrites the
  `<!-- mesh:capabilities-block:start -->…end -->` region inside
  `docs-source/privacy.md` and `docs/privacy.md`. Supports `--check` for
  pre-push gating. The privacy doc can never be more permissive than the
  imports.
- **`scripts/install-perf-checks.sh`** — drops `tests/e2e/perf-budget.spec.ts`
  and `tests/e2e/memory-leak.spec.ts` into an existing app and adds a
  `test:leak` package.json script. Idempotent.

#### Scaffold additions

- **`scaffold/template/tests/e2e/perf-budget.spec.ts.tmpl`** — Playwright
  spec that measures LCP + TBT on cold load and INP after one interaction;
  fails over configurable thresholds (defaults: LCP ≤ 2500ms, TBT ≤ 600ms,
  INP ≤ 300ms). Inherited by every newly-scaffolded app.
- **`scaffold/template/tests/e2e/memory-leak.spec.ts.tmpl`** — two-peer
  60s noise loop with before/after `HeapProfiler.collectGarbage` +
  `performance.memory.usedJSHeapSize` deltas; fails over 15 MB growth by
  default. Opt-in via `npm run test:leak` (long-running, not in default
  smoke).
- **`scaffold/template/README.md.tmpl`** + **`docs-source/privacy.md.tmpl`** —
  add `<!-- mesh:privacy-section:start -->` and
  `<!-- mesh:capabilities-block:start -->` markers so the privacy
  generator + a future `mesh-doctor` drift check have a stable anchor.

### Package

- **`exports`**: new `./eslint` and `./prettier` subpath exports.
- **`bin`**: `mesh-privacy` invokes the privacy generator.
- **`files`**: now ships `presets/` alongside `src` / `testing` / etc.
- **Version bump**: 0.5.1 → 0.7.0 (this batch ships in parallel with
  batch-1 / batch-2 in sibling worktrees; merge order will determine the
  final published bump).

### Not changed

- No new runtime dependencies — the eslint preset declares its
  dependencies as peer (consumer installs them once for their linter).
- Existing primitives untouched; this batch is purely additive.

---

## [0.5.1] — 2026-05-18

- Universal pageview beacon (`useMeshBeacon`, `MeshBeacon`).

## [0.5.0] — 2026-05-17

- 20 security + multiplayer primitives (`security/*`, `multiplayer/*`).
- 30 hook primitives extracted from the live app fleet (sensors, presence,
  voting, reactions, confetti, gestures, …).

## Older

See `git log -- src/` for pre-0.5.0 history.
