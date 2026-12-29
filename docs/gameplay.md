# Gameplay Guide

![Dino World](../assets/images/sites/amber_ridge-banner.webp)

How Dino World actually works — what everything costs, how long things take, and
what raises your rating. For the commands themselves, see the
[command reference](commands.md).

## 1. Getting started

Open `/park view` or `/hub` to start your own park. Your park and first-hatch benefit follow you across servers.

**Refresh** and **Back to Hub** return to the park that issued the button. After a reset or account deletion, open `/hub` again. If an older button has expired, the bot tells you privately and leaves the original receipt in place.

Every new park begins with the same starting package:

| Thing | Starting value |
| --- | --- |
| Cash | 500 |
| Battle energy | 10 (already at the cap) |
| Park name | "New Park" |
| Park rating | 0.0★ |
| Pantry | 10 Ferns, 10 Fish |
| Lot slots | 3 |
| Incubator slots | 1 |

You begin with no dinos, no eggs, and no built lots — the pantry above is the
only inventory you start with. Parks opened after the first-hatch update get one free level-one paddock matching the diet of the first dinosaur they hatch. Choose Assign on the hatch reveal to move it in. If your lots are full, your park saves the paddock until a slot opens. Use `/park claim-paddock` to claim it for free. While the free paddock is waiting, a different build in your tenth and final slot asks you to choose. Claim the free paddock there or confirm the other building. Once all ten slots are filled, there is no further slot to unlock.

## 2. Currencies

Dino World runs on four resources. Cash and Rating appear on the Park tab of
`/park view`; Food appears on the Animals tab, shown per-item with counts,
not as a single number (see Park view: four tabs, above). Battle energy is
visible on `/battle chapters` and on the fight-result screen, not anywhere
on `/park view`. Shards are the odd one out — see the note below.

| Currency | What it is | How you earn it | What it's for |
| --- | --- | --- | --- |
| Cash | Main currency, never goes negative | Idle income from your dinos, expedition claims, selling dinos, winning battles | Building and upgrading lots, decor, food, expedition fees, shop eggs, rescue fees |
| Shards | Premium currency | Selling dinos, and the first time you clear a battle stage | Buying a Mythic egg (500 shards), or re-rolling a trait with `/splice` (15 shards) |
| Food | Six named items, not a single number | Bought with cash, dropped by expeditions and battles, tradeable | Feeding your dinos to keep their hunger up |
| Battle energy | Regenerates on its own, not really a currency | Regenerates over time (capped at 10) | Entering battle stages; cannot be bought, gifted, or refilled by any item |

**There is no player-facing screen that shows your shard balance.** `/park
view`'s four tabs cover six fields between them — Cash and Rating (Park),
Food and Dinos (Animals), Lots (Lots), Attendance (Prestige) — and none of
them is shards. Attendance is a count of park guests, not a currency — see
Park guests, below. Your shard total surfaces only in passing: the confirmation
message you get right after selling a dino, and — if you try to `/splice` a
dino without enough shards to cover the fee — the error that names your
current balance alongside the cost. Do not go looking for a running shard
count anywhere on `/park view`; it isn't there.

## 3. Your park

### Park view: four tabs

`/park view` is one message with four tabs — **Park**, **Animals**, **Lots**,
**Prestige** — switched by a row of buttons at the bottom. Clicking a tab
edits the same message in place; nothing new gets posted, and the tab you're
currently on renders as a disabled button so you always know where you are.

- **Park** — Cash, Rating, your dino count with a compact attention marker,
  a warning when pending income has sat long enough to hit its cap, the
  rendered map of your lots (see The park map, below), and the Collect
  button. This is the tab `/park view` opens on.
- **Animals** — your dino count again, Food (per-item, with counts), your
  featured dino if you've set one (see Showcase and visiting parks, below),
  and an itemised breakdown of anything that needs attention: escaped, at
  risk of escaping, and in the wrong habitat. Feed all and Full roster live
  here.
