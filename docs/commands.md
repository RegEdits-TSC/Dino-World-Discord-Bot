# Command Reference

![Dino World](../assets/images/banners/eggs_incubator.webp)

Every slash command Dino World registers. Options marked **autocomplete** suggest
valid values as you type — start typing and pick from the list rather than
looking an id up by hand.

New here? The [gameplay guide](gameplay.md) explains the systems these commands
drive, and `/help` walks you through your first ten minutes in Discord.

## Account privacy

Your park follows your Discord account across servers. The game can store your Discord ID and display name alongside your park name, motto, dinosaur nicknames, inventory, trades and battle history. Server-specific records include sharing and leaderboard choices. Keep personal details out of names and mottos that other players might see.

Run `/account delete` for a private review. Choose **Permanently delete my account** within five minutes to erase your active game data across all servers. **Keep my park** cancels. Opening a second request replaces the first. Other players keep their own assets, balances and duel results. Your identity and shared trade terms are removed from those game records. You can start fresh with any command that normally opens a park. If a request expires during a reset or deletion, run the command again. You still need to open `/hub` before your first food purchase.

Deleting your account leaves earlier Discord messages in place. A reminder the bot already sent may still arrive after you confirm deletion. Older backups and logs may retain information separately. See [account deletion and restores](ops.md#account-deletion-and-restores).

A park reset keeps a private history of owner adjustments for up to 30 days. Permanent account deletion removes this history from the active game. It contains the affected park, owner role, time, action and changes. Reset records group items by category. This history excludes names, operator IDs and notes.

## 🏞️ Park and building

New roster replies and confirmations for changing a name, motto or featured dinosaur are private. Earlier public messages remain visible. Names and other choices can still appear in your shared showcase or during public play.

| Command | What it does | Notes |
| --- | --- | --- |
| `/park showcase` | Post your showcase publicly in this channel | First choose **Share my park here** in `/park tour`. Posting sends a snapshot. Stopping sharing closes future visits. |
| `/park tour [action]` | Browse this server’s tour privately | Choose **Share my park here** to list your rated park, or **Stop sharing here** to remove it. Each server has its own opt-in. Leaving closes future visits there. Share again if you rejoin. Earlier channel posts stay visible. When commands are registered globally, **Stop sharing in all servers** is also available in bot DMs. |
| `/park view` | Your private park dashboard, across four tabs — Park, Animals, Lots, Prestige | Tab buttons switch the same message in place (nothing new gets posted); the tab you're on shows as a disabled button. The Park tab opens by default and renders a map of your lots, falling back to a text-only embed if the map can't render. The Lots tab offers **Build…**/**Upgrade…** dropdowns, priced per option, behind a confirm — see `/build`/`/upgrade` below. Add `user:` to open a private showcase if the player shares in this server. Visitors see the grounds, motto, rating and featured dinosaur. |
| `/park rename` | Rename your park | Up to 60 characters |
| `/park alerts` | Turn proactive park alerts on or off | DM-only warnings before a dino escapes, when park income caps and before the season ends. On by default; also turned off by the 🔕 Mute button on an alert itself |
| `/park claim-paddock` | Claim the matching paddock saved at your first hatch | Free. Requires an open lot. Repeat claims cannot spend cash. |
| `/park landmark` | Browse and buy your park’s six cosmetic landmark tiers privately | The Build button buys the displayed tier at the displayed price. Reopen the command if an older card expires. Your shared park map still shows the monument. Also available on the Prestige tab |
| `/park motto` | The line visitors see on the Park tab of your park card | Up to 80 characters. Leave the option blank to clear it |
| `/park feature` | Feature one dinosaur on your Animals tab and shared showcase | Autocomplete: dino. Shows its name and art to anyone visiting. Leave the option blank to clear it. An escaped dino is still a valid choice |
| `/build` | Privately review the building and price before you confirm | Also available in the Lots tab. The final slot offers your saved free paddock as an alternative. After a paddock build, choose **Assign a dino**. At ten occupied lots, use this command to preview replacing an empty paddock with a missing facility. |
| `/upgrade` | Privately review a lot’s next level and price before you confirm | Pick a lot with autocomplete or the Lots tab. Request a fresh quote if the park, level or price changes. |
| `/decorate` | Add decor to a paddock | Choose the lot first to see the cost and rating limit. A private receipt shows the item, paddock, cost and live rating change. Up to five kinds per paddock count. Duplicates cost nothing and are skipped. Extra kinds can still improve habitat fit |
| `/dino list` | List every dino you own, with nickname and trait line | Paginated, 10 per page |
| `/dino assign` | Put a dino in a paddock and see a private receipt with the animal and destination | Autocomplete: dino, lot. The hatch reveal and `/build` offer this as a button instead. This command is still how you MOVE a dino that already has a paddock, and the only way to put a dino in a paddock that halves its comfort — it asks you to confirm privately first. Only the latest warning for that animal works, for up to ten minutes |
| `/dino unassign` | Move a dinosaur into storage and see a private receipt | Autocomplete: dino. Hunger pauses in storage |
| `/dino rename` | Give a dino a nickname | Autocomplete: dino. Up to 32 characters; leave the nickname blank to clear it |

If expeditions, hatching or breeding is paused, you can check its status in your private Hub if the Hub is enabled. Work already started keeps its finish time. Your result stays saved until the feature reopens, and its reminders stop during the pause.

World events still affect gameplay while `/world` and its bulletin are paused. The expedition site picker shows the current price, trip time and any reward changes. Select a site there to accept those terms. The food picker shows how many units a meal costs.

## 🥚 Eggs and hatching

When a server has a reminder channel, an egg-ready post can show your egg's rarity and ID. Hatching there reveals the dinosaur publicly. Use the private Hub to crack it privately. This does not remove a reminder already posted.

| Command | What it does | Notes |
| --- | --- | --- |
| `/eggs` | Private egg inventory and incubator status | 10 per page. **Hatch receipts** appears when you have a hatch from the past 30 days. Open it to see which egg became which dinosaur. **Older** and **Newer** move between receipts. Resetting or deleting your park clears them. |
| `/incubate` | Start incubating an egg and see its ready time privately | Autocomplete: egg. When the hatchery is enabled, egg receipts normally include an **🥚 Incubate** button. You can also use `/incubate` directly |
| `/hatch` | Hatch an egg that has finished incubating | Autocomplete: egg. In a server, `/hatch` and its reveal are public. Crack from the Hub for a private reveal. The button reveals the species, and the reveal offers to put the new dino straight into a paddock: a single matching paddock with room becomes an **Assign** button, several become a dropdown, and none becomes **🏗️ Build a paddock**. Wrong-habitat paddocks are never offered here — `/dino assign` is the only way to make that trade |
| `/mythic` | Trade shards for a Mythic egg | Needs 8.0★ best-ever rating. Confirm privately to buy once, then use **🥚 Incubate**. After a park reset or account deletion, open a fresh quote |

## 🍖 Care

| Command | What it does | Notes |
| --- | --- | --- |
| `/feed one` | Feed a single dino privately | Search by nickname, species or ID. Regular meals start at 95% fullness or lower. Choose a matching premium food for an earlier top-up without feeding credit |
| `/feed all` | Privately feed housed dinosaurs at 95% fullness or lower, hungriest first | Open your park first. Choose `include_stored` to review the extra cost and confirm. Only you see any shortages. |
| `/rescue` | Choose escaped dinosaurs privately, review their total fee and confirm once | With `dino`, check the dinosaur and fee, then choose **Confirm rescue** or **Cancel**. The private receipt carries a **🍖 Feed it** button — a recaptured dino comes back hungry. Feeding spends food rather than cash, so that button takes effect on the first click, the same as **Feed all** on `/park view` |

## 🧬 Gene Lab

| Command | What it does | Notes |
| --- | --- | --- |
| `/breed start` | Pair two dinos in the Gene Lab | Autocomplete: parent-a, parent-b. Both parents must be housed and match in rarity and diet. Each private preview shows the fee and time and can start one pairing. |
| `/breed status` | Check your pairings in progress | Privately shows each pairing's remaining time or readiness |
| `/breed claim` | Claim the oldest finished pairing | Privately reveals the egg's rarity and inherited traits, and carries an **🥚 Incubate** button for it; reports how many more pairings are still waiting if you have several ready at once |
| `/splice` | Re-roll one trait slot on a dino | Private preview and result. Each confirmation costs 15 shards once. Use **View receipt** for the original roll. A fresh roll can replace a trait with a worse one. |

## 🗺️ Expeditions

A return reminder can name the dig site and mention you in the server's configured channel. Your loot receipt remains private.

| Command | What it does | Notes |
| --- | --- | --- |
| `/expedition start` | Privately send a dig crew out to a site | Autocomplete: site. One charge per order. Confirm privately if your park needs verification. A later saved UTC date delays new trips only. Also offered as a **🧭 Dig again** button on the `/expedition claim` reply, which privately quotes the fee and departure rewards before charging. Starting a trip or resetting the park expires other pending confirmations |
| `/expedition status` | Privately check how long your active expedition has left | Checking status never opens a park or draws quests |
| `/expedition claim` | Collect the rewards from a returned expedition | Your receipt is private even when you claim from a channel reminder. It shows the cash multiplier and egg rarity shift used for that trip, and normally offers **🧭 Dig again** and, if the hatchery is enabled, **🥚 Incubate**. If a claim returns a plain-text receipt, the loot is yours. A repeated slash claim cannot collect a later trip. If the command is out of date, run it again for the ready trip. You can start another dig, or check `/eggs` if the hatchery is enabled. Dig again quotes today's fee and asks you to confirm before it charges |

## ⚔️ Battles

| Command | What it does | Notes |
| --- | --- | --- |
| `/battle chapters` | Privately browse the campaign, your stars, and your energy | Prev/Next buttons |
| `/battle fight` | Privately fight with one to three dinos from your existing park | Autocomplete for stage, dino1, dino2, dino3. Costs energy. Only the latest result per stage can start one rematch with that squad. Confirm a higher cost before spending. |

## 🛒 Shop and selling

| Command | What it does | Notes |
| --- | --- | --- |
| `/shop view` | Privately browse today's offers without starting a park | The egg set is stable below a 4.0★ best-ever rating — the Daily Deal is what actually changes day to day |
| `/shop egg` | Buy an egg and get a private receipt | Choose an offered rarity. Confirm the private price if the park needs verification or all slots are occupied. A fresh order with a verified park and a free slot buys immediately. **🥚 Buy another** opens a separate quote. |
| `/shop food` | Buy food in one step and get a private receipt | Open your park with `/hub` first. If the Hub is off, new and reset parks must wait for the bot operator to enable it. Each new command places an order |
| `/shop receipt` | Privately check your latest food purchase | Shows item, quantity, original charge and purchase time without starting quests or a season |
| `/sell` | Sell a dino for cash and shards | Choose a dinosaur and confirm the private quote. If the park clock is behind your saved date, nothing is sold. Reopen `/sell` once the clock catches up. |

## 🤝 Trading

| Command | What it does | Notes |
| --- | --- | --- |
| `/trade availability` | Choose what players across servers may request | Search your items. Set food units or list a dinosaur or egg with 1. Use 0 to withdraw. |
| `/trade offer` | Privately offer a trade to another player | Give or request at least one asset. Gifts are welcome. The recipient can receive one new-offer DM per rolling 24 hours. They can find pending offers in their private trade list. Autocomplete on all six give/want fields |
| `/trade list` | Your private list of pending trades, incoming and outgoing | Paginated, 10 per page. While trading is paused, use `/hub` to cancel or decline an open offer |
| `/trade accept` | Accept a trade offered to you | Autocomplete: id. Transferred dinosaurs lose their nicknames and keep their traits and battle XP |
| `/trade decline` | Decline a trade offered to you | Autocomplete: id |
| `/trade cancel` | Withdraw a trade you sent | Autocomplete: id |

## 📅 Daily loop

| Command | What it does | Notes |
| --- | --- | --- |
| `/daily` | Your private daily quest board, streak, and Claim button | Offers up to three quests on a fixed daily board. Open an empty or fully paused board to protect an active streak. During a Daily pause, claim previously completed quests in your private `/hub`. Unfinished progress resumes if Daily reopens that day. Unclaimed quests expire at UTC midnight. Claim works only on the original board. If a button has expired, reopen `/daily` |
| `/achievements` | Private lifetime tracks. Claim all pays every tier ready when you click | Paginated, 10 per page |

## 🎖️ Season track

| Command | What it does | Notes |
| --- | --- | --- |
| `/season` | Your private season track — points from nine capped sources, eight reward rungs, and a Claim button | Crossing the 800-point capstone earns a permanent badge, shown on the Prestige tab of `/park view`, whether or not you've claimed a rung. During a Daily pause you can claim unlocked rewards from an enabled private `/hub`. Unclaimed rungs forfeit when the season rolls over |

## 🌍 World

| Command | What it does | Notes |
| --- | --- | --- |
| `/world` | Privately check today's event, season and effects | Also names tomorrow's event. Scheduled server bulletins stay public. |

## 📖 Dex

| Command | What it does | Notes |
| --- | --- | --- |
| `/dex list` | Browse species and your discovery progress privately | Filter by rarity, diet or archetype, or choose a page. Older public buttons continue in private. |
| `/dex view` | Privately check species details and your first ownership date | Type a species name to search. |

## ⚔️ Duels

| Command | What it does | Notes |
| --- | --- | --- |
| `/duel ghost` | Practice against a snapshot of another squad | Only you see the result. Opposing dinos show species and level. No defender alert, rewards, rating or record changes. Wait 6 hours after a practice match or after that opponent accepts your live challenge before practicing against them again. |
| `/duel challenge` | Post a ranked live challenge with Accept / Decline | Expires after 15 minutes or when the bot owner resets or fast-forwards either park. The first saved response counts. Acceptance resolves the current squads and updates both records and ratings. Public cards identify players without pings and show species and levels only for dinos. |
| `/duel squad` | Pick the dinos you field in duels | Up to 3. Run with no options to go back to your top three by level |
| `/duel record` | Privately check your rating, win-loss-draw totals and recent opponents | Add `player:` to privately check another player’s rating and totals. Only you see your recent opponents here |

## 🎡 Park guests

| Command | What it does | Notes |
| --- | --- | --- |
| `/guests view` | Privately check your attendance, its three terms (species variety, attraction draw, Visitor Center level), the attractions you own, and any milestone ready to claim | Attendance is derived fresh every time, never stored. Also reachable from the Prestige tab of `/park view` |
| `/guests build` | Build a new attraction, or upgrade one you already own to its next level | Review the attraction, target level and cash price privately. Confirm to pay once. Each of six kinds unlocks at its own attendance high-water threshold |
| `/guests claim` | Privately check and claim milestones earned from your best attendance | Each milestone pays once per park. Results are private even when you click an older public button. If a button expires, reopen `/guests claim` for any outstanding cash, food, shards or eggs. |

## 🏆 Progress

Checking `/world` and `/top` or changing your leaderboard listing leaves
your quests and season untouched. Server settings and admin tools also
skip automatic progress for the operator. An admin action still applies
to its chosen park, even when it's your own.

| Command | What it does | Notes |
| --- | --- | --- |
| `/hub` | What to do right now — everything ready to claim, everything that needs you, what's still cooking, and what you're working toward, on one ephemeral card | Rows you can act on get a button where one exists (crack an egg, claim a dig, feed a hungry paddock, and more). They share a single row of buttons, so when more rows compete than fit, the ones you stand to lose something by ignoring come first; some rows are a heads-up with no button at all, and point at the command instead. When a feature is paused, the Hub keeps your park status visible. Earnings, achievement tiers and attendance milestones that cannot be claimed move to **Waiting on**. Use 🔄 Refresh to update the card. While Daily is paused, opening or refreshing your private Hub protects an active quest streak for that UTC day. After claiming a dig or cracking an egg here, **Back to Hub** shows your remaining actions in the same private message. Also reachable via a **🧭 What now?** button on your park card and on park alert DMs |
| `/top` | Leaderboards by rating, cash, collection, legacy standing, battle stars, duel rating, season points, or attendance | In a server, choose **Join server rankings** to list your park or **Leave server rankings** to withdraw from future boards there. Leaving Discord hides your park from future rankings in that server. If you return, click Join again. Players who joined before migration 0026 also need to click Join again in each server. Global scope shows parks across the game. Up to five **Visit** buttons open ranked parks |
| `/help` | How to play, across **thirteen** topics | Only you see the replies. Browse without starting daily quests or using your first-season bonus. Run `/help` for a first-ten-minutes walkthrough. `/help topic:park` includes your current map if you have a park. |

## ⚙️ Server settings and admin

| Command | What it does | Notes |
| --- | --- | --- |
| `/settings channel` | Set where the bot posts hatch, expedition, breeding, and world-bulletin notifications | **Manage Server by default.** Server admins can delegate `/settings` in Discord’s integration settings. Doesn't cover the three proactive park alerts (escape warning, income cap, season ending) — those are always a DM, toggled per-player with `/park alerts` |
| `/settings world-news` | Turn the daily world bulletin on or off for this server | **Manage Server by default.** Server admins can delegate `/settings` in Discord’s integration settings. Posts to the channel set by `/settings channel` — needs one configured to actually post |
| `/admin give` | Grant resources after the player opens their own park | Autocomplete: dino-species. **Bot owner only** |
| `/admin inspect` | Inspect a park privately. Choose **History** to view grants, reversals, clock changes and resets from the last 30 days. **Older** and **Newer** move between actions. **Hatch receipts** opens the same private hatch records the player sees in `/eggs`, when available. | **Bot owner only** |
| `/admin reminders user:<player> [page]` | Review activity reminder outcomes from the past 30 days, newest first | Ten per page. Private reply. **Bot owner only** |
| `/admin ledger` | Read a player's transaction ledger | Rows that moved nothing — every feed writes one alongside its food row — are hidden by default and the footer says how many; `show-all: true` lists them. Hiding is display only: `/admin reverse` still takes a hidden row's id. **Bot owner only** |
| `/admin reverse` | Reverse one ledger transaction | Review the player, row, signed balance change and remaining effects privately. Choose Confirm within five minutes or Cancel. Opening a new reversal preview replaces the previous one. Only that row is reversed. Eggs and dinosaurs stay with their current owners. A credit reversal takes resources back, including food for a food credit. Rows before a recorded reset are ineligible. An optional note is queued to the player only after confirmation succeeds. **Bot owner only** |
| `/admin reset` | Reset a player to a fresh start | **Bot owner only** |
| `/admin fast-forward` | After the player opens their own park, privately preview their pending trades, duel history and affected practice timer count, then confirm to advance the park clock and expire open ranked challenges. A preview expires after five minutes or when replaced. | **Bot owner only** |

**What a park reset changes.** `/admin reset` expires its open ranked challenges, cancels the park’s pending trades and frees reserved items. Other players keep their signed amounts, offer usage until the original deadline and duel results without the opponent’s identity. Shared trade terms are cleared. The reset park keeps its ledger and daily trade reward limits.
