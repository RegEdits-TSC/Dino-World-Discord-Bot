import { SlashCommandBuilder, EmbedBuilder, MessageFlags, type AttachmentBuilder } from 'discord.js';
import type { Ctx } from '../../core/context.js';
import type { ModuleManifest } from '../../core/modules.js';
import { assetImage, attach } from '../../core/images.js';
import { withOwnerMap } from '../park/owner-map.js';
import { SPLICE_SHARD_COST } from '../../data/breeding.js';

// Art is a LAZY descriptor, never a built ImageRef: assetImage returns a fresh
// AttachmentBuilder per call and this map is module-level.
interface HelpTopic { title: string; body: string; art?: { kind: 'eggs' | 'sites' | 'banners'; name: string } }

const digPayment = 'Check the fee first. If your park is already verified, submitting can charge immediately. A private preview costs nothing. For a new park, you pay only when you select **Open park and dig**.';

function gettingStarted(modules: Ctx['config']['modules']): string {
  const steps: string[] = [];
  if (modules.expeditions) {
    const start = modules.hub
      ? 'Open `/hub` and preview Coastal Dig. Check the fee before sending your crew.'
      : 'Choose Coastal Dig in `/expedition start`. ' + digPayment;
    steps.push(`**On your first visit** — ${start} The base trip takes 15 minutes. World events can change the fee and return time.`);
    steps.push('**When the crew returns** — Collect the egg with `/expedition claim`.');
  }
  if (modules.hatchery) steps.push('Use `/eggs` to find the egg ID, then `/incubate egg:<id>` to start its own hatch timer. When it is ready, use `/hatch egg:<id>`.');
  if (modules.park) steps.push('**After the hatch** — Check the dinosaur’s diet. New parks get a free matching Herbivore Paddock or Carnivore Paddock with their first hatch. If your lots are full, use `/park claim-paddock` when a slot opens. Use `/dino assign` to start earning park income.'
    + (modules.battles ? ' For later paddocks, wins in `/battle fight` help you save for `/build`.' : ''));
  if (modules.care) steps.push('Use `/feed all` to care for your dinosaurs.');
  if (modules.hub) steps.push('Open `/hub` to see what is ready next.');
  return steps.join('\n') || 'Open the Discord command picker to see which Dino World activities are available here.';
}