- **Lots** — the lots you've built, how many of your slots are in use, and,
  when there's something to act on, a **Build…** dropdown (if you have a free
  slot) and/or an **Upgrade…** dropdown (if any lot isn't maxed), each option
  priced in its label. The menus and the `/build` and `/upgrade` commands
  show a private confirmation. Check the building, price and next level
  before you confirm. Cancel returns to Lots without a charge. After a
  paddock build, choose **Assign a dino** to move in a resident.
- **Prestige** — Rating again, Attendance, Achievement tiers earned, your
  Legacy rank, Season badges, and your landmark tier, with buttons that jump
  to `/park landmark` and `/guests`.

**An escaping dino reads differently depending on which tab you're on.** The
Park tab's attention marker counts *distinct dinos* that need something — a
dino that's both off-diet and about to escape counts once there. The
Animals tab's breakdown counts *issues* instead — that same dino shows up
on both the escaped/at-risk line and the wrong-habitat line. Check the Park
tab for "is anything wrong," and the Animals tab for "what, exactly, and how
many separate problems."

Your `/park view` dashboard and its tabs are private. After a reset or account deletion, open `/park view` again. Old tabs, roster pages, management shortcuts and Lots menus expire with the original park.

To post a visitor-safe snapshot in the channel, share in this server with `/park tour` and then run `/park showcase`. Stopping sharing or leaving this server closes future visits here. Share again if you rejoin. Snapshots already posted stay visible.

Use `/park view user:<player>` or a leaderboard **Visit** button to open a private showcase shared in this server. It shows the park’s name, motto, rating, grounds and featured dinosaur. **Next park ▶** browses other shared, rated parks here.

### Lot slots

You start with 3 lot slots and unlock one more each time your best-ever rating
crosses a threshold, up to a maximum of 10. Slots are gated by your **best-ever**
rating, which never falls — so once a slot unlocks, it's yours for good, even
if your current rating later drops. There is no way to buy a slot with cash.

| Slots unlocked | Rating needed |
| --- | --- |
| 1–3 | from the start |
| 4 | 1.0★ |
| 5 | 2.0★ |
| 6 | 4.0★ |
| 7 | 6.0★ |
| 8 | 8.0★ |
| 9 | 8.8★ |
| 10 | 9.5★ |

Once all ten slots are unlocked and filled, use `/build` with a facility your park is missing. Pick an empty paddock to preview the replacement. The confirmation message shows the normal facility price, the paddock and its level, and every decoration you would give up. Confirming spends the quoted cash and replaces that paddock with a level 1 facility. Paddock upgrades and decorations have no refund. Move or unassign every resident first, including an escaped dinosaur that still occupies the paddock.

### Lot types

Every lot starts at level 1 with no decor. There are two kinds of paddock and
four kinds of facility:

| Lot | Type | Build cost | Max level |
| --- | --- | --- | --- |
| Herbivore Paddock | paddock | 2,000 | 4 |
| Carnivore Paddock | paddock | 2,000 | 4 |
| Visitor Center | facility | 5,000 | 5 |
| Food Court | facility | 8,000 | 3 |
| Hatchery Lab | facility | 10,000 | 5 |
| Gene Lab | facility | 20,000 | 3 |

Dinos can only be assigned to paddocks — never to facilities. Each paddock
holds 2 dinos per level, and upgrading roughly multiplies the previous cost by
2.5:

| Paddock level | Capacity | Cost to reach this level |
| --- | --- | --- |
| 1 | 2 | 2,000 (build) |
| 2 | 4 | 5,000 |
| 3 | 6 | 12,500 |
| 4 | 8 | 31,250 |

The **Visitor Center** sets the time window your idle income accumulates over
before it caps, and adds a flat bonus to your income:

| Level | Income cap window | Income bonus | Cost to reach |
| --- | --- | --- | --- |
| 1 | 8 h | +0% | 5,000 (build) |
| 2 | 12 h | +5% | 12,500 |
| 3 | 16 h | +10% | 31,000 |
| 4 | 20 h | +15% | 78,000 |
| 5 | 24 h | +20% | 500,000 |

Its level does one more thing besides: it also sets your attendance
multiplier, up to +20% at level 5 — see Park guests, below.

The **Food Court** adds only an income bonus:

| Level | Income bonus | Cost to reach |
| --- | --- | --- |
| 1 | +4% | 8,000 (build) |
| 2 | +8% | 20,000 |
| 3 | +12% | 200,000 |

The **Hatchery Lab** grants incubator slots and nothing else — no income
bonus. A level-1 Lab gives you the same single slot you already have without
one, so the real upgrades start at level 2:

| Hatchery Lab level | Incubator slots | Cost to reach |
| --- | --- | --- |
| none | 1 | — |
| 1 | 1 | 10,000 (build) |
| 2 | 2 | 25,000 |
| 3 | 3 | 150,000 |
| 4 | 4 | 375,000 |
| 5 | 5 | 2,250,000 |

The **Gene Lab** grants breeding slots and nothing else — no income bonus. See
Breeding and the Gene Lab below for what a slot is for:

| Gene Lab level | Breeding slots | Cost to reach |
| --- | --- | --- |
| 1 | 1 | 20,000 (build) |
| 2 | 2 | 60,000 |
| 3 | 3 | 250,000 |

Only paddocks can be built more than once — that's how their capacity grows.
Every facility, including the Gene Lab, is capped at **one per park**;
trying to build a second Visitor Center, Food Court, Hatchery Lab, or Gene
Lab is refused outright, naming the facility that's already built.

### Decor

Buy decor in one step with `/decorate`. Your private receipt shows the item,
paddock, price, how many kinds count and how your live park rating changed.

There are twenty-three items,
each tagged to a biome — and **every biome is served by at least three
kinds**, which is what makes the top of the habitat-fit ladder reachable no
matter what your species is tagged for (see Comfort and habitat fit below):

| Decoration | Cash | Biome tag |
| --- | --- | --- |
| Grass Tuft | 400 | plains |
| Palm Tree | 500 | forest |
| Fern Cluster | 500 | forest, swamp |
| Boulder | 500 | plains |
| Termite Mound | 550 | plains |
| Reed Bed | 600 | swamp |
| Cycad Grove | 600 | forest |
| Dune Grass | 650 | coast |
| Mangrove Root | 650 | swamp |
| Snow Drift | 650 | tundra |
| Tide Pool | 700 | coast |
| Ice Block | 700 | tundra |
| Driftwood Pile | 750 | coast |
| Lava Rock | 800 | volcanic |
| Frost Pine | 800 | tundra |
| Ash Vent | 850 | volcanic |
| Kelp Bed | 900 | marine |
| Basalt Column | 900 | volcanic |
| Containment Fence | 1,000 | containment |
| Coral Shelf | 1,000 | marine |
| Hydrothermal Vent | 1,100 | marine |
| Warning Klaxon | 1,100 | containment |
| Floodlight Rig | 1,200 | containment |

Only **distinct** kinds count toward habitat fit, so three Grass Tufts on one
paddock are worth no more than one — it takes three *different* matching
kinds to reach the ceiling.

Buy each kind once per paddock. If you select one already there, you keep
your cash. Up to five different kinds per paddock count alongside lot
levels for the park component of your rating. Further kinds can still
improve habitat fit or enrichment. Decorations stay until you replace
that paddock. Previously purchased duplicates stay too. Your current
rating can drop when it next updates, but you keep best-ever unlocks.
Both trade partners still need a current rating of at least 4★.
The park component caps at 40 (see Rating and leaderboards, below).
Lot levels alone can reach that cap with
no decor at all: nine level-4 paddocks and a level-5 Visitor Center already
total 41, so a maxed-out build-out term is never proof that any decor was
bought.

### The park map

Your private `/park view` and `/help topic:park` map shows your lots,
levels and assigned dinosaurs. Open **Lots** to build or upgrade and
**Animals** to check care. The visitor map shows only the grounds.

Each map includes an attachment description listing the structures and
their levels in map order. If rendering fails, the card lists the grounds
as text. An open lot on your own map points you to `/build`.

### Landmarks

`/park landmark` and your Prestige tab open a private card. The Build
button buys the next tier at the price shown. Reopen the command if the
card predates a reset or the price changed. Old public cards cannot spend
cash. A monument adds no income, comfort or rating bonus.

| Tier | Landmark | Cost |
| --- | --- | --- |
| 1 | Stone Marker | 5,000,000 |
| 2 | Fossil Plinth | 10,000,000 |
| 3 | Bronze Sentinel | 20,000,000 |
| 4 | Amber Obelisk | 40,000,000 |
| 5 | Grand Rotunda | 80,000,000 |
| 6 | Titan Monument | 160,000,000 |

All six tiers cost 315,000,000 cash in total. You buy them in order.
Your current monument appears on your own park map and on the map
visitors see when you choose to share your park.

## 4. Income

An assigned dino earns cash automatically over time, at a rate set by its
rarity and scaled by its comfort:

| Rarity | Income per hour |
| --- | --- |
| Common | 60 |
| Uncommon | 150 |
| Rare | 400 |
| Epic | 1,100 |
| Legendary | 3,000 |
| Mythic | 9,000 |

Only dinos assigned to a paddock earn anything — an unassigned dino sits at
zero comfort and produces nothing. A dino stops earning the instant its
hunger reaches 0, or the instant it escapes, whichever happens first.

Comfort itself is driven by hunger: as a dino's hunger drains, its comfort —
and therefore its earning rate — declines with it, down to nothing once
hunger and comfort bottom out. Overfeeding a dino past full hunger doesn't
raise its earning rate any further; it's paid fairly for the time it actually
spends at full comfort, then for the time it spends declining, roughly like a
dino that was fed a normal amount — overfeeding buys time before hunger runs
out, not a higher payout.

The income window lasts eight hours by default. Upgrading the Visitor Center can extend it. Collect pays whole cash, keeps the fraction toward your next payout and starts a fresh window. The Park tab shows when the window reaches its cap.

**Collect** in your private park or Hub pays the available amount when you
click, even if the card shows an earlier balance. A reset or account deletion
expires the old buttons. Older cards without a park identifier expire too.
Open `/park view` for a fresh card. An expired button cannot start a park.

Feeding, moving, selling or trading a dinosaur preserves what it already earned. A dinosaur starts earning in a paddock when you assign it. A facility upgrade affects future earnings. If the old window has expired with less than one cash waiting, an action that turns a non-earning park into an earning park starts a fresh window automatically. It preserves the fraction and earns no collection points.

## 5. Eggs and hatching

When a hatch adds a species to your Dex, its portrait takes the spotlight and the reveal says **New Dex entry**. If you have seen the species before, including through a trade, the cracked shell takes the spotlight.

Only you can use the **Assign** or **Build a paddock** shortcut on your hatch. The reply is private and the reveal stays visible. If you reset your park, delete your account or see an expired shortcut on an older reveal, open `/park view` for current options.

The six rarities, from lowest to highest: Common, Uncommon, Rare, Epic,
Legendary, Mythic.

Each rarity has its own fixed incubation time:

| Rarity | Incubation time |
| --- | --- |
| Common | 15 min |
| Uncommon | 1 h |
| Rare | 4 h |
| Epic | 12 h |
| Legendary | 24 h |
| Mythic | 48 h |

You can only incubate as many eggs at once as you have incubator slots — 1 by
default, or up to 5 with a fully upgraded Hatchery Lab. There's no limit on
how many eggs you can simply hold in reserve; only simultaneous incubation is
capped. A finished egg does not free its slot on its own — it keeps occupying
that incubator slot until you actually hatch it, so a full bank of ready eggs
can block you from starting any new ones.

The species inside an egg isn't decided when you get the egg — it's rolled
the moment you hatch it (unless the egg's species was pinned when you got it,
as with a Mythic egg bought with shards). Within its rarity, every species has
an equal chance: a flat pick across that rarity's pool, with no weighting
toward rarer or more desirable species and no duplicate protection — you can
hatch the same species twice in a row.

A newly hatched dino arrives unassigned to any paddock, and it earns nothing
until you place it in one. Hunger pauses while a dinosaur is unassigned, including after a trade.
Housing it resumes hunger at the same level. Moving it also preserves time already spent at low hunger.
A hunger-rate trait gained in storage starts affecting hunger when the dinosaur is housed.
If one hour of escape grace remains, a move preserves that hour. A comfortable habitat pauses
its countdown until comfort falls again. A meal starts a fresh care clock.
You can still spend food to feed a hungry dinosaur in storage.

`/dino assign` and `/dino unassign` give you a private receipt with the animal and its destination.
For a habitat that halves comfort, check the animal and paddock before pressing **Assign anyway**.
Only the latest warning for that animal works. It expires after ten minutes and survives normal restarts
within that time. **Cancel**, moving or renaming the animal, a transfer or an escape closes the warning.
If an older button expires, open `/dino assign` again.

## 6. The roster

Dino World has 52 species split across six rarities: 13 Common, 10 Uncommon,
10 Rare, 11 Epic, 5 Legendary, and 3 Mythic. Diet determines which paddock a
dino can live in without its comfort being halved, so it's worth knowing
before you start hatching: 24 species are herbivores and 28 are carnivores.

Since the species inside a hatched egg is a flat pick across its rarity's pool
(see above), adding a species to a tier dilutes every other species in that
tier's odds — the Common tier grew from 8 to 13 species, so each existing
Common's chance per hatch fell from 1-in-8 to 1-in-13, a 38.5% drop in that
species' own share.

| Species | Rarity | Diet |
| --- | --- | --- |
| Triceratops | Common | herbivore |
| Gallimimus | Common | herbivore |
| Dryosaurus | Common | herbivore |
| Compsognathus | Common | carnivore |
| Struthiomimus | Common | herbivore |
| Othnielia | Common | herbivore |
| Microceratus | Common | herbivore |
| Nasutoceratops | Common | herbivore |
| Henodus | Common | herbivore |
| Thescelosaurus | Common | herbivore |
| Hesperornis | Common | carnivore |
| Lesothosaurus | Common | herbivore |
| Leaellynasaura | Common | herbivore |
| Stegosaurus | Uncommon | herbivore |
| Parasaurolophus | Uncommon | herbivore |
| Dilophosaurus | Uncommon | carnivore |
| Iguanodon | Uncommon | herbivore |
| Maiasaura | Uncommon | herbivore |
| Pachycephalosaurus | Uncommon | herbivore |
| Ouranosaurus | Uncommon | herbivore |
| Archelon | Uncommon | carnivore |
| Cryolophosaurus | Uncommon | carnivore |
| Massospondylus | Uncommon | herbivore |
| Velociraptor | Rare | carnivore |
| Carnotaurus | Rare | carnivore |
| Baryonyx | Rare | carnivore |
| Allosaurus | Rare | carnivore |
| Ankylosaurus | Rare | herbivore |
| Ceratosaurus | Rare | carnivore |
| Elasmosaurus | Rare | carnivore |
| Tylosaurus | Rare | carnivore |
| Nanuqsaurus | Rare | carnivore |
| Pteranodon | Rare | carnivore |
| Brachiosaurus | Epic | herbivore |
| Spinosaurus | Epic | carnivore |
| Therizinosaurus | Epic | herbivore |
| Giganotosaurus | Epic | carnivore |
| Kronosaurus | Epic | carnivore |
| Ankylodocus | Epic | herbivore |
| Scorpios rex | Epic | carnivore |
| Stegoceratops | Epic | herbivore |
| Deinosuchus | Epic | carnivore |
| Sinosaurus | Epic | carnivore |
| Pachyrhinosaurus | Epic | herbivore |
| Tyrannosaurus | Legendary | carnivore |
| Mosasaurus | Legendary | carnivore |
| Quetzalcoatlus | Legendary | carnivore |
| Liopleurodon | Legendary | carnivore |
| Spinoraptor | Legendary | carnivore |
| Indominus rex | Mythic | carnivore |
| Indoraptor | Mythic | carnivore |
| Ultimasaurus | Mythic | carnivore |

## 7. Care

### Hunger

Housed dinosaurs use 100 hunger points per 48 hours at the base rate. A dinosaur
starting at 50 reaches zero after 24 housed hours. One starting at 150 takes 72.
Feeding **sets** hunger to a food's fill value rather than adding to it: a
dino sitting at 90 that eats Ferns (fills to 100) ends at exactly 100 — the
90 is simply overwritten, not added to. Because the drain rate is fixed, a
dino fed to a higher value takes longer to reach zero — a dino fed to 150
takes about 72 hours. Only three things ever change hunger: feeding, being
rescued, and that passive drain. A freshly hatched dino starts at hunger
100.

### Comfort and habitat fit

Comfort is what actually matters for income and rating. It's hunger (counted
only up to 100, so overfeeding doesn't help comfort) expressed as a
percentage, multiplied by how well the paddock suits that dino:

- A dino in the **wrong-diet** paddock keeps only 50% of its hunger-based
  comfort, regardless of decor.
- A dino in the **correct-diet** paddock keeps 75% — or **100%** the moment
  the paddock carries at least one piece of decor tagged to that species'
  biome (see Decor above; a Gallimimus, tagged `plains`, gets the bonus from
  a Grass Tuft or a Boulder but not from a Palm Tree). Fit keeps climbing
  from there with more **distinct** matching decor kinds on the same
  paddock: a **second** distinct match takes it to **105%**, and a
  **third** to **110%**, the ceiling — a fourth matching kind adds nothing
  further. That extra fit pays out as more income and more time before the
  dino is at risk of escaping (see Income and Escapes, below); it does not
  raise your park rating, which is always computed from the pre-enrichment
  75%/100% figure (see Rating and leaderboards, below). `/dino list` still
  shows comfort capped at 100%, with the enrichment rung shown as its own
  mark beside it, e.g. `100% comfort · enriched +5%`.
- A dino with **no paddock at all** has 0% comfort, full stop — it earns
  nothing and cannot escape, since escaping requires being somewhere to
  escape from.

Assigning a dino to the wrong-diet paddock isn't blocked — the game warns you
first and asks you to confirm — but it halves that dino's comfort for as
long as it stays there. Comfort feeds your income (see Income above); the
comfort third of your park rating (see Rating and leaderboards below) uses
this same hunger-driven figure but without any enrichment bonus on top.

### Escapes

A dino escapes once its comfort has stayed below 25% for 8 straight hours in
a row — a grace period, not an instant trip wire. Escapes aren't caught in
real time; they're settled the next time any command touches your park,
including someone else simply looking at it with `/park view`. Whenever it's
settled, the game records the *actual* moment the dino left, not the moment
anyone noticed.

Feeding a higher tier buys more time before that clock can even start,
because it takes longer for hunger to fall far enough to drop comfort under
25% — and a paddock with a higher habitat fit buys even more, since it takes
less hunger to keep comfort above that line. Roughly, from a fresh feed:

| Paddock | Fed to 100 | Fed to 125 | Fed to 150 |
| --- | --- | --- | --- |
| Correct diet, 3 matching decor kinds (fit 1.10) | about 45.1 h | about 57.1 h | about 69.1 h |
| Correct diet, 2 matching decor kinds (fit 1.05) | about 44.6 h | about 56.6 h | about 68.6 h |
| Correct diet, 1 matching decor kind (fit 1.00) | 44 h | 56 h | 68 h |
| Correct diet, no matching decor (fit 0.75) | 40 h | 52 h | 64 h |
| Wrong-diet paddock (fit 0.50) | 32 h | 44 h | 56 h |

A dino is flagged "at risk" once its projected escape is within 12 hours.
**`/park view` shows this two different ways depending on the tab**: the
Park tab folds it into its single attention marker alongside escaped and
wrong-habitat dinos — counting distinct dinos, not distinct problems, so a
dino that's both at risk and in the wrong habitat counts once there — while
the Animals tab spells it out as its own line in an itemised breakdown,
where that same dino appears on both lines (see Park view: four tabs,
above). `/dino list` shows the same countdown per dino — but only for an
assigned dino with a projected escape time; an unassigned dino never shows
this warning (it also never escapes). Separately, the food pickers tag
a housed dino "VERY HUNGRY" after 36 hours of housed time since its last meal.
Time in storage does not count toward that threshold. A dino
fed Royal Greens can still be flagged VERY HUNGRY while its real hunger — and its
real escape risk — is still comfortably high. Treat the two warnings as
separate signals, not the same thing.

An escaped dino cannot be fed, assigned to a paddock, entered into a battle,
or offered in a trade, and it earns no income and drops out of the comfort
average behind your rating. It can, however, still be sold.

### Rescue

Open `/rescue` for a private list of escaped dinosaurs. Choose individual dinosaurs or use **Select all** to include every dinosaur on the list.
You can change the selection on any page. Review the total, then press **Confirm rescue**. If any selected rescue has changed or the
park can no longer afford the total, the whole selection stays uncharged. For one animal, use `/rescue dino` to see its ID, name, species and exact fee before you pay.
Choose **Confirm rescue** to pay or **Cancel** to leave it escaped. The private receipt lets you **🍖 Feed it**.
If you're short on cash, collect income and confirm the same preview. Only the latest rescue preview works.
It expires after ten minutes or when the bot restarts. A new receipt can serve one meal, even if you see two copies.
Use `/feed one` for another meal when the dinosaur gets hungry again.

Each rescue costs four hours of that dinosaur's normal income:

| Rarity | Rescue fee |
| --- | --- |
| Common | 240 |
| Uncommon | 600 |
| Rare | 1,600 |
| Epic | 4,400 |
| Legendary | 12,000 |
| Mythic | 36,000 |

Rescue doesn't fully restore the dino — it resets hunger to about half of
what full comfort at that paddock's fit would take: 100 in a wrong-diet
paddock (which is halved anyway, so it ends up at a similar comfort either
way), 67 in a correct-diet paddock with no matching decor, and less still as
enrichment climbs — 50 at one matching decor kind, 48 at two, 45 at the
three-kind ceiling — since a better-fitting paddock needs less hunger to
land the dino back at the same ~50% comfort. The escaped flag clears
immediately and the dino starts earning again right away. You can't rescue a
dino that hasn't escaped, and if you can't afford the fee, nothing changes.

## 8. Food

Before your first `/shop food` order, open `/hub` or choose **What now?** on a current private dashboard or care reminder. A reset or account deletion expires those shortcuts. Older buttons without a park identifier also expire. Open `/hub` for a fresh start. If the Hub is turned off, parks already cleared to buy food can keep shopping. New or reset parks must wait until the bot operator enables the Hub. If you delete your park and open a new one, place a fresh order.

Food is six named items — three price tiers for each diet — bought with cash
from `/shop food` and kept in your pantry, not a single number:

| Item | Diet | Tier | Cash per unit | Fills hunger to |
| --- | --- | --- | --- | --- |
| Ferns | herbivore | 1 | 10 | 100 |
| Fruit Basket | herbivore | 2 | 15 | 125 |
| Royal Greens | herbivore | 3 | 20 | 150 |
| Fish | carnivore | 1 | 12 | 100 |
| Goat | carnivore | 2 | 18 | 125 |
| Prime Steak | carnivore | 3 | 24 | 150 |

Feeding **sets** a dino's hunger to that item's fill value — it's a reset,
not a top-up. The two higher tiers overfill past 100, which doesn't raise a
dino's comfort or income any further, but it does buy more real time before
hunger runs out and the dino risks escaping (see Care above). A dino only
accepts food matching its own diet — offering the wrong diet is refused
outright, not merely penalized.

The shop suggests buying in bundles of 10, 50, or 100 units, but any
positive amount is allowed and there's no maximum — only your cash balance
limits a purchase.

Feeding itself costs **food units from your pantry, not cash**. How many
units a single feed consumes depends on the dino's rarity:

| Rarity | Feed cost (food units) |
| --- | --- |
| Common | 5 |
| Uncommon | 10 |
| Rare | 20 |
| Epic | 40 |
| Legendary | 80 |
| Mythic | 160 |

All feeding results and pantry shortages are private. If a Feed All button expires after an update or park reset, open `/feed all` again. Expired controls spend no food. If your park has no recorded dig, shop egg, paid build on a new lot or bulk meal since park creation or the latest reset, `/feed all` asks you to confirm the first charge. A current Hub, Animals tab or reminder button can feed housed dinosaurs in one step. Use an animal’s nickname or species to find it in the feeding, rescue and sale pickers. A private sale confirmation shows the animal and its ID. If the name or payout changes, review the updated card and confirm again.

Leave the food option blank on `/feed one` and the game automatically picks
the cheapest food of the right diet that you own enough of. Automatic and basic
meals start at **95% fullness or lower**. Above that, you can choose a premium
food explicitly if it increases fullness. This top-up earns no feeding progress.
`/feed all` uses the same 95% limit. Use `/feed all include_stored:True` for a private preview of housed and stored meals, the extra food for storage, and a confirmation button. A completed batch keeps one ledger receipt with total units of each food spent and counts of housed and stored dinosaurs fed. An operator can refund the entire receipt once. Every food goes back into the pantry and the dinosaurs stay fed. Skipped animals cost nothing. A batch that serves no meals writes no receipt. The park, Hub and reminder buttons feed only housed dinosaurs. Bulk feeding
skips escaped dinos, and serves housed dinosaurs before stored dinosaurs, hungriest first within each group — if it
runs out of matching food partway through, it keeps going for the rest and
then tells you exactly what went unfed. That report groups the skipped dinos
by diet, because the fix is one purchase per diet: each line gives the total
units that diet still needs, the largest stack of it you actually hold, and
the dinos themselves with their individual costs.

That distinction matters more than it sounds. A dino is skipped whenever no
single food of its diet has enough units to cover its feed cost on its own —
which happens just as often because you hold *some* of the right food but not
enough (a Mythic eats 160 units in one sitting) as because your pantry is
empty. The report says which of the two you are looking at, so you never go
hunting for food that is already sitting in your inventory.

The same report appears on the **Feed all** button of the park alert, and
`/feed one` names the shortfall the same way when the dino you picked is the
one you cannot currently afford to feed.

## 9. Expeditions

Expeditions don't use any dinos — you send a dig crew to one of seven sites,
pay a cash fee up front, wait out the duration, and claim the results. Only
one expedition can be out at a time.

Pick a site in `/expedition start` to send your crew. If the bot needs to
verify your park, it shows a private confirmation with the price, trip time
and departure rewards. For your first park, confirming also opens the park.
If the terms or park change, start again for a fresh quote. If a reply goes
missing, check `/expedition status` before placing another order.

If your park has progress saved for a later UTC date, new departures wait
until that date. You can still collect a returned expedition.

Use `/expedition status` to check the crew without opening a park. Run
`/expedition claim` once the crew returns. If an earlier command arrives late
or twice, the bot can ask you to run it again. A private text receipt means
your loot was saved even if the usual card failed to load.

| Site | Unlocks at | Cost | Duration | Cash bonus | Food bonus |
| --- | --- | --- | --- | --- | --- |
| Coastal Dig | 0.0★ | 200 | 15 min | 50–200 | 2–6 |
| Amber Ridge | 3.0★ | 1,000 | 1 h | 200–800 | 4–10 |
| Frozen Cliffs | 5.0★ | 4,000 | 4 h | 800–2,500 | 8–20 |
| Volcano Core | 8.0★ | 15,000 | 8 h | 3,000–9,000 | 20–50 |
| Abyssal Trench | 8.8★ | 40,000 | 12 h | 8,000–20,000 | 40–90 |
| Containment Site | 9.5★ | 100,000 | 24 h | 20,000–50,000 | 80–180 |
| Founder's Park | 10.0★ | 300,000 | 48 h | 50,000–140,000 | 200–400 |

The costs, durations, cash/food ranges above, and the egg odds further below
are all calm-day numbers — Amber Storm, Fossil Rush, and other world events
can shorten a dig, change its fee, boost its cash payout, or shift its egg
odds a rarity step. The event at departure sets the cash multiplier and egg
rarity shift for the whole trip. A Fossil Rush crew earns 1.5× cash and its
eggs shift down one rarity step, even if you collect days later. The actual
egg, cash and food are rolled at collection. Digs already underway when this
rule was introduced keep their original collection-day terms.

Site unlocks are gated on your **best-ever** rating, so a site never
re-locks even if your current rating later drops. On a calm day, no site's
maximum cash bonus beats its fee outright — at Coastal Dig the best case
(200) merely breaks even — so a calm-day expedition is never a guaranteed
cash profit on its own; the egg and the food are the real payoff.

Every claim pays out exactly three things at once: one egg, a cash amount
rolled anywhere between the site's min and max (inclusive), and a stack of
food. The food is always the tier-1 item of a diet chosen by a 50/50 coin
flip at claim time — Ferns or Fish — regardless of what your park actually
raises, so an all-herbivore park will still get handed Fish about half the
time. Expeditions never pay shards. The egg itself arrives with no species
assigned yet — you still need to incubate and hatch it like any other egg.

The egg's rarity is rolled from odds set per site:

| Site | Common | Uncommon | Rare | Epic | Legendary | Mythic |
| --- | --- | --- | --- | --- | --- | --- |
| Coastal Dig | 70% | 30% | — | — | — | — |
| Amber Ridge | 45% | 40% | 15% | — | — | — |
| Frozen Cliffs | — | 40% | 40% | 20% | — | — |
| Volcano Core | — | — | 40% | 40% | 19.8% | 0.2% |
| Abyssal Trench | — | — | 25% | 45% | 29% | 1% |
| Containment Site | — | — | — | 35% | 63% | 2% |
| Founder's Park | — | — | — | 4% | 90% | 6% |

Volcano Core, Abyssal Trench, Containment Site, and Founder's Park are the
only sites that can ever drop a Legendary or Mythic egg — four sites now,
not three; Founder's Park's own odds lean Legendary far more heavily than any
earlier site, with Mythic behind it at 6% rather than the slivers (0.2–2%)
every prior site offered.
There is no failure, risk, or partial-loss outcome — a returned expedition
always pays its full loot — and there is no cancel or refund once you've
sent a crew out.

## 10. The battle campaign

### Chapters and unlocking

The campaign is seven chapters, each five stages long, with the fifth stage
always the boss — 35 stages in total:

| # | Chapter |
| --- | --- |
| 1 | Coastal Dig |
| 2 | Amber Ridge |
| 3 | Frozen Cliffs |
| 4 | Volcano Core |
| 5 | Abyssal Trench |
| 6 | Containment Site |
| 7 | Founder's Park |

Within a chapter, stage 1 is always open, and every later stage unlocks once
you've earned at least 1 star on the stage before it. Chapter 1 is always
open too. Every later chapter needs a recorded first clear of the previous
chapter's boss, plus one more gate that depends on the chapter and comes in
two different kinds. Chapters 2 through 6 gate on a best-ever park rating at
or above that chapter's gate — the same thresholds as the identically named
expedition sites: 3.0★, 5.0★, 8.0★, 8.8★, and 9.5★. The seventh and last
chapter, Founder's Park, gates on something else entirely: **75 stars**
earned anywhere across the whole campaign so far, not a rating at all — stars
are earned per stage and can't be shuffled the way the comfort quarter of park
rating can (see Rating and leaderboards, below), so the finale's own gate
can't be gamed by briefly unassigning dinos to inflate it. Founder's Park's
identically named expedition site still carries its own ordinary 10.0★
rating gate, but that gate belongs to the expedition site, not to unlocking
the chapter — the two are separate checks that happen to share a name.

### Energy

Campaign chapters and solo fights are private. Open a park with `/park view`
or `/battle chapters` before your first fight. If a command is repeated or
arrives out of order, check `/battle chapters` before starting a new fight.

**Fight again** shows the energy cost and uses the squad on your latest result
for that stage. Each result can start one rematch. A discount applies automatically.
If the price rises, the button shows the new price and waits for confirmation.
After a restart or an expired button, open `/battle fight` again.

Fighting costs battle energy, the resource shown on `/battle chapters` and
on the fight-result screen — never on the park dashboard. The pool caps at
10 and regenerates one point every 10 minutes, so a full refill from empty
takes about 100 minutes. Energy is spent whether you win or lose, and it
can't be bought, gifted, or refilled by any item. Trying to fight without
enough energy is refused up front, before anything happens, and tells you
exactly how much you have and when the next point lands.

Within a chapter, the first three stages cost 1 energy each, the fourth
costs 2, and every boss stage costs 3.

### Squads

You bring 1 to 3 of your own dinos into a stage; the same dino can't be
entered twice. An escaped dino can't fight and is filtered out of the
picker entirely. A dino currently locked in a pending trade **can** still
fight — battling never transfers or consumes a dino.

The number of enemies you face matches your squad size, and normal stages
field their weakest enemies first — a solo dino only ever meets the single
weakest enemy on a normal stage. Boss stages are the exception: the boss is
always in the fight no matter your squad size, so on a boss stage a smaller
squad doesn't mean an easier fight — with one or two dinos you still face
the boss, just with fewer or no other enemies alongside it.

### How stars are decided

The game checks these conditions **in order**, and stops at the first one
that matches:

1. Lose the fight → **0 stars**.
2. Win without losing a single dino → **3 stars**.
3. Otherwise, win by losing at most one dino, or by finishing within 12
   rounds → **2 stars**.
4. Any other win → **1 star**.

The round-count fallback matters: a win finished within 12 rounds still
earns 2 stars even if you lost two or more dinos along the way, while a
slower win (past round 12) with those same losses only earns 1 star. Your
recorded best for a stage only ever improves; a weaker rerun never lowers
it, and every attempt still counts toward your history.

### Rewards

Cash, food, and battle XP for a stage all scale with the stars you earn:

| Reward | Loss | 1★ | 2★ | 3★ |
| --- | --- | --- | --- | --- |
| Cash | 0 | ×1 | ×1.25 | ×1.5 |
| Food | 0 | ×1 | ×1.25 | ×1.5 |
| Battle XP | ×0.25 (consolation) | ×1 | ×1.25 | ×1.5 |

The first time you clear a stage, you also earn a one-time first-clear shard
bonus that is **not** scaled by stars — a scrappy 1-star first win pays the
same shards as a flawless 3-star one. Clearing every stage in all seven
chapters for the first time pays 222 first-clear shards in total across the
whole campaign.

Battle XP for a win is split evenly across your squad (rounded down, with
any leftover point going to your first squad slot), so a solo dino keeps
the entire payout. Each dino has its own battle level, separate from its
rarity, capped at level 10:

| Level | Cumulative XP needed |
| --- | --- |
| 2 | 100 |
| 3 | 250 |
| 4 | 450 |
| 5 | 700 |
| 6 | 1,000 |
| 7 | 1,400 |
| 8 | 1,900 |
| 9 | 2,500 |
| 10 | 3,200 |

**Every reward from a fight is banked before the cinematic even plays**, so
skipping the animation with the Skip button never costs you any part of the
payout.

### Bosses

Each chapter's fifth stage pits you against that chapter's boss — a tougher
version of the chapter's strongest enemy species. The first four chapters'
bosses share one benchmark: roughly two and a half times the HP and about a
fifth more attack than a normal encounter of that species. The Abyssal
Trench, Containment Site, and Founder's Park bosses were each tuned
separately by simulation and don't match that convention — the Abyssal
Trench boss carries less HP than a normal encounter, at 0.82×, but hits
harder, at 1.25× attack; the Containment Site boss carries 1.72× HP at the
usual 1.2× attack; and the Founder's Park boss cuts deepest of all, at 0.75×
HP and 1.10× attack. A boss's own multipliers are no longer guaranteed to
stay above a normal encounter's — Abyssal Trench and Founder's Park both
deliberately dip below it, Founder's Park furthest — but each species'
archetype multiplier still applies on top of that, so a tank-archetype boss
(like the Abyssal Trench's Mosasaurus) can still resolve to a lower attack
than a bruiser-archetype escort standing next to it.
Clearing a boss for the first time awards
a one-time trophy egg (repeat clears pay no further egg):

| Boss | Chapter | Trophy egg rarity | Species |
| --- | --- | --- | --- |
| Old Riptooth | Coastal Dig | Rare | rolls at hatch |
| Ridgeback Alpha | Amber Ridge | Epic | rolls at hatch |
| Stormwing | Frozen Cliffs | Legendary | rolls at hatch |
| The Tyrant King | Volcano Core | Legendary | pinned: Tyrannosaurus |
| The Trench Sovereign | Abyssal Trench | Legendary | pinned: Mosasaurus |
| Asset 47 | Containment Site | Legendary | pinned: Spinoraptor |
| The Last Asset | Founder's Park | Mythic | pinned: Ultimasaurus |

Every trophy egg through Containment Site is Legendary or below and trades
like any other egg of its rarity. Founder's Park's is the one exception: it's
the campaign's first — and only — Mythic trophy egg, and like every Mythic
egg in the game it can never be traded (see Trading, below). It's still a
one-time reward like every other boss egg — only your very first clear pays
it, and repeat clears pay nothing further. Beating a chapter's boss for the
first time also unlocks the next chapter, alongside that chapter's own second
gate (see Chapters and unlocking, above) — a rating threshold for chapters 2
through 6, or the 75-star total for the seventh.

## 11. Shop and selling

Only you see `/shop view` and new Shop purchase receipts. Earlier public
receipts remain visible in their channels. You can browse
starter offers with `/shop view` before opening a park. Browsing and
checking `/shop receipt` leave your quests and season untouched.
Purchases still count toward progress. The `/hatch` reveal stays public.

### Buying eggs

`/shop egg` sells eggs at a price per rarity, drawn from a set of rarities
recomputed once a day:

| Rarity | Shop price |
| --- | --- |
| Common | 500 |
| Uncommon | 2,000 |
| Rare | 8,000 |
| Epic | 30,000 |
| Legendary | 120,000 |
| Mythic | never sold here — buy with shards via `/mythic` instead |

Each day the shop draws up to 3 rarities from the pool at or below your
rarity ceiling, and — only once your ceiling reaches Legendary — has a
separate 10% chance to add a Legendary egg on top, making that a
four-egg day. While your ceiling is still Uncommon, there are only 2
rarities to draw from, so the shop shows 2. Trying to buy a rarity that
isn't in today's rotation is refused.

With a free slot, a fresh `/shop egg` order normally buys the egg immediately. If the bot needs to verify your park, it shows a private price first. Choose **Buy** to confirm or dismiss to cancel. If you have no park, only confirming opens one. Opening a park doesn't guarantee you can afford the egg.

If every incubator is occupied, the private quote shows how many eggs are already waiting. Confirm to buy for storage. A ready egg occupies its slot until you hatch it. If the last slot fills while a price card is open, the card asks about storage before charging.

One command and its confirmations can charge only once. Running the command again places a separate order. If a quote expires or the price changes, open a fresh `/shop egg`. A reset or deletion can expire a first quote while the bot still has no park to match it to. Storage quotes from before the order protection update can only show an existing receipt. Open a fresh order to buy.

**Looking for a Legendary egg?** At 7.0★, all eligible parks share the same
Legendary shop days. Several weeks can pass between offers. At 8.0★,
Volcano Core gives you another way to find one. Choose it in `/expedition start`
to see the current fee and trip time. A return can bring back a Legendary egg
even on days the shop has none.

**Below a 4.0★ best-ever rating, that pool holds only 2 or 3 rarities —
so the draw takes the whole pool every time, and the set of rarities on
sale never actually changes day to day for those players.** Only once
your ceiling reaches Epic (4.0★) or higher does the pool have more than
3 rarities, so the *set itself* can start to vary. What genuinely gives
every player, regardless of ceiling, day-to-day variety is the
**Daily Deal**: one rarity and one food item, chosen fresh each day and
sold at a further discount on top of the listed price. The prices in the
table above and the deal's discount can also move with the day's world
event — see The world, below.

Your rarity ceiling is set by your **best-ever** park rating:

| Best-ever rating | Highest buyable rarity |
| --- | --- |
| below 2.0★ | Uncommon |
| 2.0★ | Rare |
| 4.0★ | Epic |
| 7.0★ | Legendary |

### Selling dinos

If the park clock falls behind a saved quest board or a Hub visit recorded
while Daily was paused, sales wait until that UTC date. Your dinosaur and
remaining shard allowance stay intact. Reopen `/sell` when the clock catches
up to review the current payout.

`/sell` shows a confirm preview with the cash value and shard range before
anything happens — nothing is sold until you press Confirm, and the dino is
then permanently removed from your park. Cash is a flat amount by rarity;
shards are a random roll within a range:

| Rarity | Sell cash | Sell shards |
| --- | --- | --- |
| Common | 50 | 1–3 |
| Uncommon | 150 | 3–6 |
| Rare | 500 | 8–15 |
| Epic | 1,500 | 20–35 |
| Legendary | 5,000 | 50–80 |
| Mythic | — | — |

**Mythics cannot be sold at all.** A dino locked in a pending trade can't be
sold either. A dino you received through a trade still sells for its full
cash value, but always pays 0 shards. Selling always recomputes your park
rating.

Selling also has a shard cap: you can earn at most 60 shards from selling
dinos within any rolling 24-hour window. Sales past that cap still pay their
full cash value — you simply stop earning extra shards from selling until
your next sale more than 24 hours after the window opened. The cap only
throttles *earning* shards from `/sell`; it has no effect on *spending* them,
so it doesn't limit how many times you can `/splice` in a day (see Splice,
below) — it only sets how fast you can refill your balance by selling.

### Splice

`/splice` spends shards to re-roll a single trait slot on a dino you own —
**a flat 15 shards, with no per-dino escalation**. Pick slot 1 or slot 2; on
a dino that doesn't have a trait in that slot yet, splicing it *adds* one
instead of replacing anything — except slot 2 on a dino with no traits at
all, which is refused until slot 1 has been spliced first. The command
shows a confirm preview naming the dino's current traits and the cost
before anything is spent.

The replacement is drawn at random from the same pool `/breed` and wild
hatches use, and it obeys the same domain rule as every other trait roll
(see Traits, below) — it can never land on a domain the dino's surviving
trait already occupies. Critically, **the roll is not biased toward an
upgrade**: splicing can hand you a strictly worse trait than the one it
replaced. That randomness is the point — `/splice` is a shard sink, a way to
keep chasing a better roster after you've capped out on Mythics, not a
guaranteed purchase. A dino locked in a trade or a breeding pairing, or one
that has escaped, can't be spliced until that state clears. Unlike `/sell`
and `/trade`, **Mythic dinos can be spliced** — nothing about the trait
system gates on rarity.

The preview and result are private. Each preview can pay for one roll.
Choose **View receipt** on the result to see the original roll and cost.
If the result fails to appear, retry the same button without paying twice.
Run `/splice` again for a new paid roll. If the current traits or price
change before confirmation, review a fresh preview first.

A splice preserves current fullness and any escape grace already used.
The new hunger rate applies from confirmation onward. Hunger stays paused
in storage. If the dinosaur escapes while you’re deciding, confirmation
asks you to rescue it first and spends no shards.

## 12. Trading

Use `/trade availability` to manage listings. Use `offer`, `list`, `accept`, `decline`, and
`cancel` to manage offers. An offer names one other player and sets both sides of the deal at
once — what you're giving and what you want back — in up to four
categories per side: dinos, eggs, cash, and one stack of a single food item.
Shards can never be part of a trade.

### Gates and limits

| Rule | Value |
| --- | --- |
| Minimum park rating, both players | 4.0★ — checked against your **current** rating, the one gate in the game that isn't based on your best-ever high mark |
| Trades you may start | 3 within any rolling 24 hours, counting every trade you've sent in that window, even ones that were declined, cancelled, or expired |
| Items per side | up to 5, counting dinos, eggs, and food stacks together — cash doesn't count, and a whole food stack counts as just one item no matter its quantity |
| Offer expiry | 24 hours after it's sent |

The rating gate is re-checked again at the moment of acceptance, not just
when the offer is sent.

### What can't be traded

Mythic dinos and Mythic eggs can never be traded, an escaped dino can't be
offered until it's rescued, an egg that's currently incubating can't be
traded, and you can't trade with yourself or with a bot. Anything already
locked in another pending trade of yours can't be offered again until that
trade resolves.

### Flow

Your park starts with its trade inventory hidden. Open `/trade availability` and search
your items to see their listing status. Set a dinosaur or egg to 1, or set the number
of food units you want to advertise. Players across servers can request those items.
Set the amount to 0 to withdraw it from new requests. Existing offers keep their original
24-hour deadline. Giving an item yourself requires no listing. Buying food never raises
your listing. Trading food away reduces it, and other spending caps it at the stock left.
Received dinosaurs and eggs start private with their new owner.

You can ask for cash at any price allowed by the command. The recipient’s wallet is
checked when they accept. Sending an offer locks the dinosaurs and eggs you give. Only the
recipient can accept or decline an offer, and only the sender can cancel
one. Accepting re-checks that both sides still actually own and can afford
everything in the deal; if something has changed, the accept simply fails
and the offer stays open, so the sender can still cancel it. Declining,
cancelling, or letting an offer expire closes it and unlocks everything —
nothing changes hands. Cash and food always net out exactly between the two
players, so a trade never creates currency out of nothing.

Each UTC day, the first accepted deal between two players that changes their holdings
gives both players quest and achievement credit. Gifts count. Matching
cash or identical food on both sides earns no credit by itself. Additional deals still
transfer the agreed assets. Switching servers or swapping who sends the offer keeps the
same daily allowance.

Starting with the first full season after the update, your first qualifying deal
each UTC day earns 15 Commerce points across all partners. If you already earned
yours, a new partner can still earn theirs. Your first paid purchase still earns
one point independently. The season in progress at the update keeps 15 points
per qualifying pair per day. Commerce remains capped at 60 points each season.

Accepting a gift or trade clears the nicknames of dinosaurs changing hands
in either direction. Their species, traits and battle XP stay with them.
The new keeper can use `/dino rename`. Declining, cancelling or letting
an offer expire leaves the names alone.

When a trade goes through, both players' park ratings are recalculated
immediately, and any dinos received arrive unassigned — you'll need to place
them in a paddock before they start earning. Anything you receive through a
trade — dino or egg — always sells for 0 shards later, though it still sells
for its full cash value.

`/trade list` shows your pending trades, incoming and outgoing, 10 per page. If trading is paused, open your private `/hub` and choose **Manage paused offers**. You can cancel an offer you sent or decline one you received. Closing immediately releases any offered dinosaurs or eggs from escrow. Otherwise its original 24-hour deadline still applies.

## 13. Rating and leaderboards

### How it's calculated

Park rating is built from three weighted components, each capped at 1 (100%):

| Component | Weight | What raises it |
| --- | --- | --- |
| Collection | 40% | The summed rarity value of the **distinct** species you own, out of a frozen target of 190. That target does not move as new species ship — it's fixed at the rarity-weight sum of the roster the game shipped with, not a live count of every species that exists today, so new species only ever open more paths to the same target. Owning duplicates of a species you already have adds nothing further. |
| Park | 35% | The combined levels of all your lots plus up to five different decoration kinds per paddock, to a combined maximum of 40. |
| Comfort | 25% | The average comfort of dinos that are currently assigned to a paddock and haven't escaped, measured **before** any enrichment bonus (see Comfort and habitat fit, above) — enrichment gives no direct comfort bonus for rating. It can delay an escape and keep that dinosaur in the average longer. Unassigned or escaped dinos are simply left out of the average — they don't drag it down, but they also don't help. |

The three components combine into a score out of 1000, which is what's
displayed as stars. A rating of 550 shows as 5.5★ and 399 shows as 3.99★.
Since none of the three components can score above 1, a park's rating
tops out at 10.0★.

### When it actually updates

Dino World calculates your current rating when you open your park, visit a
showcase or check `/top rating`. Comfort can fall while you’re away. Escaped
dinosaurs still count toward your collection but no longer contribute to
average comfort. Reopen the view to see changes since the card was posted.

Both partners need at least 4★ when making and accepting an offer. If either
park falls short at creation, no offer is made and nothing is reserved.
If that happens at acceptance, the existing offer and reservations stay in
place until the original expiry or someone closes it. Try accepting again
after both parks recover.
A fresh daily board checks the same minimum for trade quests. A later drop
leaves your existing board and earned credit intact.

Looking at a score does not change your best rating. Park actions such as
feeding, building or hatching can set a new best. Battle stars are separate.
Hatching a boss’s trophy egg can add a species to your collection.

### Best-ever vs. current rating

Alongside your current rating, the game separately tracks the highest rating
you've ever reached, and that number never falls even if your current rating
later drops. Almost every gate in the game — lot slots, expedition site
unlocks, the shop's rarity ceiling, Mythic purchases (which need 8.0★), and
the battle campaign's chapter gates — checks your **best-ever** rating.
Trading is the lone exception: its 4.0★ minimum checks your **current**
rating, so it's the one gate you can actually lose access to if your rating
falls.

### `/top`

`/top` ranks players by one of eight metrics — rating, cash, collection,
legacy standing, battle stars, duel rating, season points, or attendance —
scoped to either your server or globally.
Left unset, scope defaults to your server when run inside a server and to
global when run in a DM. It always shows the top 10 with no further pages;
if you're not in that top 10, a footer line shows your own rank and value
instead. Server rankings require joining that server’s board and staying a member.
After leaving and returning, join again. Global rankings cover registered parks. There's no
tiebreak rule for players with equal values — their relative order isn't
defined.

Up to five **Visit** buttons can appear for parks shared in this server.
Joining a leaderboard does not share your park.

### Legacy ranks

Separate from park rating, your account earns a Legacy rank — a title that
recognizes breadth, never wealth:

| Rank | Title | Points |
| --- | --- | --- |
| 1 | Groundskeeper | 15 |
| 2 | Keeper | 35 |
| 3 | Curator | 65 |
| 4 | Warden | 100 |
| 5 | Conservator | 140 |
| 6 | Director | 170 |

Points are the sum of three things: species you've discovered (up to 52),
achievement tiers you've claimed (up to 48), and stars earned across the
battle campaign (up to 105) — 205 points in total. Nothing is spent or
consumed to earn a rank, and nothing can ever be lost — it's simply
recalculated from what you've already done, each time it's shown. The
highest rank you've reached also sticks: the next time the Prestige tab of
`/park view` or `/dex list` shows your rank, it won't be lower than a rank
you already earned, even if the way points are counted changes in a later
update. Below 15 points you haven't reached Groundskeeper yet and show no
rank at all. Your Legacy rank appears on the Prestige tab of `/park view`
and in the footer of `/dex list`.

### Showcase and visiting parks

`/park motto [text]` sets a short line — up to 80 characters — shown under
your park's name on the Park tab; leave the option blank to clear it.
`/park feature [dino]` picks one of your dinos to display by name and art
on your Animals tab and shared showcase; leave it blank to clear the pick. Both are
purely cosmetic — neither touches income, comfort, escapes, habitat fit, or
park rating. A motto — like a dino nickname — can't carry a hidden link:
the `](` in Discord's `[text](url)` link syntax is split with a space when
it's stored, so the address stays visible instead of hiding behind
friendly-looking text. If a featured dino is later sold or traded away, the
Animals tab simply stops showing a feature; nothing breaks and there's
nothing to re-set — pick a new one whenever you like.

Visiting another player's park is read-only: nothing you do there changes
anything, and looking at someone else's park never creates a park for you.
Reach one either through a **Visit** button on `/top` or with `/park view
user:<player>`. Open `/park tour` to browse the rated parks that players have shared in this server. Browsing opens a private card. **Next park ▶** moves down the rating order and wraps to the first park. When there’s only one park, the tour ends there.

Choose **Share my park here** in `/park tour` to add your park, or **Stop sharing here** to remove it. Sharing is separate from leaderboard enrollment. Each server has its own tour. Sharing lasts until you withdraw it or reset your park. If you leave a server, use **Stop sharing in all servers** from another server to clear your tour choices. With global command registration, you can also do this from a bot DM. Direct visits by handle and leaderboard Visit also require sharing here. An unrated shared park can be visited by handle before it joins the tour. Sharing does not change any scores.

## 14. Notifications and alerts

The bot can proactively reach you in two ways. **Notifications** fire once
when a specific action completes — five things in total: an egg finishing
incubation, an expedition returning, a breeding pairing finishing, trade
activity, and — since the world went live — a daily world bulletin.
**Alerts** are different: a recurring sweep that watches three ongoing
conditions — a dino heading toward escape, income that's hit its cap
with cash still pending, and a season nearing its end with rewards still
unclaimed — and DMs you a combined warning. See Alerts, below, for how
those work and how to turn them off.

- **Egg ready** — fires once the egg you're incubating finishes, naming its
  rarity and pointing you at `/hatch`.
- **Expedition returned** — fires once your expedition's timer is up,
  naming the site and pointing you at `/expedition claim`.
- **Breeding complete** — fires once a Gene Lab pairing finishes, pointing
  you at `/breed claim`.
- **Trade activity** — fires immediately rather than on a timer: the
  recipient is notified the moment an offer is sent to them, and the
  sender is notified when it's accepted or declined. Cancelling a trade you
  sent notifies no one.
- **Daily world bulletin** — a per-server broadcast, not a per-player one.
  Opt in with `/settings world-news on` and it posts the day's world event
  and season to your server's configured notification channel every UTC
  midnight. It works differently from the four notifications above in two
  ways: there's no DM fallback (if the server hasn't set a notification
  channel yet, the bulletin simply has nowhere to post that day), and it
  carries no `@`-ping, since it isn't addressed to any one player.
  The bot reserves one attempt per server per UTC day. If Discord times out,
  members can use `/world` to read the bulletin. The next day has its own attempt.

