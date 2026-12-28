import { memberGuild, shareId } from './leaderboard-guild.js';
import { createDb, migrateDb } from '../src/core/db/index.js';
import { EconomyService } from '../src/core/economy.js';
import { Scheduler } from '../src/core/scheduler.js';
import { mulberry32 } from '../src/core/rolls.js';
import type { Ctx } from '../src/core/context.js';
import type { ChatInputCommandInteraction, Interaction, AutocompleteInteraction } from 'discord.js';
import { ApplicationCommandOptionType, ChannelType, InteractionContextType, MessageFlags, MessageFlagsBitField, PermissionsBitField } from 'discord.js';
import { ModuleRegistry } from '../src/core/modules.js';
import { ALL_MODULES } from '../src/core/module-list.js';
import { EMOJI_FALLBACK, setEmojiMap, clearEmojiMap } from '../src/core/emojis.js';
import { validateMessagePayload, validateAutocompleteChoices } from './lib/discord-limits.js';

export { mulberry32 } from '../src/core/rolls.js';

export function makeCtx(overrides: Partial<Ctx> & { nowMs?: number } = {}): Ctx & { setNow(ms: number): void; notifications: Array<{ userId: string; originGuildId: string | null; message: string }> } {
  const db = overrides.db ?? createDb(':memory:');
  // Fresh test installations predate the synthetic game epoch. A reopened DB retains its actual cutoff.
  const fresh = !db.$client.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'users'").get();
  migrateDb(db);
  if (fresh) db.$client.exec('UPDATE food_order_clock SET latest_at_ms = -1, last_lifecycle_at_ms = -1, egg_release_at_ms = -1, dig_release_at_ms = -1, retired_fight_at_ms = NULL WHERE id = 1');
  let nowMs = overrides.nowMs ?? 0;
  const notifications: Array<{ userId: string; originGuildId: string | null; message: string }> = [];
  return {
    db, economy: new EconomyService(db),
    config: { token: 't', clientId: 'c', databasePath: ':memory:', ownerId: 'owner', modules: {} },
    scheduler: new Scheduler(db),
    now: () => nowMs,
    rng: mulberry32(42),
    sleep: async () => {},
    setNow: (ms: number) => { nowMs = ms; },
    notify: async (userId, originGuildId, message) => { notifications.push({ userId, originGuildId, message: typeof message === 'string' ? message : message.content }); },
    notifications,
    ...overrides,
  };
}

// A direct Daily command/service fixture needs the same feature flag as its production route.
export function makeDailyCtx(options: Parameters<typeof makeCtx>[0] = {}) {
  const ctx = makeCtx(options);
  ctx.config.modules.daily = true;
  return ctx;
}

export const testRegistry = new ModuleRegistry(
  ALL_MODULES, Object.fromEntries(ALL_MODULES.map((m) => [m.name, true])));

interface OptSpec { name: string; type: number; autocomplete: boolean }
interface BuilderSpec { hasSubs: boolean; options: Map<string, OptSpec> }
interface OptJson { type: number; name: string; autocomplete?: boolean; options?: OptJson[] }

// Resolve the real builder for a command; null → synthetic test command,
// which keeps the old permissive getters (router tests use stub commands).
function builderSpec(name: string, sub: string | null | undefined): BuilderSpec | null {
  const cmd = testRegistry.findCommand(name);
  if (!cmd) return null;
  const json = cmd.data.toJSON() as { options?: OptJson[] };
  const subs = (json.options ?? []).filter((o) => o.type === ApplicationCommandOptionType.Subcommand);
  let opts: OptJson[] | undefined;
  if (subs.length > 0) {
    if (!sub) throw new Error(`fakeCommand: /${name} requires a subcommand (${subs.map((s) => s.name).join(', ')})`);
    const s = subs.find((x) => x.name === sub);
    if (!s) throw new Error(`fakeCommand: /${name} has no subcommand '${sub}'`);
    opts = s.options;
  } else {
    if (sub) throw new Error(`fakeCommand: /${name} has no subcommands (got '${sub}')`);
    opts = json.options;
  }
  const map = new Map<string, OptSpec>();
  for (const o of opts ?? []) map.set(o.name, { name: o.name, type: o.type, autocomplete: o.autocomplete === true });
  return { hasSubs: subs.length > 0, options: map };
}