export const HELP_TOPICS: Record<string, HelpTopic> = {
  'getting-started': { title: '🦕 Getting started', art: { kind: 'banners', name: 'help' }, body: gettingStarted({ hub: true, expeditions: true, hatchery: true, park: true, care: true, battles: true }) },
  park: { title: '🏞️ Park', body: [
    '`/park view [user]` — private dashboard, park map and Collect button. Add `user` to privately view a showcase shared in this server.',
    '`/park claim-paddock` — claim a saved first-hatch paddock for free once a lot opens.',
    '`/park rename name:<text>` — rename your park.',
    '`/park motto [text]` — the line visitors see on your park card (up to 80 characters; leave blank to clear).',
    '`/park showcase` — post your shared showcase publicly in this channel.',
    '`/park tour [action]` — browse this server’s shared parks privately, share your showcase for visits here, or stop sharing. Leaving closes visits here. Share again if you rejoin.',
    '`/park feature [dino]` — pick one dino to display on your park card; leave blank to clear.',
    '`/park alerts state:on|off` — DM warnings before a dino escapes, when income caps, and before the season ends. On by default.',
    '`/park landmark` — privately buy the next cosmetic tier at the price shown. Shared maps show the monument.',
    '`/build kind:<lot>` — confirm the price privately. Your final slot offers any saved free paddock. At ten lots, choose a missing facility to preview replacing an empty paddock.',
    '`/upgrade lot:<id>` — privately confirm the next level and price.',
    '`/decorate lot:<id> item:<decor>` — matching biome decor lifts fit to 100%, then a 2nd/3rd distinct matching kind adds +5%/+10% to income and escape resistance (never rating).',
    'Income accrues while dinos are comfortable, up to your Visitor Center cap — collect often.',
    'Dinos in the wrong-diet paddock earn half comfort — the bot warns before you assign one.',
  ].join('\n') },
  eggs: { title: '🥚 Eggs', art: { kind: 'banners', name: 'eggs_incubator' }, body: [
    '`/eggs` — your eggs and incubator status.',
    '`/incubate egg:<id>` — start the timer (slots grow with the Hatchery Lab).',
    '`/hatch egg:<id>` — crack a ready egg and meet your dino.',
    'An egg you have offered in a trade is locked 🔒 — incubate and hatch are blocked until the trade resolves.',
    '`/mythic species:<name>` — spend 500 shards on a Mythic egg (needs 8★ rating).',
  ].join('\n') },
  expeditions: { title: '🧭 Expeditions', art: { kind: 'sites', name: 'coastal_dig-banner' }, body: [
    '`/expedition start site:<site>` — send a crew. Higher sites need higher rating. ' + digPayment,
    '`/expedition status` — check the timer.',
    '`/expedition claim` — collect the egg + cash + food.',
    'Sites: Coastal Dig (15m) → Amber Ridge (1h) → Frozen Cliffs (4h) → Volcano Core (8h) → Abyssal Trench (12h) → Containment Site (24h) → Founder\'s Park (48h).',
  ].join('\n') },
  shop: { title: '🏪 Shop', art: { kind: 'banners', name: 'shop_food_market' }, body: [
    '`/shop view` — today\'s eggs, food, decor, and the Daily Deal (the part that actually changes every day).',
    '`/shop egg rarity:<r>` — buy an egg currently on offer.',
    '`/shop food item:<food> units:<n>` — diet-matched food; carnivore food costs ~20% more.',
    '`/sell dino:<id>` — sell a dino for cash + shards (shards buy Mythics).',
    'A dino you have offered in a trade is locked 🔒 — /sell is blocked until the trade resolves.',
  ].join('\n') },
  care: { title: '🍖 Care', art: { kind: 'banners', name: 'care' }, body: [
    '`/feed one dino:<id> [food:<item>]` or `/feed all` — regular meals start at 95% fullness or lower. Choose premium food to top up sooner without care credit.',
    'Dinos only eat their diet: herbivores get Ferns/Fruit Basket/Royal Greens, carnivores get Fish/Goat/Prime Steak.',
    'Premium food overfills hunger (up to 150) so dinos stay fed longer.',
    'Hunger drains over 48h. Low comfort long enough → the dino escapes and stops earning.',
    'You get a DM 12h before a dino escapes, and a last call 1h out — `/park alerts state:off` to stop them.',
    '`/rescue dino:<id>` — recapture an escaped dino for a fee.',
  ].join('\n') },
  trading: { title: '🤝 Trading', art: { kind: 'banners', name: 'trading' }, body: [
    '`/trade offer user:<u> ...` — offer dinos/eggs/cash/food (item + qty) for theirs.',
    '`/trade list` — pending trades. `/trade accept|decline id:<id>` as recipient, `/trade cancel id:<id>` as sender.',
    'Offers expire after a while; offered items are locked until resolved.',
  ].join('\n') },
  ranks: { title: '🏆 Ranks', art: { kind: 'banners', name: 'leaderboards' }, body: [
    '`/top metric:<rating|cash|collection|legacy|stars|duels|season|attendance> [scope]` — server or global leaderboards. Choose Join server rankings on a server board to list your park there.',
    'Up to five Visit buttons sit under the board — click one to jump straight into that player\'s park.',
    'Rating grows with dinos, lots, and comfort; it gates expeditions, shop tiers, and Mythics.',
  ].join('\n') },
  battles: { title: '⚔️ Battles', art: { kind: 'banners', name: 'battles' }, body: [
    '`/battle chapters` — privately browse 7 chapters themed to the expedition sites, 5 stages each, the 5th a boss.',
    '`/battle fight stage:<stage> dino1:<id> [dino2] [dino3]` — open your park first with `/park view`, then send 1–3 dinos into a private fight. Press Skip to see the result. Only the latest result per stage can start one rematch with that squad. Discounts apply automatically. Confirm any higher cost first.',
    'Energy: every attempt costs ⚡ 1–3 by stage, win or lose. You hold up to 10 and regain 1 every 10 minutes.',
    'Squads: escaped dinos can\'t fight — rescue them first. Power comes from rarity, archetype (bruiser / tank / swift / support), and battle level: every fight pays battle XP, up to Lv.10.',
    'Stars: ★★★ win with no knockouts · ★★ win with ≤1 knockout or a fast finish · ★ any other win. Higher stars scale the cash/food payout; beating a stage for the first time also pays shards, once.',
    'Bosses: clear a chapter\'s boss for the first time to earn a high-rarity egg and open the next chapter — the last chapter opens on campaign stars instead; every earlier one also needs its expedition site\'s rating gate.',
  ].join('\n') },
  genelab: { title: '🧬 Gene Lab', art: { kind: 'banners', name: 'gene_lab' }, body: [
    'A dino holds up to 2 traits — small permanent boosts (or drawbacks) to income, hunger drain, feed cost, battle stats, battle XP, or breeding time. Never two traits from the same domain on one dino.',
    '`/build kind:gene_lab` — a facility like any other; one per park, and it upgrades for more breeding slots.',
    '`/breed start parent-a:<id> parent-b:<id>` — pair two dinos of the same rarity and diet, both in a paddock and well-fed. Shows cost and time, then confirm.',
    '`/breed status` — check your pairings; `/breed claim` — collect a finished one and reveal its egg.',
    'Bred eggs roll better trait odds than a wild hatch, and there\'s a small chance of a rarity upgrade (never past Legendary — breeding can never produce a Mythic).',
    'Each distinct parental trait enters the inheritance pool once. Two parents with Crowd-Pleaser have the same chance to pass it on as one, if their other traits are the same.',
    `\`/splice dino:<id> slot:<1|2>\` — spend ${SPLICE_SHARD_COST} shards to re-roll one trait slot. The replacement is random and can be worse than what you had.`,
  ].join('\n') },
  daily: { title: 'Daily quests', art: { kind: 'banners', name: 'daily' }, body: [
    '`/daily` — see today\'s available quests and claim completed ones. Open an empty board to protect your streak.',
    'Quests reset every day at UTC midnight; anything left unclaimed is forfeited, not carried over.',
    'Earn a chest after 3, 7 and 14 paid quest days, then every 30. Your first paid claim each UTC day counts. Days off keep your chest progress.',
    'Your current streak and personal best track consecutive quest days.',
    '`/achievements` — lifetime progress across 12 tracks, each with 4 tiers (bronze/silver/gold/platinum) paying cash and shards as you cross them.',
    '`/season` — the current 30-day season track: points from nine capped sources, eight reward rungs, and a Claim button. Crossing the 800-point capstone earns a permanent badge on your park card; unclaimed rungs forfeit at rollover, the badge never does.',
  ].join('\n') },
  guests: { title: '🎡 Guests', art: { kind: 'banners', name: 'guests' }, body: [
    'Attendance measures how many visitors your park draws — a gate for the attraction catalog, not a currency.',
    '`/guests view` — your attendance and its three terms (species variety, attraction draw, Visitor Center level), the attractions you own, the next one still locked, and any milestone reward ready to claim.',
    '`/guests build attraction:<kind>` — build a new attraction, or upgrade one you already own to its next level. Confirm the level and cash price privately. Each kind unlocks at its own attendance threshold.',
    '`/guests claim` — see and claim any attendance milestone your high-water has crossed. Milestones pay once each, permanently — cash, shards, food, or an egg.',
  ].join('\n') },
  duel: { title: '⚔️ Duels', art: { kind: 'banners', name: 'duel' }, body: [
    'Duels cost no energy and pay no cash, shards or XP. Only accepted live challenges change ratings and records.',
    '`/duel ghost opponent:<player>` — practice privately against their squad. Only you see the result. They get no notification.',
    '`/duel challenge opponent:<player>` — post a public ranked challenge. The first saved Accept or Decline counts. It expires after 15 minutes. Public squads show species and levels.',
    '`/duel squad [dino1] [dino2] [dino3]` — pick the dinos you field. Leave blank to go back to your top three by level.',
    '`/duel record [player]` — privately check ratings and win-loss-draw totals. Only you see your recent opponents.',
    'Rating starts at 1000 and is zero-sum: the winner takes exactly what the loser gives, so beating a much weaker player is worth almost nothing and losing to one costs a lot.',
    'Wait 6 hours after practice or after an opponent accepts your live challenge to practice against them again. Your match does not start a cooldown for them.',
    'Use one challenge at a time per opponent. Post a fresh challenge after the match to play again.',
    '`/top metric:duels` ranks everyone by duel rating.',
  ].join('\n') },
};