Any of these four timer-based, per-player things — egg, expedition,
breeding, and the alerts sweep — is simply skipped (or, for an alert,
simply doesn't fire) if you've already handled the underlying condition
yourself by the time it would have fired.

### Alerts

Alerts watch an ongoing condition rather than a one-time event, and they
differ from the five notifications above in three ways: they run on their
own 15-minute sweep rather than the 30-second tick that drives the others,
they always arrive by DM — never routed to a server's notification channel
— and they're the one proactive message you can turn off.

- **Escape warning** — a dino projected to escape within 12 hours gets a
  heads-up; inside 1 hour, that's replaced by a last call. (`/dino list`
  shows the same countdown per dino, and the Park and Animals tabs of
  `/park view` show it too, summarised and itemised respectively — see
  Escapes, above.)
- **Income cap** — your park has stopped earning because pending income
  hit its cap (see Income, above) and cash is still sitting uncollected.
- **Season ending** — the current season track (see The season track,
  below) is inside its final 3 days and you still have unlocked rewards
  sitting unclaimed. Open `/season` to claim. If Daily is paused, choose **Claim season** in your private `/hub`. If both routes are paused, the season reminder is skipped.

All three conditions are re-checked from scratch on every sweep and each
fires only once per instant, so feeding the dino, collecting income, or
claiming your season rewards before the next sweep clears that warning —
and the same condition returning later (a new projected escape time, a
fresh cap after a later collect) sends a fresh one. Whichever apply arrive
together in a single combined DM, with buttons to act on the spot: 🍖 Feed
all, 💰 Collect, and 🔕 Mute alerts.

