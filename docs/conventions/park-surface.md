# The /park surface

Fires on: the park module's command and view code — `src/modules/park/index.ts`,
`embeds.ts`, `visit.ts`, `showcase.ts` and `dinos.ts` — plus `src/core/text.ts`, and the
suites that cover them (`tests/park.test.ts`, `tests/park-tabs.test.ts`,
`tests/visit.test.ts`, `tests/showcase.test.ts`, `tests/lot-menus.test.ts`).

## Headlines

- Handle `/park tour` and `/park showcase` before account creation. Publishing requires the current owner’s active sharing grant for the interaction server. For subcommands that use the owner’s park, add a dedicated `case`: before the switch existed a brand-new subcommand fell through unguarded to the dashboard and reported success for a command that did nothing — and it owes its `HELP_TOPICS.park.body` line in the same change, `§help-body-must-name-every-subcommand` in `docs/conventions/help-topics.md`. §park-subcommand-switch-with-default
- `/park`'s `autocomplete()` serves `feature`'s `dino` option, so `'park feature': ['dino']` has to stay in `tests/contract.test.ts`'s `AUTOCOMPLETE_OPTIONS` manifest — that file enforces the mapping bidirectionally. §park-feature-autocomplete-manifest
- Owner tabs check the clicker. Visitor cards use the separate showcase builder, with current server consent. §park-tabs-two-customid-families
- Every tab switch sends an explicit `attachments: []` — the Park tab carries no `files` key at all when `renderPark` fails, and without it the PREVIOUS tab's uploads survive as orphan attachment cards under the failed render's embed. §tab-switch-explicit-attachments
- The Park tab `deferUpdate()`s BEFORE rendering and then `editReply`s: `RENDER_TIMEOUT_MS` is 3000, Discord's whole initial-response window, and renders serialize process-wide, so rendering first can lose the interaction to 10062. §park-tab-defers-before-render
- `settleEscapes` runs ONCE per interaction in `renderTab`, never per builder — it is write-bearing and `buildParkSnapshot` settles again internally. §settle-escapes-once-per-interaction
- `bumpLegacyBest` fires once per `/park view` COMMAND invocation and never from a tab click; owner Prestige reads the pure `legacyRank` instead, so a navigation click never mutates a row. §bump-legacy-best-once-per-command
- Collect must stay the first button of the first row — `tests/park.test.ts:208-218` indexes `components[0].toJSON().components[0]` positionally. §collect-first-button-first-row
- `park:goto:landmark` and `park:goto:guests` reply EPHEMERALLY and never `i.update`: those handlers re-render their own message with no tab row, so updating in place strands the player one click from losing navigation. §goto-surfaces-reply-ephemerally
- Tabs are a UI win, not a performance win: a tab switch re-pays the whole render's `SELECT`s, and about half of them are exact duplicates from `toClockDinos` running four times — any dedup must preserve the settle-escapes-once ordering. §park-view-select-cost-and-dupes
- `withParkImage` APPENDS to `files` rather than assigning: it is the one sanctioned hand-touch of that key in `src/`, so `park.png` stacks onto whatever a payload already carries without clobbering it. §withparkimage-appends
- Keep `dashboardPayload` free of attachments. `dashboardSnapshot` builds the card for both `/park view` and the Park tab. Add the map after rendering so a failed render can clear old tab uploads. §dashboardpayload-ships-no-art-of-its-own
- `animalsPayload` seeds the private Animals banner on the park owner’s `user.discordId`. Old visitor tabs direct players to a fresh showcase. §animals-tab-seeds-on-owner
- `visitPayload` builds its own components. A showcase can offer **Next park**. Keep all owner controls private. §visitpayload-reuses-dashboard-components
- `visit: true` suppresses Collect at the source. The private dashboard and Hub use `park:collect:<owner>:<park>` for the original park only. §visit-suppresses-park-collect
- `/dino list`'s `Math.min(1, d.comfort)` is a legitimate DISPLAY-only clamp precisely because it bounds nothing computed or stored — it is not the clamp `park-progression` rejects, and the two must not be conflated. §display-only-comfort-clamp-is-legitimate
- A menu option's `value` is an IDENTITY plus a STALENESS ANCHOR and never a price: a stale Upgrade option charges the NEXT rung's price, measured at 90x its own label on `hatchery_lab`. §menu-value-is-identity-plus-anchor
- The caller must pass the CLIENT-SUPPLIED anchor to `upgradeLot`; passing a level the caller just read makes the comparison a tautology that can never fire, and it compiles, typechecks and passes every test. §caller-passes-client-supplied-anchor
- `confirmPayload` ships `content: ''`, `attachments: []` and RETAINS the tab row — the `attachments: []` is load-bearing, because `lotsPayload` attaches its banner on every call and an `i.update` carrying neither key strands that banner as an orphan attachment card. §confirm-payload-shape
- Map service errors PER MENU: `UnknownKindError` and `LotLimitError` each mean two different things across `buildLot` and `upgradeLot`, so a shared mapping tells a player "All lots full" when they meant "already max level". §per-menu-error-mapping
- Both spends confirm via `i.update` onto the card, never an ephemeral follow-up — the Lots tab must not be left displaying a state it is about to change. §confirm-rendered-onto-the-card
- The confirm CLICK is a second layer only, never the guard, and neither is the handler's own fresh read: another open message may still hold a stale button. §confirm-click-is-not-the-guard
- `park:buildyes:<uid>:<kind>:<lotCount>` carries the owner's lot count and the handler's check of it is the whole lock — two clicks landing before the first repaint both pass the owner check and the allowlist, and for a paddock the second one burns a slot permanently. §buildyes-lotcount-anchor
- No `await` may sit between reading `lots.length` for that check and calling `buildLot`: the absence of a suspension point is what closes the race, and introducing one reopens it silently. §no-await-between-check-and-write
- Player-typed free text reaching a public embed DESCRIPTION or a bot-authored non-ephemeral message's CONTENT is defanged, never rejected outright — both render `[text](url)` as a masked link with arbitrary visible text. §defang-user-text-on-public-surfaces
- Defang BEFORE storing, and make every confirmation echo agree with what was stored: a half-closed vector (store defanged, echo raw) is worse than a documented open one. §defang-before-store-echo-must-agree
- Defang AFTER the trim and BEFORE the length check — defanging only ever lengthens a string, so a guard that ran first would no longer govern what is actually stored. §defang-after-trim-before-length-check

