# A keeper path to the season badge

The owner approved designing a way for a dedicated park keeper to earn the existing season badge. This proposal covers DW-097 and DW-098. The thresholds and reward rule below are awaiting approval for implementation.

## What players would see

> **Season badge · 13/18 keeper days**
>
> Today you fed a dinosaur. Hatch an egg, claim a returning expedition, or collect park income to finish today’s keeper day.

In a future 30-day season, the same badge can be earned at 800 ordinary points or by completing **18 keeper days**. On each UTC day, any two different activities in this table qualify. Days may be scattered across the season. Progress survives a missed day.

| Activity | What counts |
|---|---|
| Feed | A meal spent on a housed dinosaur whose fullness was below 100% and actually increased. One Feed All can supply this activity once. |
| Hatch | The player successfully hatches an egg and receives the dinosaur. |
| Explore | The player successfully claims a returned expedition. |
| Collect | A voluntary park collection actually pays at least one cash. |

A player can care for an established herd through Feed and Collect, or hatch an egg and claim a returning expedition without buying food. Completing the same activity repeatedly supplies one mark. Buying food, moving dinosaurs, stored-only meals, rescues, timer notifications and zero payouts earn none. Progress is shared across all servers for that park.

The existing `/season` card is public in a server. Add an owner-bound **Keeper progress** button that opens an ephemeral reply showing which activities counted today and how many more are needed. Keep daily activity details off the public card. Recheck the owner, season and park when opening details from an old card. Use the existing badge on the park card and the existing points on leaderboards. The keeper route adds no cash, food, shards, eggs, bonus points or extra badge. Ordinary season points still unlock each of the eight reward rungs. A player qualifying on both routes gets the one badge for that season. No new prompt, ping or daily claim is needed.

## Why 18 days