After a park reset, **Collect** on a previous reminder expires. **Mute alerts**
still works because your alert preference stays with your account. Deleting
your account expires both buttons, even if you open a new park. If you have
an older reminder without these checks, use `/park view` to collect or
`/park alerts state:off` to mute.

Alerts are on by default. Turn them off with `/park alerts state:off`
(back on with `state:on`), or press 🔕 Mute on an alert itself — both flip
the same per-player switch. Muting alerts also silences the season deadline
warning. If you mute them, check `/season` before the deadline. The five
notifications above keep firing regardless.

Alerts are DM-only (see Where it goes, below), so they also require you to
have direct messages from server members enabled for the server the bot is
in. If they're off, the bot's DM silently fails to send and the alert is
recorded as sent anyway — `/park alerts state:on` will still confirm alerts
are on, but you won't actually receive them until you allow DMs from the
server.

### Where it goes

This section covers the four notifications that can be routed to a
channel (egg, expedition, breeding, trade) — the world bulletin's delivery
rule is different and is covered above, and alerts (escape warning, income
cap, season ending) are never channel-routed at all; they're always a DM
(see Alerts, above). Notifications go to a server's configured notification channel
first, with a ping, if one is set; otherwise they arrive as a DM with no
ping. If the
channel can't be posted to for any reason, the bot silently falls back to a
DM, and if that also fails, the notification is simply dropped. The channel
used is always the one configured in the server where you started the
timer — not wherever you happen to be when it eventually fires — and if you
started the incubation or expedition inside a DM, the notification arrives
by DM regardless. The first new offer starts a rolling 24-hour window for the recipient across servers. During that window, later offers go straight to their private trade list. A new offer after the window can trigger the next DM. Both players can see it in their private `/trade list` while it is pending, including when the DM fails. If the recipient accepts or declines, the bot attempts to DM the sender. Completed, declined and cancelled offers leave the pending list.