## park-subcommand-switch-with-default

`/park`'s dispatch used to be a trap for the next subcommand: before `/park landmark`
shipped, there was no subcommand switch, only a chain of explicit `=== 'rename'` /
`=== 'alerts'` checks with the view path as the fallthrough, so a brand-new
subcommand nobody had written a branch for fell through unguarded and rendered the
dashboard — reporting success for a command that did nothing. `execute`
(`src/modules/park/index.ts`) now dispatches on a real `switch (i.options.getSubcommand())`
with a `case` for `rename`, `alerts` and `landmark`, `case 'view': break;` to reach the
dashboard path below the switch, and a `default` arm that replies
`'Unknown /park subcommand.'` ephemerally and returns — so an unrecognised subcommand
now errors visibly instead of silently doing nothing. The switch's own comment records
why it exists. Any future `/park` subcommand MUST be added as its own `case`; there is
no longer a fallthrough to lean on, and none should be reintroduced.

The park COMPONENT handler carries the identical rule for the identical reason, stated
at `§component-default-arm-must-acknowledge` in
`docs/conventions/command-and-handler-surface.md`.

The same change owes a help line too: `tests/help.test.ts` scrapes `/park`'s subcommand
list out of the real builder JSON and fails until `HELP_TOPICS.park.body` names every one,
so a subcommand added without it takes the suite red — `§help-body-must-name-every-subcommand`
in `docs/conventions/help-topics.md`. That rule is filed with the help doc, which fires on
`src/modules/help/index.ts` and `tests/help.test.ts` only; this clause is what carries it to
the file where a `/park` subcommand is actually written, which is where the mistake is made —
`/park motto` and `/park feature` each landed that way.

## park-feature-autocomplete-manifest

`/park` has an `autocomplete()` now — its first — serving `feature`'s `dino` option,
so `'park feature': ['dino']` lives in `tests/contract.test.ts`'s
`AUTOCOMPLETE_OPTIONS` manifest.

## park-tabs-two-customid-families