const topicChoices = Object.keys(HELP_TOPICS).map((t) => ({ name: t, value: t }));

export const helpModule: ModuleManifest = {
  name: 'help',
  commands: [
    { data: new SlashCommandBuilder().setName('help').setDescription('How to play Dino World')
        .addStringOption((o) => o.setName('topic').setDescription('Jump to a topic').addChoices(...topicChoices)),
      // Browsing help must not refresh a player, draw quests or open a season.
      canUpdatePlayer: () => false,
      async execute(ctx, i) {
        const topic = i.options.getString('topic');
        if (topic && HELP_TOPICS[topic]) {
          const t = HELP_TOPICS[topic];
          const embed = new EmbedBuilder().setTitle(t.title).setDescription(topic === 'getting-started' ? gettingStarted(ctx.config.modules) : t.body).setColor(0x5865F2);
          const payload: { embeds: EmbedBuilder[]; files?: AttachmentBuilder[] } = { embeds: [embed] };
          // i.user.id seeds the topic art — the viewer, same rule as every other
          // banner/site call. A base with no variants (most of these) is a contract
          // no-op: assetImage returns it unchanged regardless of seed.
          if (t.art) attach(embed, payload, 'image', assetImage(t.art.kind, t.art.name, i.user.id));
          if (topic === 'park') {
            // The park topic illustrates itself with the reader's own map: a worker
            // render, so defer first and degrade to the text-only embed on any
            // failure (including "this reader has no park row yet"). HELP_TOPICS.park
            // declares no `art`, so there is nothing for attach() to have put on this
            // payload before withParkImage appends park.png to it.
            await i.deferReply({ flags: MessageFlags.Ephemeral });
            await i.editReply(await withOwnerMap(ctx, i.user.id, payload, 'help'));
            return;
          }
          await i.reply({ ...payload, flags: MessageFlags.Ephemeral });
          return;
        }
        // The no-topic overview must itself contain the same first-visit guidance as the getting-started topic.
        const overview = new EmbedBuilder().setTitle('🦕 Dino World — help').setColor(0x5865F2)
          .setDescription(`Hatch dinos, build a park, keep them fed.\n\n${gettingStarted(ctx.config.modules)}`)
          .addFields(Object.entries(HELP_TOPICS).map(([key, t]) => ({
            name: t.title, value: `\`/help topic:${key}\``, inline: true,
          })));
        const payload: { embeds: EmbedBuilder[]; files?: AttachmentBuilder[] } = { embeds: [overview] };
        // Seeded on the viewer like the topic art above. banners/help ships no faces
        // today, so this is the documented contract no-op — but the overview and
        // /help topic:getting-started render the SAME base, and leaving one of the two
        // unseeded would make them disagree the day a face lands.
        attach(overview, payload, 'image', assetImage('banners', 'help', i.user.id));
        await i.reply({ ...payload, flags: MessageFlags.Ephemeral });
      } },
  ],
  components: [],
};