Notifications are checked roughly every 30 seconds, so one can land up to
about half a minute after it technically came due. Alerts run on their own,
coarser sweep — every 15 minutes — so an alert can land up to about 15
minutes after its condition first became true. If the bot was offline when
something became due, it still notifies you once it's back — late, never
dropped.

### `/settings channel`

Members with Manage Server can run `/settings` by default. Server admins can also
grant a role access to the command in Discord’s integration settings. Use `/settings channel`
to set where hatch, expedition, and breeding notifications post in
that server. Choose a text channel you can see in the same server where the bot has View Channel
and Send Messages. Running it again simply replaces the previous
channel; there's no way to clear or unset it once set. The same channel is
also where the world bulletin posts, once a server opts in with
`/settings world-news on` (see Notifications, above). It has no effect on
alerts, which are always a DM (see Alerts, above).

Alerts are the one per-player notification preference in the game:
`/park alerts state:on|off` (default on) mutes or unmutes them for just
you. Everything else here is still per server, not per player — one
notification channel, plus the world bulletin's own on/off flag.

## 15. Traits

Every dino can hold up to two traits — small stat modifiers rolled when it
hatches, or, for a bred egg, partly inherited from its parents. Zero traits
is a normal, common outcome, not a failed roll.

### The domain rule

The 20 traits are grouped into four domains — income, care, combat, and
meta — and **a dino can never hold two traits from the same domain.** That
rule is enforced everywhere a trait is picked: a fresh hatch, breeding
inheritance, and a `/splice` re-roll all exclude every domain the dino's
other trait already occupies before drawing a replacement. It's also what
makes mutually-cancelling pairs like Prolific and Runt structurally
impossible — they're both income-domain, so a dino can hold at most one of
them at a time.