`/park view` renders one of four tabs — `park | animals | lots | prestige`
(`ParkTab`, `src/modules/park/embeds.ts`) — swapped in place. `dashboardPayload` keeps
its name and IS the Park tab; `animalsPayload`, `lotsPayload` and `prestigePayload` are
the others. Owner tabs use `park:tab:<uid>:<tab>:<park>`. Check the owner and
the original park key before preparing progress. Full roster, Guests, Landmark,
roster pagination, both Lots menus and their Cancel buttons also carry that key.
Hold the writer through admission and snapshot capture. Release it before Discord
delivery. Recheck the Park tab after deferral. Reply privately to an expired or
unkeyed control with a prompt to reopen `/park view`. Leave the source intact.
Capture the park key and eligible paddocks in the hatch transaction. Bind
`park:goto:lots:<uid>:<reveal>`, `park:assign:<uid>:<dino>:<lot>:<reveal>`
and `park:assignpick:<uid>:<dino>:<reveal>` to that key and the reveal message ID.
Use a keyed tag even for legacy parks with predictable identities. Normal
restarts preserve the tag. Bot credential rotation expires the reveal shortcuts
without changing private park keys. Reply privately and leave the reveal intact.
Its Lots menus and private
`park:assignsel:<uid>:<dino>:<park>` picker use the original park key.
Reject expired controls before daily progress. See `tests/hatch-navigation.test.ts`.

Private paddock receipts and the
assignment picker keep the purchase’s park key. Recheck the park and exact
owned paddock before sending Assign and on each fallback attempt. Check
room and eligible dinosaurs before preparing picker progress. An older public `/build` button must still
match the owner's exact paddock before opening a private picker. See
`tests/dashboard-navigation.test.ts` and `tests/lot-orders.test.ts`.

Require the ephemeral flag before handling dashboard tabs, Collect, Feed All and Lots quotes or confirmations. Old `vtab`, `directtab` and `tourtab` controls ask for a fresh showcase. A showcase exposes only the server-scoped Next park control.

## tab-switch-explicit-attachments

**Every tab switch sends an explicit `attachments: []`.** `landmarkPayload` and the
guests view get away with the omit-idiom because they always `attach()` on every call,
so their `files` key alone already replaces the message's whole attachment set
(discord.js `MessagePayload` — the same mechanic `fightFrames`' F1/F4 sends rest on,
stated in full at `§f1-f4-unconditional-empty-attachments` in
`docs/conventions/fights-and-duels.md`); an explicit
`attachments: []` there would be redundant, not wrong. A tab switch can't rely on that
shortcut: the Park tab's own payload carries no `files` key at all when `renderPark`
fails (its `RENDER_TIMEOUT_MS` is 3000, Discord's whole initial-response window, so a
slow render is a real case, not a theoretical one), and without `attachments: []` the
PREVIOUS tab's uploads — worst case the Animals tab's roster banner plus a
featured-dino thumbnail, two files — would survive as orphan attachment cards under the
failed render's embed.

## park-tab-defers-before-render

The Park tab `deferUpdate()`s BEFORE rendering and then `editReply`s, for that same
timeout reason — renders serialize process-wide, so rendering before acknowledging can
lose the interaction to 10062. The other three tabs are synchronous and `i.update`
directly.

## settle-escapes-once-per-interaction

`settleEscapes` runs ONCE per interaction in `renderTab`, never per builder: it is
write-bearing and `buildParkSnapshot` settles again internally.

## bump-legacy-best-once-per-command

`bumpLegacyBest` fires once per `/park view` COMMAND invocation — coupled to the fact
that the Park tab is always the first screen a fresh `/park view` renders, not to the
Park tab itself. `renderTab`'s `park` branch (an owner tab click navigating
to or back to that tab) never calls it; owner Prestige reads
the pure `legacyRank` instead, so a navigation click never mutates a row.

## collect-first-button-first-row

**Collect must stay the first button of the first row** — `tests/park.test.ts:208-218`
indexes `components[0].toJSON().components[0]` positionally.

## goto-surfaces-reply-ephemerally

Routed surfaces (`park:goto:landmark`, `park:goto:guests`) reply EPHEMERALLY and never
`i.update`: a routed payload mints components under a foreign prefix, and those handlers
re-render their own message with no tab row, so updating in place would strand the
player one click from losing navigation.

## park-view-select-cost-and-dupes