function requiredMissing(k: string): Error {
  const e = new Error(`Required option "${k}" not found.`);
  (e as Error & { code: string }).code = 'CommandInteractionOptionNotFound';
  return e;
}

function makeGetter<T>(
  spec: BuilderSpec | null, fixtures: Record<string, unknown> | undefined,
  label: string, expected: number[], convert: (v: unknown) => T,
): (k: string, required?: boolean) => T | null {
  return (k, required = false) => {
    if (spec) {
      const o = spec.options.get(k);
      if (!o) throw new Error(`option '${k}' is not defined in the ${label} builder`);
      if (!expected.includes(o.type)) {
        throw new Error(`option '${k}' in ${label} is builder type ${o.type}, read with the wrong getter (expected one of ${expected.join('/')})`);
      }
    }
    const v = fixtures?.[k];
    if (v == null) {
      if (required) throw requiredMissing(k);
      return null;
    }
    return convert(v);
  };
}

function djsError(code: 'InteractionAlreadyReplied' | 'InteractionNotReplied'): Error {
  const e = new Error(code === 'InteractionAlreadyReplied'
    ? 'The reply to this interaction has already been sent or deferred.'
    : 'The reply to this interaction has not been sent or deferred.');
  (e as Error & { code: string }).code = code;
  return e;
}

/** Extract the text content from a reply payload (string or options object). */
export function replyText(r: unknown): string {
  if (typeof r === 'string') return r;
  return (r as { content?: string })?.content ?? '';
}

export type ReplyKind = 'reply' | 'update' | 'editReply' | 'followUp';

export interface FakeInteraction {
  replies: unknown[];
  // Optional because fakeCommand and fakeAutocomplete do not populate it: a slash command
  // has no message to update, so the distinction does not exist there.
  replyKinds?: ReplyKind[];
  deferOpts: unknown[];
  asChatInput(): ChatInputCommandInteraction;
  asInteraction(): Interaction;
}

let nextCommandId = 0;
export function newFoodOrder(ctx: Ctx) {
  return { id: `fixture-order-${++nextCommandId}`, createdAt: ctx.now() + 1 };
}
export function fakeCommand(opts: {
  name: string; sub?: string; user: string; guild?: string; interactionId?: string; createdTimestamp?: number;
  options?: Record<string, string | number | boolean | { id: string; bot?: boolean }>;
}): FakeInteraction {
  const replies: unknown[] = [];
  const deferOpts: unknown[] = [];
  const label = `/${opts.name}${opts.sub ? ` ${opts.sub}` : ''}`;
  const spec = builderSpec(opts.name, opts.sub ?? null);
  if (spec) {
    for (const k of Object.keys(opts.options ?? {})) {
      if (!spec.options.has(k)) {
        throw new Error(`fakeCommand ${label}: fixture option '${k}' is not defined in the builder`);
      }
    }
  }
  const sequence = ++nextCommandId;
  const createdTimestamp = opts.createdTimestamp ?? Date.UTC(2026, 11, 1) + sequence;
  const membership = opts.guild && (opts.name === 'park' || (opts.name === 'top' && opts.options?.scope === 'global'))
    ? memberGuild(opts.guild) : null;
  const raw = {
    id: opts.interactionId ?? (opts.sub === 'tour' ? shareId(createdTimestamp) : `fixture-command-${sequence}`),
    createdTimestamp,
    commandName: opts.name,
    authorizingIntegrationOwners: { guildId: opts.guild ?? null },
    guild: opts.guild ? {
      id: opts.guild, client: membership?.client,
      members: { me: { id: 'bot' }, fetch: membership?.members.fetch },
      channels: { fetch: async (id: string) => ({
        id, guildId: opts.guild, type: ChannelType.GuildText,
        permissionsFor: () => new PermissionsBitField(['ViewChannel', 'SendMessages']),
      }) },
    } : null,
    user: { id: opts.user, displayName: opts.user },
    guildId: opts.guild ?? null,
    deferred: false, replied: false,
    isChatInputCommand: () => true, isButton: () => false, isAutocomplete: () => false,
    isStringSelectMenu: () => false,
    options: {
      getSubcommand: () => opts.sub ?? null,
      getString: makeGetter(spec, opts.options, label, [ApplicationCommandOptionType.String], String),
      getInteger: makeGetter(spec, opts.options, label, [ApplicationCommandOptionType.Integer], Number),
      getBoolean: makeGetter(spec, opts.options, label, [ApplicationCommandOptionType.Boolean], Boolean),
      getUser: makeGetter(spec, opts.options, label, [ApplicationCommandOptionType.User], (v) =>
        typeof v === 'object' && v !== null
          ? { displayName: String((v as { id: string }).id), bot: false, ...(v as object) }
          : { id: String(v), displayName: String(v), bot: false }),
      getChannel: makeGetter(spec, opts.options, label, [ApplicationCommandOptionType.Channel], (v) =>
        ({ id: String(v), type: 0 })),   // 0 = ChannelType.GuildText
    },
    reply: async (payload: unknown) => {
      if (raw.deferred || raw.replied) throw djsError('InteractionAlreadyReplied');
      validateMessagePayload(payload, `${label} reply`);
      raw.replied = true; replies.push(payload);
    },
    editReply: async (payload: unknown) => {
      if (!raw.deferred && !raw.replied) throw djsError('InteractionNotReplied');
      validateMessagePayload(payload, `${label} editReply`);
      raw.replied = true; replies.push(payload);
    },
    followUp: async (payload: unknown) => {
      if (!raw.deferred && !raw.replied) throw djsError('InteractionNotReplied');
      validateMessagePayload(payload, `${label} followUp`);
      replies.push(payload);
    },
    deferReply: async (o?: unknown) => {
      if (raw.deferred || raw.replied) throw djsError('InteractionAlreadyReplied');
      raw.deferred = true; deferOpts.push(o ?? {});
    },
  };
  return {
    replies, deferOpts,
    asChatInput: () => raw as unknown as ChatInputCommandInteraction,
    asInteraction: () => raw as unknown as Interaction,
  };
}