| Domain | Traits |
| --- | --- |
| Income | Prolific, Runt, Grazer, Crowd-Pleaser, Docile |
| Care | Hardy, Thrifty, Skittish, Gluttonous, Voracious |
| Combat | Savage, Ironhide, Fleet, Glass Cannon, Frail |
| Meta | Prodigy, Fertile, Broody, Matriarch, Dull |

### The 20 traits

| Trait | Domain | Effect |
| --- | --- | --- |
| Prolific | Income | +15% income |
| Runt | Income | -10% income |
| Grazer | Income | +20% income, +20% hunger drain |
| Crowd-Pleaser | Income | +25% income |
| Docile | Income | +10% income, -10% hunger drain |
| Hardy | Care | -25% hunger drain |
| Thrifty | Care | -25% feed cost |
| Skittish | Care | +20% hunger drain |
| Gluttonous | Care | +25% feed cost |
| Voracious | Care | -30% feed cost, +20% hunger drain |
| Savage | Combat | +12% attack |
| Ironhide | Combat | +12% defence |
| Fleet | Combat | +12% speed |
| Glass Cannon | Combat | +25% attack, -15% HP |
| Frail | Combat | -10% HP |
| Prodigy | Meta | +20% battle XP |
| Fertile | Meta | -25% breeding time |
| Broody | Meta | -40% breeding time |
| Matriarch | Meta | -30% breeding time, -10% income |
| Dull | Meta | -15% battle XP |

Every effect is a straight multiplier layered on top of the dino's base
number — income, hunger drain rate, feed cost, the four battle stats,
battle XP per fight, or breeding time. A dino holding two traits applies
both multipliers. Eleven of the twenty are purely upside (Prolific, Hardy,
Thrifty, Savage, Ironhide, Fleet, Prodigy, Fertile, Crowd-Pleaser, Docile,
Broody) and five are purely downside (Runt, Skittish, Gluttonous, Frail,
Dull); the remaining four — Grazer, Glass Cannon, Voracious, and Matriarch —
are double-edged, trading a real cost for a real gain. Not
every roll is an upgrade, which is what makes `/splice` (see below) an
actual gamble rather than a guaranteed improvement.

### Wild hatch odds

A freshly hatched egg — bought from the shop, found on an expedition, or a
Mythic bought with shards — rolls its trait count independently of rarity:

| Traits | Chance |
| --- | --- |
| 0 | 55% |
| 1 | 35% |
| 2 | 10% |

These are the odds on a calm day. Migration Season (see The world, at the
end of this guide) temporarily replaces them with better ones — 0 traits
45%, 1 trait 40%, 2 traits 15% — so a Migration Season hatch is
meaningfully more likely to come out with at least one trait.

A bred egg's odds are better — see Breeding and the Gene Lab, next.

## 16. Breeding and the Gene Lab

The **Gene Lab** is a fourth kind of facility (see Lot types, above): build
it for 20,000 cash, then upgrade it for 60,000 and 250,000. Like every
facility it grants no income bonus and is capped at one per park, and it
competes for the same pool of up to 10 lot slots as every paddock and every
other facility. Unlike the Hatchery Lab — which hands you one free incubator
slot even before you build one — the Gene Lab gives you nothing until it's
built: zero breeding slots with no Gene Lab at all.

| Gene Lab level | Breeding slots |
| --- | --- |
| 1 | 1 |
| 2 | 2 |
| 3 | 3 |

A breeding slot is occupied for as long as a pairing is in progress, from
`/breed start` until you `/breed claim` it. A level-3 Gene Lab can run three
pairings at once; starting a new one while every slot is already busy is
refused.

### Pairing rules

The preview, status and claimed egg are private. Use `/hatch` in a channel
for a public reveal. Hatching in your private Hub stays private.
A reminder can still appear in your configured channel. Clicking
**Claim** there sends the result only to you.

Each **Breed** button pays for one pairing. If the result is missing,
check `/breed status` or retry that button. Run `/breed start` again for
another pairing or if the traits, fee or time have changed.

`/breed start parent-a:<id> parent-b:<id>` pairs two of your own dinos.
Every rule below must hold, or the pairing is refused before anything is
charged:

- Same rarity.
- Same diet.
- Not the same dino.
- Both currently assigned to a paddock.
- Neither has escaped.
- Neither is locked in a pending trade or another breeding.
- Neither is still cooling down from a breeding it was last claimed out of
  (see Cooldown, below).
- Neither is Mythic — **Mythics cannot breed at all.**
- Both at hunger 50 or higher, checked live against how much has actually
  drained since their last feed, not the stored value from that feed.

The two parents do **not** need to be the same species — only the same
rarity and the same diet.

### Fees and times

The fee is charged the moment you start the pairing, and both parents stay
locked — and the Gene Lab slot occupied — until you claim it:

| Rarity | Fee | Breeding time |
| --- | --- | --- |
| Common | 200 | 30 min |
| Uncommon | 800 | 2 h |
| Rare | 3,000 | 6 h |
| Epic | 10,000 | 18 h |
| Legendary | 40,000 | 36 h |

Mythics can't be paired at all, so there's no Mythic row. If either parent
carries a breeding-time trait — Fertile (-25%), Broody (-40%), or Matriarch
(-30%) — the pairing gets the shorter of the two parents' times; any one of
the three on just one side is enough. Because the shorter time wins, a trait
that *lengthened* breeding would do nothing unless both parents carried it —
which is why none exists.

### Cooldown

Claiming a pairing puts both parents on cooldown before either can start a
new one — the cooldown is the rarity's full breeding time from the table
above (a Rare pairing cools down for 6 hours after claim, same as its base
breeding time). This is the **un-shortened** time: if Fertile sped up the
actual pairing, the cooldown afterward is still the full 6 hours — Fertile
only makes the wait *to* the egg shorter, not the wait *between* pairings. A
parent on cooldown is otherwise completely free to use — sell it, trade it,
feed it, battle with it — cooldown only blocks starting another breeding
with it. The cooldown belongs to the player, not the dino: if a dino
changes hands mid-cooldown, its new owner sees it as ready to breed again.

### Claiming

If the Gene Lab is paused, pairings keep their finish times. Their parents stay reserved for the pairing, including after the egg is ready. Claim the egg after the Lab reopens to release that pairing’s hold on both parents. Your private `/hub` shows the hold.

`/breed claim` claims your oldest ready pairing and reveals the egg it
produced — rarity, inherited traits, and species where applicable. With
more than one pairing ready at once, run it again for the next; the reply
tells you how many are still waiting.

**Upgrade chance.** Claiming rolls a flat **10% chance** to bump the egg's
rarity up one tier from the parents' — capped at Legendary. **Breeding can
never produce a Mythic egg**, no matter how the roll lands. Because of that
cap, pairing two Legendaries shows a 0% upgrade chance up front — there is
nowhere higher left for the roll to take it.

**Species.** If both parents are the exact same species *and* the pairing
did not upgrade, the egg's species is pinned to that species, skipping the
usual hatch-time roll. Any other pairing — mixed species, or an upgraded
rarity — hatches with its species rolled fresh, same as any other egg.

**Traits.** A bred egg's trait count uses better odds than a wild hatch:

| Traits | Chance |
| --- | --- |
| 0 | 25% |
| 1 | 45% |
| 2 | 30% |

Each unique parental trait enters a shared pool once. If both parents carry
Crowd-Pleaser, it gets one entry. If one also carries Hardy, the two traits
compete for the first slot. A two-slot egg can carry both because they belong
to different domains.

For each slot, the egg has a 70% chance to draw uniformly from eligible
parental traits. The remaining 30% draws from the full eligible trait pool,
which can also produce a parent's trait. If no parental trait is eligible,
the game always uses the full eligible pool. Each pick excludes its domain
from later slots. The 25% chance of a zero-trait egg applies to every pairing.

**Provenance.** If either parent was originally received through a trade,
the offspring carries that forward: the resulting egg, and the dino it
hatches into, always sell for 0 shards — though still for full cash — the
same rule that applies to a dino received directly through a trade.

## 17. The daily loop

`/daily` and `/achievements` give you a reason to come back every day and a
running record of what you've built over the long run. Both read the same
lifetime counters the game already keeps for every other system — no extra
setup, nothing to opt into.

### Quests

Only you see the boards opened by `/daily`, `/achievements` and `/season`. Reopen `/achievements` if an older card has expired.

The first daily draw gives your park up to three quests from its available activities. The board stays fixed until UTC midnight, even if you gain a dinosaur or another activity opens later that day. Progress starts at the draw. If you get an empty board, open `/daily` that UTC day to protect a current quest streak. The empty day gives no payout, adds no streak day and cannot earn a chest. Your next paid quest continues the streak if every intervening empty day was protected. An ordinary missed day still breaks the streak. If the bot owner pauses a feature, unfinished quests that require it show their saved progress and can resume before UTC midnight. Completed quests can still be claimed. When only the Hub can serve meals for an issued feeding quest, its private Feed all button appears as soon as it can feed hungry housed dinosaurs. Opening `/daily` while every quest is paused protects an active streak under the same rule as opening an empty board. If Daily itself is paused, open or refresh your private `/hub` on each UTC day you want to protect. The Hub confirms the protected date. When the bot receives two first-time Hub visits out of order at midnight, it can credit both dates. A park reset or account deletion anywhere in between can expire the older request under the shared reset safeguard. The visit gives no payout or chest credit. If Daily reopens later that day, you can still draw and complete your normal quests. During the pause, unfinished daily quests keep their progress. If you already completed a quest, choose **Claim dailies** in your private Hub before UTC midnight to receive its usual payout and paid-day credit.