Tabs are a UI win, not a performance win: measured at the migration 0018 index work,
`/park view` cost 23 `SELECT`s per render, and a tab switch re-pays them. That migration
indexed the tables behind the path — `lots_user`, `dinos_user_lot`, `attractions_user`
among them — so those reads are index searches rather than full scans. But the count is
unchanged, and **12 of the 23 are exact duplicates**, because `toClockDinos` runs four
times per render with no memoization between calls. Deduplicating them is the larger
remaining win and is still open; it is not a free change, since it has to preserve the
"settle escapes once per interaction" ordering `renderTab` depends on
(`§settle-escapes-once-per-interaction`). Re-measure those figures before quoting them:
they are a dated measurement, not an invariant, and the next builder to gain a read
moves them silently.

## withparkimage-appends

`withParkImage` (`src/modules/park/embeds.ts`) still **appends** to `files` rather than
assigning, so `park.png` can stack onto whatever a payload already carries without
clobbering it. It is the sanctioned exception to
`§no-hand-assigned-payload-files` in `docs/conventions/embed-payload-builders.md`: that
guard bans the `payload.files = [...]` idiom, not appending to the key.

## dashboardpayload-ships-no-art-of-its-own

The owner dashboard receives its map from `withParkImage`. The visitor showcase uses a separate builder and may already have a featured portrait. Append the map to the existing attachments.

## animals-tab-seeds-on-owner

`animalsPayload` seeds the owner dashboard’s Animals banner on the park owner’s ID.

## visitpayload-reuses-dashboard-components

This historical rule ID predates separate visitor cards. Build the showcase and visitor map with the current server grant, then verify that same grant before delivery. Include only the park identity, grounds, rating and featured animal. `visitPayload` sends `[nextParkRow(guildId, target)]` when the next park’s grant is still current and `[]` otherwise. Never copy `dashboardPayload.components` into a showcase. `postShowcase` disables mentions on the public reply.

## visit-suppresses-park-collect

The only control on the showcase is Next park when another rated park is shared here. Keep Collect, management tabs, supplies and care alerts on the owner path.

## display-only-comfort-clamp-is-legitimate

`/dino list`'s own `Math.min(1, d.comfort)`
clamp (`dinoListPayload`, `src/modules/park/index.ts`) is a different, legitimate use of
the shape `§base-vs-enriched-fit-is-a-real-split`
(`docs/conventions/park-progression.md`) rejects for the rating — it only bounds what's
DISPLAYED, never what's computed or stored, and
the rung is broken out as its own `enriched +N%` mark rather than folded into the percentage.

## menu-value-is-identity-plus-anchor

The Lots tab's Build and Upgrade select menus follow the `park:landmark:buy` lesson,
which they would otherwise repeat in a worse form. A menu option's `value` is an
IDENTITY plus a STALENESS ANCHOR and never a price: `park:build` carries `<kind>`,
`park:upgrade` carries `<lotId>:<expectedLevel>`. Prices are re-derived by `buildLot` /
`upgradeLot` at execution, and the label is a display copy no handler reads back.
The level anchor is load-bearing: `upgradeCostFor` is a pure function of `(kind, level)`
and paddock cost is `buildCost * 2.5 ** level`, so a stale option charges the NEXT rung's
price. Measured worst case is `hatchery_lab` — a label reading 25,000 against a charge of
2,250,000, **90x**, against the landmark defect's 32x: that ratio is what "worse form"
means here, and it is why these menus were anchored before anyone had to be charged.
The general rule, and the table of every customId that carries an
anchor, is `§guard-scope-cross-message-only` in
`docs/conventions/router-and-registry.md`.

## caller-passes-client-supplied-anchor

**The caller must pass the CLIENT-SUPPLIED
anchor** to `upgradeLot`: passing a level the caller just read makes the comparison a
tautology that can never fire, which compiles, typechecks and passes every test.
`/upgrade` is the one
exception and says so at the call site — it quotes no frozen label, so it has no anchor to
carry.

## confirm-payload-shape

`confirmPayload` (`src/modules/park/embeds.ts`) ships `content: ''`, `attachments: []` and
RETAINS the tab row. The `attachments: []` is load-bearing rather than redundant:
`lotsPayload` attaches `banners/lots.webp` on every call, and an `i.update` carrying
neither `files` nor an explicit `attachments` strands that banner as an orphan attachment
card.