export function fakeAutocomplete(opts: {
  name: string; sub?: string; user: string; guild?: string;
  focused: { name: string; value: string };
  options?: Record<string, string | number>;
}): FakeInteraction & { asAutocomplete(): AutocompleteInteraction } {
  const replies: unknown[] = [];
  const spec = builderSpec(opts.name, opts.sub ?? null);
  if (spec) {
    const o = spec.options.get(opts.focused.name);
    if (!o) throw new Error(`fakeAutocomplete /${opts.name}: focused option '${opts.focused.name}' is not in the builder`);
    if (!o.autocomplete) throw new Error(`fakeAutocomplete /${opts.name}: option '${opts.focused.name}' does not set autocomplete in the builder`);
  }
  let responded = false;
  const raw = {
    commandName: opts.name,
    user: { id: opts.user, displayName: opts.user },
    guildId: opts.guild ?? null,
    isChatInputCommand: () => false, isButton: () => false, isAutocomplete: () => true,
    options: {
      getSubcommand: () => opts.sub ?? null,
      getFocused: (full?: boolean) => (full ? opts.focused : opts.focused.value),
      get: (k: string) => (opts.options?.[k] != null ? { value: opts.options[k] } : null),
    },
    respond: async (choices: unknown) => {
      if (responded) throw new Error(`/${opts.name} autocomplete already responded`);
      responded = true;
      validateAutocompleteChoices(choices, `/${opts.name} autocomplete`);
      replies.push(choices);
    },
  };
  return {
    replies, deferOpts: [] as unknown[],
    asChatInput: () => raw as unknown as ChatInputCommandInteraction,
    asInteraction: () => raw as unknown as Interaction,
    asAutocomplete: () => raw as unknown as AutocompleteInteraction,
  };
}

// Dashboard controls are minted on private messages. Supply ephemeral: false for old public cards.
function messageFlags(opts: { customId: string; ephemeral?: boolean }) {
  const dashboard = /^park:(dinos|tab|feedall|collect|build|builddino|builddinosel|assignsel|upgrade|construct|upgyes|buildno|upgno|goto:(roster|landmark|guests))(:|$)/.test(opts.customId);
  return new MessageFlagsBitField((opts.ephemeral ?? (dashboard || /^(hub:(feedall|refresh)|guests:buy|shop:(buy|waitbuy)|mythic:buy|hatch:eggs|exp:(send|firstsend)|care:(feed|bulk)|sell:(confirm|quoted)):/.test(opts.customId))) ? MessageFlags.Ephemeral : 0);
}