If the game clock falls behind a quest board you already received, you can
still feed dinosaurs, collect income, claim a breeding egg, hatch a ready
egg or collect a finished dig. Meals use food as usual. You keep the cash,
rewards and lifetime credit. These actions give no early quest, season or
keeper credit. Once the clock catches up and Daily is active, new actions
count again. Your first paying collection can still earn that day's point.
You can still buy food with `/shop food`. You pay the usual price and get
the food immediately. Early orders and repeat receipts leave the shopping
point available for your first eligible food or egg purchase after recovery.

Until the clock catches up, Shop and Mythic egg purchases, paid pairings
and Splice wait without charging you, even if Daily is paused. If a paid
egg confirmation still shows its Buy button after a failed update, clicking
it again in the same park returns the receipt without another charge.
A Hub visit during a pause protects its date even without a quest draw.
Before that UTC date, `/season` explains the delay privately instead of opening a new
season. You can still claim rewards earned in an already open current season.
Reopen `/season` once the clock catches up.

| Quest | Target | Reward | Needs |
| --- | --- | --- | --- |
| Feed 3 dinos | 3 | 400 cash + 4 shards | a feeding control and enough food on hand or affordable for the required meals before reset |
| Feed 8 dinos | 8 | 700 cash + 7 shards | a feeding control and enough food on hand or affordable for the required meals before reset |
| Collect park income twice | 2 | 400 cash + 4 shards | park enabled and enough collectible income before reset for the target |
| Collect half a day's worth of income | rolled from your park's current earning rate | 600 cash + 6 shards | park enabled and enough collectible income before reset for the target |
| Hatch an egg | 1 | 300 cash + 3 shards | hatchery enabled and eggs held or obtainable |
| Hatch 3 eggs | 3 | 700 cash + 7 shards | hatchery enabled and eggs held or obtainable |
| Incubate 2 eggs | 2 | 400 cash + 3 Ferns | hatchery enabled and eggs held or obtainable |
| Claim an expedition reward | 1 | 350 cash + 3 Fish | expeditions enabled and a dig underway or affordable |
| Claim 2 expedition rewards | 2 | 650 cash + 7 shards | expeditions enabled and a dig underway or affordable |
| Fight 5 battles | 5 | 500 cash + 5 shards | battles enabled, a previous battle, an available dinosaur and enough energy for the attempts before reset |
| Win a battle | 1 | 400 cash + 4 shards | battles enabled, a previous battle, an available dinosaur and enough energy for the attempts before reset |
| Win 3 battles | 3 | 800 cash + 8 shards | battles enabled, a previous battle, an available dinosaur and enough energy for the attempts before reset |
| Complete a trade | 1 | 500 cash + 5 shards | trading enabled and current park rating at least 4.0★ when the daily board is drawn |
| Start a breeding | 1 | 400 cash + 4 shards | Gene Lab and compatible housed parents |
| Claim a breeding | 1 | 500 cash + 5 shards | an active breeding or a Gene Lab with compatible housed parents |
| Splice a trait | 1 | 600 cash + 6 shards | Gene Lab, 15 shards and an unlocked, non-escaped dinosaur |
| Sell 2 dinos | 2 | 500 cash (no shards) | shop enabled and enough sellable spares to keep one of every owned species when the board is rolled |

The quests are drawn so no two share the same underlying stat, at most
one of Incubate 2 eggs / Sell 2 dinos appears (never both), and at most one
food-paying quest appears. A full three-quest board pays 1,050–2,200 cash and 3–22
shards depending on the roll, typically around 12–16 shards, and quest
shards are never subject to `/sell`'s 60-shard daily cap (see Selling dinos,
above) — they're on top of it.

Your board keeps its original goals and rewards until the UTC reset, even if a game update changes tomorrow’s quests.

The hub shows a checkmark for each finished quest and a progress bar for the
rest. Press **Claim** to bank every finished quest at once in one ephemeral
reply — nothing is paid out until you press it, and quests left unclaimed
when the next reset hits are forfeited, no grace period. If nothing is
finished yet, Claim simply tells you so and changes nothing.

### Streak and chests

Your first paid quest claim each UTC day earns one day toward your next chest.
You can take days off and pick up where you left off. Extra claims on the same
day still pay their quest rewards.

Your board shows your current streak and next chest milestone. Your private claim receipt shows your best streak and exact chest progress. Opening a
board with zero playable quests can protect your streak for that day. Only a
paid claim advances the chest counter.

| Total paid quest days | Chest |
| --- | --- |
| 3 | 1,500 cash |
| 7 | 3,000 cash + 20 shards |
| 14 | rare egg + 2,500 cash |
| 30 | epic egg + 40 shards |
| 60 | epic egg + 50 shards |
| 90 | epic egg + 60 shards |
| every further 30 | epic egg + 10 more shards, capped at 100 |

When an existing park upgrades, its chest counter starts at its previous
personal-best streak. The next paid quest day advances it from there.

### Achievements

`/achievements` tracks twelve lifetime stats, each with four tiers —
bronze, silver, gold, platinum — that pay once and stay paid:

| Track | Bronze | Silver | Gold | Platinum |
| --- | --- | --- | --- | --- |
| Hatchling Handler (eggs hatched) | 10 | 50 | 200 | 500 |
| Feeding Time (dinos fed) | 25 | 150 | 500 | 1,500 |
| Park Tycoon (income collected) | 10,000 | 100,000 | 1,000,000 | 10,000,000 |
| Expedition Leader (expeditions claimed) | 5 | 25 | 100 | 300 |
| Battle Tested (battles fought) | 10 | 50 | 200 | 500 |
| Champion (battles won) | 5 | 25 | 100 | 250 |
| Explorer (stages first-cleared) | 5 | 10 | 20 | 30 |
| Trader (trades completed) | 1 | 5 | 25 | 100 |
| Breeder (breedings claimed) | 1 | 5 | 25 | 100 |
| Gene Splicer (splices done) | 1 | 10 | 50 | 200 |
| Dealmaker (dinos sold) | 5 | 25 | 100 | 300 |
| Park Architect | 3 paid builds | 5 paid builds | 8 paid builds | 10 paid builds or 10 occupied lots |

Every track pays the same rewards at a given tier, regardless of which stat
it's tracking:

| Tier | Reward |
| --- | --- |
| Bronze | 500 cash |
| Silver | 1,250 cash |
| Gold | 2,500 cash + 5 shards |
| Platinum | 5,000 cash + 20 shards |

Sweeping every tier of all twelve tracks pays 111,000 cash and 300 shards in
total, spread across however long it takes to hit platinum on all of them —
achievement shards, like quest and chest shards, are never subject to
`/sell`'s daily cap. A tier becomes claimable the moment your lifetime total
crosses its threshold, whether or not you've opened `/achievements` since;
the page shows a medal for every tier you've already claimed and a progress
bar toward the next one you haven't. **Claim all** pays every claimable tier
across every track when you click, including tiers earned since opening the
Hub or achievement board. A new UTC day keeps the button valid. A reset or
account deletion expires the old park's buttons.

## 18. The season track

Alongside the daily quest board there's a longer loop riding the same
30-day cycle that names each season (see The world, below): `/season` shows
your points, eight reward rungs and the season’s permanent collectible badge.

Seasons are numbered, not named, and the number never resets or moves
backwards. Every 30 days ticks the count up by one, forever, independent of
which of the three cosmetic flavours (Wet, Dry, Cold) happens to be showing
that month — two seasons that share a flavour can be years apart.

**The season already running when the bot launched is Season 0, not Season
1.** It's a deliberately short launch season — shorter than a full 30 days
— so don't be surprised if you see a Season 0 badge on an early player's
park card, or if the capstone feels tight during it. Season 1, and every
season after it, is a full 30 days for everyone.

### Earning a keeper badge

Once the keeper route opens, select **Keeper progress** on your season card to see your private checklist. Complete two different activities on any 18 UTC days within the season. Feed a hungry housed dinosaur, hatch an egg, claim a returning expedition, or collect paying park income. For feeding, the dinosaur must start below 100% fullness and the meal must increase it. You can mix activities across the day. Repeating an activity fills one checkbox. Missed days keep your progress.

The 18th keeper day and the existing 800-point route award the same badge, once per park and season. Cash, items and leaderboard positions still use ordinary season points. The current season keeps its original rules when the feature is installed.

### Where points come from

Points are earned from nine capped sources — things you're probably already
doing, each worth points only up to its own ceiling:

| Source | What raises it | Cap |
| --- | --- | --- |
| Campaign | Fighting a battle stage, win or lose — 1 point per 4 fights | 250 |
| Expeditions | Claiming a finished expedition — 5 points each | 250 |
| Hatchery | Hatching an egg — 3 points each | 225 |
| Gene Lab | Claiming a finished breeding pairing — 5 points each | 180 |
| Dino care | Feeding a dino — 1 point per 3 feeds | 120 |
| Sales | Selling a dino — 3 points each | 100 |
| Splicing | Splicing a trait — 15 points each | 90 |
| Commerce | First qualifying trade or gift (15 points) and first paid food or egg purchase (1 point) each UTC day, starting next full season | 60 |
| Park collections | First park collection that pays cash each UTC day — 1 point | 60 |

The source caps total 1,335. In a fresh 30-day season the daily collection
limit lowers the source ceiling to 1,305, or 1,275 without trades.
With an 800-point capstone you can clear
the whole track without maxing a single source — and no one source can carry
you there alone; even the two largest, Campaign and Expeditions, top out
under a third of the capstone on their own. **The cap on each source is what
makes that true.** Without one, the cheapest thing to repeat (feeding, which
costs almost nothing) would be the only source worth working, turning the
season into one chore instead of a reason to touch the rest of the game.
With a cap, every source saturates early and stops mattering, so reaching
the capstone means playing broadly rather than grinding one thing narrowly.

### The rungs

| Rung | Points | Reward |
| --- | --- | --- |
| 1 | 50 | 3,000 cash |
| 2 | 125 | 6,000 cash + 20 Royal Greens |
| 3 | 225 | 8,000 cash + 15 shards |
| 4 | 350 | 10,000 cash + 1 rare egg |
| 5 | 475 | 12,000 cash + 25 shards |
| 6 | 600 | 12,000 cash + 40 Prime Steak |
| 7 | 700 | 1 epic egg + 30 shards |
| 8 (capstone) | 800 | 9,000 cash + 40 shards |

A rung unlocks the moment your points cross it and stays claimable for the
rest of the season. `/season`'s **Claim** button pays every unlocked rung
you haven't claimed yet, all at once — nothing is paid out until you press
it. Over a full season the ladder pays 60,000 cash and 110 shards in total.

**Unclaimed rungs forfeit when the season rolls over — the badge does not.**
Exactly like an unclaimed daily quest board, any rung you unlocked but never
claimed expires at rollover. `/season` shows the countdown. If Daily is paused,
open your private `/hub` to claim unlocked rewards before the same deadline.
Your season points and badge progress stay where they were until Daily reopens.
Trades and other gameplay still count toward your lifetime totals.
During the final three days, eligible parks with care alerts enabled can receive
one reminder while a claim is available. It points to the command you can use.
`/park alerts state:off` mutes it along with escape and income-cap alerts.
Crossing the capstone works differently: the instant your points reach 800 you're awarded the
badge outright, whether or not you ever press Claim, and it's yours
permanently. Cash, shards, food and eggs all come back next season; the
badge does not, so it was never made to answer to the same deadline. The
Prestige tab of `/park view` shows how many badges you've earned and the
most recent one, once you have at least one.

### The veteran head start

Checking `/world` or `/top`, joining or leaving server rankings, and using
`/settings` or `/admin` won't start your daily quests or use your one-time
season head start. These actions still change the selected settings,
listing or target park when requested.

The very first season you ever play — not necessarily calendar Season 1,
whichever one your account first has a row for — starts with a head start
added to your points before you've done anything that season: the number of
species you've discovered, plus your battle stars, plus your best-ever park
rating divided by 25, capped at 200 in total. A brand new account computes to
roughly zero; a long-time player can walk in already past the second rung,
just short of the third. It's paid once, frozen at that moment, and never
recalculated — a veteran's
head start doesn't grow as later seasons pass, and it isn't paid again.