## per-menu-error-mapping

Error mapping is PER MENU. The service layer overloads two classes: `UnknownKindError`
means unknown *kind* in `buildLot` and unknown *lot* in `upgradeLot`; `LotLimitError`
means *slot cap* in one and *already max level* in the other. A shared mapping tells a
player "All lots full" when they meant "already max level".

## confirm-rendered-onto-the-card

Both spends sit behind a confirm rendered ONTO the card via `i.update`, never an
ephemeral follow-up — the Lots tab must not be left displaying a state it is about to
change.

## confirm-click-is-not-the-guard

The confirm CLICK is a second layer only, never the guard — another open message
may still hold a stale button. What actually locks the upgrade is the REQUIRED
`expectedLevel` on `upgradeLot`: the handler's own fresh read stays because it needs
`lot.level` to name the two levels in the stale rejection, NOT because it is the thing
standing between a stale button and the money.

## buildyes-lotcount-anchor

Build has no service-level twin, because a build has no
level to anchor on and its price never moves — so `park:buildyes:<uid>:<kind>:<lotCount>`
carries the owner's LOT COUNT and the handler's own check of it is the whole lock. That
anchor is not decoration: two `park:buildyes` clicks landing before the first repaint
both pass the owner check and both pass the allowlist, and for a PADDOCK — duplicable by
design, unlike a facility, which `DuplicateFacilityError` already stops
(`§one-facility-per-kind` in `docs/conventions/park-progression.md`) — the second
click builds a second one. The cost is not the cash but the SLOT: `lotSlots` caps at 10
and a duplicate lot is permanent (`§duplicate-lots-are-permanent` in
`docs/conventions/park-progression.md`), which is
what stops this being triaged as minor. `lotCount` is a sound anchor precisely
because it is monotone under those same rules — `buildLot` only ever increases it.

## no-await-between-check-and-write

**No `await` may sit between reading `lots.length` for that check and calling
`buildLot`**: better-sqlite3 is synchronous and Node is single-threaded, so a
check-then-write with no suspension point between them cannot interleave with a second
interaction, and that — not the read itself — is what closes the race. Introducing an
await there reopens it silently.

## defang-user-text-on-public-surfaces

Player-typed free text that reaches a public embed DESCRIPTION or a bot-authored,
non-ephemeral message's CONTENT is defanged, never rejected outright: `defangLinks`
(`src/core/text.ts`) splits the `](` sequence, because both surfaces render
`[text](url)` as a masked link with arbitrary visible text — 80 characters of motto is
ample for `[Free Nitro](https://evil.tld)`. A TITLE does not render it — `dashboardPayload`'s
`.setTitle(user.parkName)` (`src/modules/park/embeds.ts`) was never exposed. The
client-wide `allowedMentions: { parse: [] }` kills mention injection and does nothing
about markdown.

## defang-before-store-echo-must-agree

Three call sites now defang BEFORE storing, and every confirmation
echo agrees with what was stored — a half-closed vector (store defanged, echo raw) is
worse than a documented open one: `setMotto` (`src/modules/park/showcase.ts`) returns
what it wrote, so `/park motto`'s echo just reads that back; `renameDino`
(`src/modules/park/dinos.ts`, whose nicknames reach public battle embeds) defangs what
it stores but returns `void`, so `/dino rename`'s echo (`src/modules/park/index.ts`)
re-defangs the trimmed input itself rather than trusting the raw option — the fourth
`defangLinks` call, and the only one that isn't at a store site; `/park rename`
(`src/modules/park/index.ts`, pre-existing code that writes `parkName` directly rather
than through a service — left that way on purpose, not restructured into one) now
defangs once and reuses that single value for both the write and the reply. That last
one closes a real vector, not a theoretical one: `parkName` reaches `landmarkPayload`'s
public embed DESCRIPTION on `/park landmark` (`src/modules/park/embeds.ts`), which
replies non-ephemerally, so an un-defanged park name was a live masked link there.

## defang-after-trim-before-length-check

Defanging runs AFTER the trim and BEFORE the length check at every store site —
defanging only
ever lengthens a string, so a guard that ran first would no longer govern what is
actually stored, and a motto or nickname landing exactly at its cap after `](` is
rejected rather than stored one character over. The design spec explicitly said no
sanitisation should be added; that line is superseded (see its own note).