The simulation used the combined roadmap revision `b005a438e0ebaf6db838613e368bc947971806f3`. The rehearsal includes the [first-hatch paddock](https://github.com/RegEdits-TSC/Dino-World-Discord-Bot/pull/104), [daily shopping and collection credit](https://github.com/RegEdits-TSC/Dino-World-Discord-Bot/pull/108), [expedition departure rewards](https://github.com/RegEdits-TSC/Dino-World-Discord-Bot/pull/109) and [housed Feed All](https://github.com/RegEdits-TSC/Dino-World-Discord-Bot/pull/114). The tester evaluated candidate rules from the successful actions of real game services on disposable SQLite parks. No keeper code or live player data was used.

| Fresh park, one visit per active day | Parks | Visits | Days with two activities | 18-day badge | 20-day badge |
|---|---:|---:|---:|---|---|
| Daily from day 1 | 28 | 30 | 27–28 | 28/28, days 20–21 | 28/28, days 22–23 |
| Weekdays from the start | 28 | 20–22 | 18–20 | 28/28, days 26–29 | 16/28, all on day 30 |
| Daily from day 16 | 28 | 15 | 12–13 | 0/28 | 0/28 |

These are deterministic schedules, not estimates of retention or completion rates. A requirement of 20 **paid collection** days plus 20 combined hatches and expedition claims missed all 28 weekday parks. They had 35–41 results but could only collect on 17–19 days while bringing the first dinosaur home. The proposed rule lets that early park work count. A mature, well-stocked park can qualify as early as day 18. Under the existing moderate-profile model, the 800-point badge arrives on day 22. The keeper option can therefore move a mixed player’s badge earlier too. A player joining with fewer than 18 days left can still use the ordinary 800-point route.

**Fixture recipe.** Cross absolute season indices 700–706 with Mulberry32 seeds 1–4 for each schedule. Start at UTC noon on the first visit with the normal opening wallet and pantry. Enable park, daily, shop, care, hatchery and expeditions. At each visit open or roll the season, settle escapes, collect, claim a ready Coastal Dig and hatch a ready egg. House the first hatch in its matching free paddock. Rescue it if affordable, buy missing basic food when affordable, and use housed Feed All. Incubate the oldest waiting egg if a slot is free and start another Coastal Dig if affordable. Subsequent hatches stay in storage. Count a distinct successful activity from that visit’s stat changes. The fixture’s only fed dinosaur is housed. Exclude quest payouts, season claims, admin grants, trading and battles. Real players may choose longer digs, start later, lack food, or visit less often.

**Economic counterfactual.** A separate established-park model feeds ten dinosaurs, hatches two eggs, averages 1.5 claimed expeditions, and shops and collects once per active day. With zero head start it earns 565 ordinary points in 30 days. Adding eight points per keeper day would bring it to 805 and unlock an additional $21,000, 70 shards, 40 Prime Steak and an Epic egg. The badge-only route keeps that model at 565 points. It can change how people play, but its direct additional payout is zero.

## Implementation and release gates

1. Base the change on the combined daily, income and care work. Use a fixed future **absolute season index**, selected before rollout. Choose a later unopened season if the release misses its boundary. A restart, late deployment or late first login must never enable the route halfway through a season. Keep old badge stamps, ordinary points, reward claims and season numbering intact.
2. Use constant-size private state on the existing park-season row. Store completed keeper days, the latest UTC day and its four activity flags. Proposed additive columns start empty. Record a day only on the transition from one distinct activity to two. Reject older day keys within the season. Also reject keeper progress and badge stamps from either award route for an older season once that park has any newer season row. A day marker on the older row alone cannot detect that rollback. Initialize the season before advancing its counters. Disable keeper accrual when the daily module is off. A disabled activity must never generate its mark through a stale control.
3. Record only committed gameplay outcomes at the wallet, hatch, expedition and meal service paths. Share the writer transaction and its timestamp with the mark and badge stamp. A bulk meal makes at most one keeper update. A successful mark and badge must survive a lost Discord response or midnight before the reply. Preserve the existing one-time badge stamp when both routes qualify. Require `badgeAt IS NULL` in the update predicate itself for both routes. Report a first award only when exactly one row changes. The existing helper checks the timestamp before its update. A season view, park visit or leaderboard read must never award on someone’s behalf.
4. Keep the ordinary score calculation in `src/data/seasons.ts`. The existing badge stamp, views and claims live in `src/modules/daily/season.ts`, and the season card in `src/modules/daily/season-embeds.ts`. Hook committed actions in the park income, care, hatchery and expedition services. Reuse the UTC clock and existing paid collection rule. At each existing ordinary-point source, finalize the 800-point crossing after the last relevant stat write inside the earning transaction, using its captured time and actor. Cover campaign, sales, splicing, breeding, trading and shopping as well as keeper activities. A post-dispatch callback alone can run in the next season. Test a battle crossing 800 just before rollover with its Discord reply finishing afterward. The badge belongs to the earlier season at the battle time. The first eligible season must have a complete recording path before it starts. If rollback interrupts recording, address the missing interval before advertising progress as complete.
5. Test one action repeated, two different actions in either order, four in one day, same park in two guilds, two connections, duplicate interactions, failed transactions, missed days, month and season rollover, module toggles, and a backed-up clock. Include basic and premium meals, stored-only and mixed batches, failed or zero collections and admin grants. Verify a badge at 18 days below 800 points, 800 points below 18 days, and simultaneous qualification. Compare wallet, claims, points and leaderboard order with a control under identical actions. Use two connections to assert one successful stamp and retention of its first timestamp. Exercise day 29 of one season, day 1 of the next, then a clock rollback to day 30 of the earlier season. Include a case where newer stats would make the older row appear to cross 800. Its day count and badge must remain unchanged. Exercise the real `/season` command and button with two accounts, checking the public payload and ephemeral response. Check reset and account deletion clear the intended park state. Rehearse a populated migration with historical badges and unclaimed active rungs before release.

**Pilot question.** After release, can players explain how to earn a keeper day and why a badge can appear before the final payout? Check whether players feel free to miss a day. Use voluntary feedback; adding player telemetry requires its own decision.