### Pacing

In the season balance model, a player who collects daily and plays the
modeled mix of activities reaches 408 points in ten days and the 800-point
capstone on day 22 of 30. With the same schedule and no Gene Lab, the
capstone takes 29 days. Both projections assume zero Commerce points.

Dino care, Sales, Splicing, Commerce, and Park collections can contribute
up to 400 points together over a fresh season. Shopping on all 30 days earns 30 of the 60 possible Commerce
points. Completed trades can fill the rest. Collecting every day of a new season earns 30 collection points. Extra collections still pay cash and count toward collection quests.

## 19. The world

Every day, the whole game shares one randomly-rolled world event and one of
three cosmetic seasons. Both are derived fresh from the current UTC date —
nothing is stored — so every player everywhere sees the exact same event
and season on any given day. `/world` shows today's event and its effects,
the current season, when the event turns over, and tomorrow's event by
name only.

### Events

Nine events exist, and one is drawn each UTC day from a weighted pool.
**Clear Skies** carries weight 4 against the other eight events at weight 1
each (12 total), so it comes up roughly **one day in three** — an event
every single day would stop feeling like an event.

| Event | Effect |
| --- | --- |
| Clear Skies | Nothing — a calm, fully neutral day |
| Amber Storm | Expeditions finish 25% sooner; expedition fees are doubled |
| Fossil Rush | Expeditions pay 50% more cash; expedition eggs come back one rarity step worse |
| Heat Wave | Park income +20%; feeding costs 30% more food |
| Cold Snap | Feeding costs 25% less food; park income −10% |
| Bumper Harvest | Food costs 40% less; eggs cost 25% more |
| Market Panic | Eggs cost 30% less; selling a dino pays 20% less cash |
| Blood Moon | Every battle stage costs 1 less energy (minimum 1); battle XP ×1.5; enemies have 15% more HP |
| Migration Season | Wild hatches roll far better trait odds (see Wild hatch odds, above); breeding takes 25% longer |

Enemies are tougher on a Blood Moon, but never unwinnable: a squad with the
right traits can still clear any boss in the campaign.

Between them, events can move egg price, food price, sell cash, feed cost,
park income, expedition time/fee/cash/egg-rarity odds, battle stage energy
cost, battle XP, enemy HP, wild hatch trait odds, and breeding time — and
nothing else. **An event never touches your park rating or any
rating-gated unlock** — lot slots, expedition site unlocks, the shop's
rarity ceiling, Mythic purchases, the battle campaign's chapter gates, and
the trading minimum all still work exactly as described elsewhere in this
guide, event or no event.

Income is the one effect that's paid over time rather than read once: if
the income you're about to collect spans more than one UTC day, each day's
slice is paid at **that day's own event rate**, measured at the instant
that slice began — never at the instant you press Collect. Waiting for a
better multiplier before collecting does not retroactively improve what
earlier days already earned; it can only affect the rate applied to time
that hasn't happened yet.

### Seasons

Alongside the daily event, the calendar also cycles through three cosmetic
seasons — Wet, Dry, Cold — 30 days each, in that fixed order, repeating
indefinitely. `/world` names the current season and which day of the 30
you're on, and the park map's ground art re-tints to match. **A season still
carries no gameplay modifier of any kind** — it never interacts with the
day's event, your income, prices, or anything else in this guide. What
changed is that the cycle is no longer purely decorative: these same 30-day
boundaries also drive the season track's numbering and rollover (see The
season track, above) — but that's a rewards ladder layered on top of the
cycle, never a multiplier riding inside it.

### `/world`

Only you see the reply to `/world`. While World is active, servers that
turn on daily world news and set a notification channel can receive a
public bulletin there.

`/world` shows today's event by name with its blurb and effects in plain
language, the current season and day, a countdown to when the event turns
over (UTC midnight), and tomorrow's event — by name only, so you know
what's coming without the game handing you its exact numbers early.

## 20. Duels

Duels are free. They cost no energy and pay no cash, shards, food or battle XP.
Only accepted live challenges change ratings and competitive records.

### The two formats

`/duel ghost opponent:<player>` lets you practice against a snapshot of
another squad. Only you see the result. Your dinos keep their nicknames.
The opposing squad shows species and levels, and the highlights use species
names for those dinos. The other player can be offline and receives no
notification. Practice never adds a win, loss or draw. Earlier ranked ghost
results and ratings stay in place.

`/duel challenge opponent:<player>` posts a card they can **Accept** or
**Decline**. A challenge expires after 15 minutes or when the bot owner
resets or fast-forwards either park. You can send a fresh challenge right
away. Acceptance uses both players’ current squads and ratings.

The first valid response saved for a card counts, even after a restart.
Declining closes that invitation. If a result fails to appear, check
`/duel record` before issuing a new challenge.

### Which dinos fight

By default, your top three by battle level, escaped dinos excluded. Set your
own with `/duel squad dino1: … dino2: … dino3: …`, or clear it back to
automatic by running `/duel squad` with no options. If a dino in your set
squad is sold, traded away or escapes, it is simply skipped; you do not have
to fix anything.

Both sides field their squads by the same rule, so nobody gets to counter-pick.
Traits apply on both sides, exactly as they do in campaign battles.

### Rating

Everyone starts at 1000. A ranked duel is zero-sum: whatever the winner gains, the
loser loses, and a draw moves both toward each other. Beating someone rated
far below you is worth very little; losing to them costs a lot. There is no
floor and no reset.

`/duel record` privately shows your rating, win-loss-draw totals and recent
opponents. When you check another player, only their rating and totals appear.
Ranked challenges and their results remain public. Invitations and accepted
match results identify both players without pinging them. A decline names
only the player who declined. Squads show species and levels, and combat
highlights use species names so nicknames stay private.

In a server, `/top metric:duels`
shows the server board by default. Choose the global scope for worldwide
rankings. Ratings cluster tightly at 1000 until people actually duel, and
there is no tiebreak rule for equal values.

### Pacing

Wait six hours after a practice match or after an opponent accepts your live
challenge before practicing against that opponent again. Your match does
not start a cooldown for them. Practice never blocks a live challenge.

Posting a challenge alone starts no cooldown. Use one challenge at a time
per opponent. Post a fresh challenge after the match to play again.

## 21. Park guests

Attendance measures how many visitors your park draws — a fifth
progression axis alongside cash, rating, legacy standing and the season
track. It's read fresh every time it's shown, from the dinos assigned
right now, the attractions you've built and your Visitor Center's level.
Nothing about it is banked or integrated over time the way income is;
there's no button that pays it out, and nothing sweeps in the background
to keep it current — it's simply recalculated whenever it's displayed.

### How it's calculated

Attendance combines three terms into a figure quoted on a scale of 1,000 —
though the true ceiling with every term maxed is 1,920, not 1,000; see
below for why.

| Term | What raises it | Caps at |
| --- | --- | --- |
| Variety | Distinct species currently assigned to a paddock and not escaped | 40 species |
| Attractions | The combined draw of every attraction you've built, across every level | 210 draw (+60% to attendance) |
| Visitor Center | The facility's level | +20% at level 5 |

Only dinos currently assigned to a paddock and not escaped count toward the
variety term — the exact same rule park rating's comfort component uses.
Owning a species with nowhere to put it, or leaving a dino to wander off,
doesn't help.

The 40-species target is frozen: it will never grow to track the full
52-species roster as new species ship, the same guarantee park rating's
collection target already makes. A moving target would retroactively make
every threshold and attraction rung already priced against it cheaper the
day a new species launches — freezing it means a new species only ever
opens another path to the same target. A park built for variety can reach
it comfortably (six level-4 paddocks alone hold 48 dinos); a park built
purely for cash cannot, since every Legendary and Mythic species is a
carnivore, capping a cash-maximal collection at 5 distinct species held.
The richest park by cash is deliberately not the best park by attendance.

The attraction total (210) is frozen for the same reason: it's the sum of
every attraction kind's own draw at its top level, so building the whole
catalog saturates this term exactly, and only a future attraction kind can
move that target — never new content by accident.

Because 1,920, not 1,000, is the real ceiling, `/guests view` and your park
card both quote attendance against 1,920 — so a number that reads as "past
1,000" isn't a display bug, it just means you've moved past what the bare
scale figure alone would suggest.

### Attractions

`/guests build attraction:<kind>` builds a new attraction, or upgrades one
you already own to its next level. Review the private quote, then confirm
the level and price. Dismiss the quote to keep your cash. If a reply
goes missing, check the level with `/guests view`. Each level requires
its own confirmation. Every attraction is priced entirely in
cash and pays no currency of its own. Each of the six kinds unlocks at its
own attendance high-water threshold, can be built once, and upgrades
through two further levels from there:

| Attraction | Unlocks at | Draw (Lv 1 / 2 / 3) | Cost to build | Cost to max |
| --- | --- | --- | --- | --- |
| Picnic Lawn | 0 | 6 / 12 / 20 | 250,000 | 3,000,000 |
| Gift Shop | 150 | 8 / 16 / 26 | 500,000 | 6,000,000 |
| Viewing Platform | 300 | 10 / 20 / 32 | 1,000,000 | 12,000,000 |
| Amber Carousel | 500 | 12 / 24 / 38 | 1,500,000 | 18,000,000 |
| Sky Gondola | 700 | 14 / 28 / 44 | 2,000,000 | 24,000,000 |
| Grand Atrium | 900 | 16 / 32 / 50 | 2,500,000 | 30,000,000 |

The whole catalog costs 93,000,000 cash in total — well past a starter
park's build-out (roughly 4.3M) and under the landmark ladder's
315,000,000. Attractions unlock on your attendance **high-water**, the
same way lot slots unlock on your best-ever rating: once a rung becomes
available, it stays available even if your live attendance later drops —
a sold or escaped dino, say.

Because attendance unlocks attractions, attractions raise attendance, and
attractions cost cash but pay none back, the loop can never feed itself:
what bounds it is the finite catalog and your cash on hand, not a tuned
cap on any single number.

### Milestones

Crossing an attendance high-water threshold unlocks a one-time reward,
claimed explicitly with `/guests claim` — the same discipline the season
track's rungs use: nothing pays out on its own, and nothing is paid twice.

| Milestone | Attendance | Reward |
| --- | --- | --- |
| Opening Day | 200 | 250,000 cash + 20 Ferns |
| Word of Mouth | 400 | 750,000 cash + 1 rare egg |
| Regional Draw | 700 | 2,000,000 cash + 15 shards |
| Marquee Park | 1,000 | 5,000,000 cash + 1 epic egg |
| Destination | 1,400 | 12,000,000 cash + 25 shards |
| World Renowned | 1,800 | 25,000,000 cash + 40 shards + 1 legendary egg |

Each milestone pays out exactly once, permanently — once claimed, it can
never be re-earned, even if your live attendance later drops back below
its threshold. All six combined pay 80 shards in total, comfortably under
the season track's own 110-shard ceiling, so this ladder never becomes the
cheapest way to shards in the game.

### On your park card and the leaderboard

The Prestige tab of `/park view` shows your attendance alongside your other
prestige fields. Attendance also appears in its leaderboard.
`/top metric:attendance` ranks every player by it: the first leaderboard a
wide, varied collection can win outright and a narrow, cash-maximal one
cannot.

Once you've built at least one attraction, it appears as an extra tile on
your `/park view` map, drawn after your lots and your landmark (if you
have one), the same way the landmark tile is.

### What doesn't move it

Attendance never reads hunger, comfort, the day's world event, the season,
or your landmark tier — none of those can move it, on purpose. It's a
gate, and a gate whose threshold moved with the clock, the calendar, or a
deliberately powerless cosmetic ladder would have no stable line to cross.

Your own park card settles due escapes before calculating attendance. Visiting a showcase leaves care and attendance alone.
`/guests view`, `/guests claim` and `/top` do not settle first, so a dino
that's due to escape but hasn't been stamped yet can still count toward
your variety term on those three screens for a little longer — the next
command that settles your park closes
the gap. Likewise, a dino held in an active trade or an unclaimed breeding
pairing still counts toward attendance, the same way it can still fight in
battle — it hasn't actually left your park yet.