export function fakeButton(opts: {
  ephemeral?: boolean; createdTimestamp?: number;
  customId: string; user: string; guild?: string; posterId?: string; componentIds?: string[]; messageId?: string;
}): FakeInteraction {
  const replies: unknown[] = [];
  // Parallel to `replies`, one entry per recorded payload. `replies` cannot tell reply from
  // update — all four methods push into it and all four set `replied` — and the two are not
  // interchangeable: i.update REPLACES the message the control sits on (which is how a
  // one-shot button is closed here, since neither router guard reads `disabled`), while
  // i.reply leaves the spent button standing and posts beside it.
  const replyKinds: ReplyKind[] = [];
  const deferOpts: unknown[] = [];
  const label = `button ${opts.customId}`;
  const raw = {
    createdTimestamp: opts.createdTimestamp ?? Date.UTC(2026, 11, 1) + ++nextCommandId,
    customId: opts.customId,
    user: { id: opts.user, displayName: opts.user },
    guildId: opts.guild ?? null,
    context: opts.guild ? InteractionContextType.Guild : InteractionContextType.BotDM,
    guild: opts.guild && /^(park:tour|top:global):/.test(opts.customId) ? memberGuild(opts.guild) : null,
    // Two server-supplied facts about the message the button lives on, both of which
    // a client can observe but never forge.
    //
    // componentIds mirrors Message#components — the button set Discord itself stores
    // on the message. It DEFAULTS to the clicked id, because in a real client the only
    // button you can click is one the message actually carries; a fixture opts out
    // (`componentIds: []`, or somebody else's ids) to model a forged customId emitted
    // straight at the gateway against a message that carries no such button.
    //
    // posterId mirrors Message#interactionMetadata.user.id — who ran the slash command
    // that produced the message. No production code reads it any more (see
    // src/core/components.ts for why message authorship proves nothing about a
    // customId's contents); it survives so the S1 regression fixtures can anchor a
    // forged id on a message genuinely authored by the player it names, which is
    // exactly the shape the exploit used.
    message: {
      id: opts.messageId ?? 'fake-message',
      flags: messageFlags(opts),
      interactionMetadata: opts.posterId ? { user: { id: opts.posterId } } : null,
      components: (opts.componentIds ?? [opts.customId])
        .map((id) => ({ type: 1, components: [{ type: 2, customId: id }] })),
    },
    deferred: false, replied: false,
    isChatInputCommand: () => false, isButton: () => true, isAutocomplete: () => false,
    isStringSelectMenu: () => false,
    reply: async (payload: unknown) => {
      if (raw.deferred || raw.replied) throw djsError('InteractionAlreadyReplied');
      validateMessagePayload(payload, `${label} reply`);
      raw.replied = true; replies.push(payload); replyKinds.push('reply');
    },
    editReply: async (payload: unknown) => {
      if (!raw.deferred && !raw.replied) throw djsError('InteractionNotReplied');
      validateMessagePayload(payload, `${label} editReply`);
      raw.replied = true; replies.push(payload); replyKinds.push('editReply');
    },
    followUp: async (payload: unknown) => {
      if (!raw.deferred && !raw.replied) throw djsError('InteractionNotReplied');
      validateMessagePayload(payload, `${label} followUp`);
      replies.push(payload); replyKinds.push('followUp');
    },
    update: async (payload: unknown) => {
      if (raw.deferred || raw.replied) throw djsError('InteractionAlreadyReplied');
      validateMessagePayload(payload, `${label} update`);
      raw.replied = true; replies.push(payload); replyKinds.push('update');
    },
    // Both push into the same deferOpts array (existing `.toHaveLength(n)` assertions
    // don't care which), but each entry now carries `kind` — 'update' vs 'reply' —
    // because the two are not interchangeable in production: deferReply() posts a public
    // "thinking…" placeholder that never resolves if the handler goes on to do nothing,
    // where deferUpdate() is a silent, correct no-op. A test that only counts deferOpts
    // cannot tell a swapped defer from a correct one; a test that reads `kind` can.
    deferUpdate: async (o?: unknown) => {
      if (raw.deferred || raw.replied) throw djsError('InteractionAlreadyReplied');
      raw.deferred = true; deferOpts.push({ kind: 'update', ...(o as Record<string, unknown> ?? {}) });
    },
    deferReply: async (o?: unknown) => {
      if (raw.deferred || raw.replied) throw djsError('InteractionAlreadyReplied');
      raw.deferred = true; deferOpts.push({ kind: 'reply', ...(o as Record<string, unknown> ?? {}) });
    },
  };
  return {
    replies, replyKinds, deferOpts,
    asChatInput: () => raw as unknown as ChatInputCommandInteraction,
    asInteraction: () => raw as unknown as Interaction,
  };
}

export function fakeSelect(opts: {
  ephemeral?: boolean;
  customId: string; user: string; values: string[]; guild?: string;
  componentIds?: string[]; options?: string[];
}): FakeInteraction {
  const replies: unknown[] = [];
  // Parallel to `replies`, one entry per recorded payload. `replies` cannot tell reply from
  // update — all four methods push into it and all four set `replied` — and the two are not
  // interchangeable: i.update REPLACES the message the control sits on (which is how a
  // one-shot button is closed here, since neither router guard reads `disabled`), while
  // i.reply leaves the spent button standing and posts beside it.
  const replyKinds: ReplyKind[] = [];
  const deferOpts: unknown[] = [];
  const label = `select ${opts.customId}`;
  // options defaults to values, so a fixture models a well-formed submission unless it
  // deliberately opts out. Divergence is how a test models the one attack a select adds
  // over a button: a value the minted menu never offered.
  const optionValues = opts.options ?? opts.values;
  const raw = {
    customId: opts.customId,
    values: opts.values,
    user: { id: opts.user, displayName: opts.user },
    guildId: opts.guild ?? null,
    // Type 3 children, mirroring Message#components for a select-bearing row. Discord
    // allows exactly one select per action row, so each id gets its own row.
    message: {
      id: 'fake-message',
      flags: messageFlags(opts),
      interactionMetadata: null,
      components: (opts.componentIds ?? [opts.customId]).map((id) => ({
        type: 1,
        components: [{
          type: 3, customId: id,
          options: optionValues.map((v) => ({ value: v, label: v })),
        }],
      })),
    },
    deferred: false, replied: false,
    isChatInputCommand: () => false, isButton: () => false, isAutocomplete: () => false,
    isStringSelectMenu: () => true,
    reply: async (payload: unknown) => {
      if (raw.deferred || raw.replied) throw djsError('InteractionAlreadyReplied');
      validateMessagePayload(payload, `${label} reply`);
      raw.replied = true; replies.push(payload); replyKinds.push('reply');
    },
    editReply: async (payload: unknown) => {
      if (!raw.deferred && !raw.replied) throw djsError('InteractionNotReplied');
      validateMessagePayload(payload, `${label} editReply`);
      raw.replied = true; replies.push(payload); replyKinds.push('editReply');
    },
    followUp: async (payload: unknown) => {
      if (!raw.deferred && !raw.replied) throw djsError('InteractionNotReplied');
      validateMessagePayload(payload, `${label} followUp`);
      replies.push(payload); replyKinds.push('followUp');
    },
    update: async (payload: unknown) => {
      if (raw.deferred || raw.replied) throw djsError('InteractionAlreadyReplied');
      validateMessagePayload(payload, `${label} update`);
      raw.replied = true; replies.push(payload); replyKinds.push('update');
    },
    deferUpdate: async (o?: unknown) => {
      if (raw.deferred || raw.replied) throw djsError('InteractionAlreadyReplied');
      raw.deferred = true; deferOpts.push({ kind: 'update', ...(o as Record<string, unknown> ?? {}) });
    },
    deferReply: async (o?: unknown) => {
      if (raw.deferred || raw.replied) throw djsError('InteractionAlreadyReplied');
      raw.deferred = true; deferOpts.push({ kind: 'reply', ...(o as Record<string, unknown> ?? {}) });
    },
  };
  return {
    replies, replyKinds, deferOpts,
    asChatInput: () => raw as unknown as ChatInputCommandInteraction,
    asInteraction: () => raw as unknown as Interaction,
  };
}

// Install a synthetic custom-emoji map covering every known emoji name, so
// tests can exercise the custom-tag arms that production hits after client
// ready. Returns the restore function; call it in finally/afterEach.
export function installTestEmojiMap(): () => void {
  const entries: Record<string, string> = {};
  let id = 900000;
  for (const name of Object.keys(EMOJI_FALLBACK)) entries[name] = `<:${name}:${id++}>`;
  setEmojiMap(entries);
  return clearEmojiMap;
}
