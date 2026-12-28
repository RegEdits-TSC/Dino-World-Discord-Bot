import { QUESTS } from '../src/data/quests.js';
import { shareId } from './leaderboard-guild.js';
import { describe, it, expect, vi } from 'vitest';
import { SlashCommandBuilder, MessageFlags } from 'discord.js';
import type { Interaction, ButtonInteraction } from 'discord.js';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { shopModule } from '../src/modules/shop/index.js';
import { logger, deliveryErrorFields } from '../src/core/logger.js';
import { routeInteraction } from '../src/core/router.js';
import { ModuleRegistry } from '../src/core/modules.js';
import type { ComponentDef } from '../src/core/modules.js';
import type { SelectDef } from '../src/core/modules.js';
import { makeCtx, fakeCommand, fakeButton, fakeSelect, fakeAutocomplete, replyText } from './harness.js';
import { schema } from '../src/core/db/index.js';
import { eq } from 'drizzle-orm';
import { track } from '../src/core/stats.js';
import { dayKeyUTC } from '../src/core/clock.js';
import { SEASON_DAYS } from '../src/core/world.js';
import { getOrCreateUser, openParkFromHub } from '../src/modules/park/service.js';
import { dailyRouterHooks } from '../src/modules/daily/hooks.js';
import { rollSeason, seasonView } from '../src/modules/daily/season.js';
import { rollDailyQuests } from '../src/modules/daily/service.js';
import { hubPayload } from '../src/modules/daily/embeds.js';
import { seasonPayload } from '../src/modules/daily/season-embeds.js';
import { dashboardPayload, animalsPayload, lotsPayload, prestigePayload } from '../src/modules/park/embeds.js';
import { alertPayload } from '../src/modules/park/alert-embeds.js';
import { dexPageRow } from '../src/modules/dex/embeds.js';
import { chaptersPayload, type ChaptersView } from '../src/modules/battles/embeds.js';
import { eggListPayload } from '../src/modules/hatchery/embeds.js';
import { guestsPayload } from '../src/modules/guests/embeds.js';
import { leaderboardsModule } from '../src/modules/leaderboards/index.js';

describe('runtime error logging', () => {
  it('does not invoke provider getters or copy numeric identifiers', () => {
    const read = vi.fn(() => { throw Error('private'); });
    const value = Object.defineProperties({}, { code: { get: read }, status: { get: read } });
    expect(deliveryErrorFields(value)).toEqual({});
    expect(read).not.toHaveBeenCalled();
    expect(deliveryErrorFields({ code: 123456789, status: 123456789 })).toEqual({});
    expect(deliveryErrorFields({ code: 50007, status: 403 })).toEqual({ code: 50007, status: 403 });
  });

  it('keeps request fields out of stdout and the production file sink', () => {
    // Load only the logger, with no credentials or game database and an isolated cwd.
    const cwd = mkdtempSync(join(tmpdir(), 'dw-log-'));
    try {
      const loader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
      const moduleUrl = new URL('../src/core/logger.ts', import.meta.url).href;
      const probe = `
        import { logger } from ${JSON.stringify(moduleUrl)};
        const secret = 'SYNTHETIC-PRIVATE-MARKER';
        const err = Object.assign(new TypeError(secret, { cause: new Error(secret) }),
          { url: secret, requestBody: { content: secret }, code: 'SQLITE_FULL' });
        logger.fatal({ phase: 'database', err }, 'fixed label');
        logger.error({ err: { status: 403, code: 50013, stack: secret } }, 'client error');
        logger.warn({ err: { code: secret, get status() { throw Error(secret); } } }, 'warning');
        logger.fatal({ err: secret }, 'rejected');
        logger.error({ err: { code: 9876543210123, status: 9876543210123 } }, 'unknown');
      `;
      const stdout = execFileSync(process.execPath, ['--import', loader, '--input-type=module', '-e', probe], {
        cwd, encoding: 'utf8', env: { SystemRoot: process.env.SystemRoot, LOG_LEVEL: 'info' },
      });
      for (const output of [stdout, readFileSync(join(cwd, 'logs/bot.log'), 'utf8')]) {
        expect(output).not.toContain('SYNTHETIC-PRIVATE-MARKER');
        expect(output).not.toContain('9876543210123');
        const rows = output.trim().split('\n').map(line => JSON.parse(line));
        expect(rows.map(row => row.err)).toEqual([{ type: 'TypeError', code: 'SQLITE_FULL' },
          { status: 403, code: 50013 }, {}, {}, {}]);
        expect(rows[0]).toMatchObject({ phase: 'database', msg: 'fixed label' });
      }
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });
});

describe('routeInteraction', () => {
  it('labels failed private pager acknowledgments without logging identifiers', async () => {
    const ctx = makeCtx();
    const registry = new ModuleRegistry([{ name: 'm', commands: [], components: [
      { prefix: 'hatch', execute: async () => { throw Error('unreachable'); } },
    ] }], { m: true });
    const b = fakeButton({ customId: 'hatch:eggs:private:2', user: 'private', componentIds: [] });
    const click = b.asInteraction() as ButtonInteraction;
    vi.spyOn(click, 'deferUpdate').mockRejectedValueOnce(new Error('private'));
    const log = vi.spyOn(logger, 'error');
    try {
      await routeInteraction(ctx, registry, click);
      expect(log).toHaveBeenCalledWith({ operation: 'hatchery', stage: 'dispatch' }, 'interaction handling failed');
    } finally { log.mockRestore(); ctx.db.$client.close(); }
  });
  it('records the registered operation when ordinary command errors have no numeric codes', async () => {
    const ctx = makeCtx();
    const log = vi.spyOn(logger, 'error');
    try {
      const registry = new ModuleRegistry([{ name: 'm', components: [], commands: ['one', 'two'].map(name => ({
        data: new SlashCommandBuilder().setName(name).setDescription('fixture'),
        execute: async () => { throw Object.assign(new Error('private message'), { requestBody: { content: 'private content' } }); },
      })) }], { m: true });
      for (const name of ['one', 'two']) {
        await routeInteraction(ctx, registry, fakeCommand({ name, user: 'private-user' }).asInteraction());
        expect(log).toHaveBeenLastCalledWith({ operation: name, stage: 'dispatch' }, 'interaction handling failed');
      }
    } finally { log.mockRestore(); ctx.db.$client.close(); }
  });
  it('dispatches a command without recording guild membership', async () => {
    const ctx = makeCtx();
    ctx.db.insert(schema.users).values({ discordId: 'u1', lastCollectAt: 0, createdAt: 0 }).run();
    let ran = false;
    const registry = new ModuleRegistry([{
      name: 'm', components: [],
      commands: [{ data: new SlashCommandBuilder().setName('ping').setDescription('x'),
        execute: async () => { ran = true; } }],
    }], { m: true });
    const i = fakeCommand({ name: 'ping', user: 'u1', guild: 'g1' });
    await routeInteraction(ctx, registry, i.asInteraction());
    expect(ran).toBe(true);
    expect(ctx.db.select().from(schema.userGuilds).all()).toEqual([]);
  });

  it('dispatches a button to the owning component', async () => {
    const ctx = makeCtx();
    ctx.db.insert(schema.users).values({ discordId: 'u1', lastCollectAt: 0, createdAt: 0 }).run();
    let got = '';
    const registry = new ModuleRegistry([{
      name: 'm', commands: [],
      components: [{ prefix: 'm', execute: async (_c, b) => { got = b.customId; } }],
    }], { m: true });
    const b = fakeButton({ customId: 'm:go', user: 'u1', guild: 'g1' });
    await routeInteraction(ctx, registry, b.asInteraction());
    expect(got).toBe('m:go');
  });

  it('replies with an ephemeral error when a handler throws', async () => {
    const ctx = makeCtx();
    ctx.db.insert(schema.users).values({ discordId: 'u1', lastCollectAt: 0, createdAt: 0 }).run();
    const registry = new ModuleRegistry([{
      name: 'm', components: [],
      commands: [{ data: new SlashCommandBuilder().setName('boom').setDescription('x'),
        execute: async () => { throw new Error('kaboom'); } }],
    }], { m: true });
    const i = fakeCommand({ name: 'boom', user: 'u1' });
    await routeInteraction(ctx, registry, i.asInteraction());
    const payload = i.replies[0] as { flags?: unknown };
    expect(payload.flags).toBe(MessageFlags.Ephemeral);
  });

  it('gives accurate recovery guidance when the shop commits and Discord loses the receipt', async () => {
    const ctx = makeCtx();
    const user = getOrCreateUser(ctx, 'u1', 'u1');
    openParkFromHub(ctx, 'u1', 'u1', 0);
    const before = ctx.economy.getFoodInventory('u1').ferns ?? 0;
    const i = fakeCommand({ name: 'shop', sub: 'food', user: 'u1', options: { item: 'ferns', units: 1 } });
    vi.spyOn(i.asChatInput(), 'reply').mockRejectedValueOnce(new Error('synthetic delivery failure'));
    await routeInteraction(ctx, new ModuleRegistry([shopModule], { shop: true }), i.asInteraction());
    const after = ctx.db.select().from(schema.users).where(eq(schema.users.discordId, 'u1')).get()!;
    expect(after.cash).toBeLessThan(user.cash);
    expect(ctx.economy.getFoodInventory('u1').ferns).toBe(before + 1);
    expect(i.replies).toHaveLength(1);
    expect(replyText(i.replies[0])).toContain('Check your park and balance');
    expect(replyText(i.replies[0])).not.toContain('nothing was charged');
  });

  it('refreshes the display name without recording membership', async () => {
    const ctx = makeCtx();
    ctx.db.insert(schema.users).values({ discordId: 'u1', lastCollectAt: 0, createdAt: 0 }).run();
    const registry = new ModuleRegistry([{
      name: 'm', components: [],
      commands: [{ data: new SlashCommandBuilder().setName('ping').setDescription('x'),
        execute: async () => {} }],
    }], { m: true });

    ctx.setNow(1000);
    await routeInteraction(ctx, registry, fakeCommand({ name: 'ping', user: 'u1', guild: 'g1' }).asInteraction());
    ctx.setNow(2000);
    await routeInteraction(ctx, registry, fakeCommand({ name: 'ping', user: 'u1', guild: 'g1' }).asInteraction());

    const rows = ctx.db.select().from(schema.userGuilds).all();
    expect(rows).toEqual([]);
    expect(ctx.db.select().from(schema.users).all()[0].displayName).toBe('u1');
  });

  it('throws on duplicate command names across enabled modules', () => {
    const mk = (name: string) => ({
      name, components: [],
      commands: [{ data: new SlashCommandBuilder().setName('dup').setDescription('x'), execute: async () => {} }],
    });
    expect(() => new ModuleRegistry([mk('a'), mk('b')], { a: true, b: true })).toThrow(/Duplicate command/);
  });

  it('throws on duplicate component prefixes across enabled modules', () => {
    const mk = (name: string, cmdName: string) => ({
      name,
      commands: [{ data: new SlashCommandBuilder().setName(cmdName).setDescription('x'), execute: async () => {} }],
      components: [{ prefix: 'shared', execute: async () => {} }],
    });
    expect(() => new ModuleRegistry([mk('a', 'cmda'), mk('b', 'cmdb')], { a: true, b: true }))
      .toThrow(/Duplicate component prefix/);
  });

  it('falls back to followUp when the handler deferred before throwing', async () => {
    const ctx = makeCtx();
    ctx.db.insert(schema.users).values({ discordId: 'u1', lastCollectAt: 0, createdAt: 0 }).run();
    const reg = new ModuleRegistry([{
      name: 'm', components: [],
      commands: [{
        data: new SlashCommandBuilder().setName('boom').setDescription('x'),
        async execute(_c, i) { await i.deferReply(); throw new Error('boom'); },
      }],
    }], { m: true });
    const fi = fakeCommand({ name: 'boom', user: 'u1' });
    await routeInteraction(ctx, reg, fi.asInteraction());
    // deferReply recorded nothing; the followUp fallback is the only reply.
    expect(fi.replies).toHaveLength(1);
    expect(replyText(fi.replies[0])).toContain('Something went wrong');
  });
  it('falls back to followUp when the handler replied before throwing', async () => {
    const ctx = makeCtx();
    ctx.db.insert(schema.users).values({ discordId: 'u1', lastCollectAt: 0, createdAt: 0 }).run();
    const reg = new ModuleRegistry([{
      name: 'm', components: [],
      commands: [{
        data: new SlashCommandBuilder().setName('boom2').setDescription('x'),
        async execute(_c, i) { await i.reply({ content: 'partial' }); throw new Error('late'); },
      }],
    }], { m: true });
    const fi = fakeCommand({ name: 'boom2', user: 'u1' });
    await routeInteraction(ctx, reg, fi.asInteraction());
    expect(fi.replies).toHaveLength(2);
    expect(replyText(fi.replies[1])).toContain('Something went wrong');
  });
  it('explains a disabled command, button and menu without changing any player data', async () => {
    const ctx = makeCtx();
    getOrCreateUser(ctx, 'u1', 'Owner');
    const execute = vi.fn();
    const reg = new ModuleRegistry([{ name: 'paused',
      commands: [{ data: new SlashCommandBuilder().setName('paused').setDescription('fixture'), execute }],
      components: [{ prefix: 'breed', execute }], selects: [{ prefix: 'test', execute }],
    }], { paused: false });
    const hooks = { preDispatch: vi.fn(), postDispatch: vi.fn() };
    const changes = () => ctx.db.$client.prepare('SELECT total_changes()').pluck().get();
    const before = changes();
    for (const control of [
      fakeCommand({ name: 'paused', user: 'u1' }),
      fakeButton({ customId: 'breed:claim:1', user: 'u1' }),
      fakeSelect({ customId: 'test:u1', user: 'u1', values: ['1'] }),
    ]) {
      await routeInteraction(ctx, reg, control.asInteraction(), hooks);
      expect(control.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral, content: expect.stringContaining('paused') });
    }
    for (const invalid of [
      fakeButton({ customId: 'breed:claim:1', user: 'u1', componentIds: [] }),
      fakeSelect({ customId: 'test:u1', user: 'u1', options: ['1'], values: ['2'] }),
    ]) {
      await routeInteraction(ctx, reg, invalid.asInteraction(), hooks);
      expect(invalid.replies).toHaveLength(0);
      expect(invalid.deferOpts).toHaveLength(1);
    }
    expect(changes()).toBe(before);
    expect(execute).not.toHaveBeenCalled();
    expect(hooks.preDispatch).not.toHaveBeenCalled();
    expect(hooks.postDispatch).not.toHaveBeenCalled();
  });

  it('gives enabled routes precedence over a disabled module with the same prefix', async () => {
    const ctx = makeCtx();
    const execute = vi.fn();
    const reg = new ModuleRegistry([
      { name: 'old', commands: [], components: [{ prefix: 'shared', execute }] },
      { name: 'new', commands: [], components: [{ prefix: 'shared', execute: async (_ctx, i) => {
        await i.reply({ content: 'enabled', flags: MessageFlags.Ephemeral });
      } }] },
    ], { old: false, new: true });
    const b = fakeButton({ user: 'u1', customId: 'shared:click' });
    await routeInteraction(ctx, reg, b.asInteraction());
    expect(b.replies[0]).toMatchObject({ content: 'enabled' });
    expect(execute).not.toHaveBeenCalled();
  });

  it('unknown command does not record membership', async () => {
    const ctx = makeCtx();
    ctx.db.insert(schema.users).values({ discordId: 'u1', lastCollectAt: 0, createdAt: 0 }).run();
    const reg = new ModuleRegistry([], {});
    const fi = fakeCommand({ name: 'ghost', user: 'u1', guild: 'g1' });
    await routeInteraction(ctx, reg, fi.asInteraction());
    expect(fi.replies).toHaveLength(0);
    expect(ctx.db.select().from(schema.userGuilds).all()).toHaveLength(0);
  });
  it('first-ever user (no users row) routes without crashing; displayName update no-ops', async () => {
    const ctx = makeCtx();
    const reg = new ModuleRegistry([], {});
    const fi = fakeCommand({ name: 'ghost', user: 'new-user', guild: 'g1' });
    await routeInteraction(ctx, reg, fi.asInteraction());
    expect(ctx.db.select().from(schema.users).all()).toHaveLength(0);
    expect(ctx.db.select().from(schema.userGuilds).all()).toHaveLength(0);
  });
  it('unmatched button customId is a silent no-op', async () => {
    const ctx = makeCtx();
    ctx.db.insert(schema.users).values({ discordId: 'u1', lastCollectAt: 0, createdAt: 0 }).run();
    const reg = new ModuleRegistry([], {});
    const fb = fakeButton({ customId: 'nowhere:at:all', user: 'u1' });
    await routeInteraction(ctx, reg, fb.asInteraction());
    expect(fb.replies).toHaveLength(0);
  });
  it('non-command, non-button, non-select, non-autocomplete interactions return quietly with no presence write', async () => {
    const ctx = makeCtx();
    const reg = new ModuleRegistry([], {});
    // Modals are the one interaction kind this router still never routes: all four
    // predicates false, matching a real ModalSubmitInteraction.
    const modalish = {
      isAutocomplete: () => false, isChatInputCommand: () => false, isButton: () => false,
      isStringSelectMenu: () => false,
      user: { id: 'u1', displayName: 'u1' }, guildId: 'g1',
    };
    await routeInteraction(ctx, reg, modalish as unknown as Interaction);
    expect(ctx.db.select().from(schema.userGuilds).all()).toHaveLength(0);
  });
  it('autocomplete double-fault (provider throws, recovery respond throws too) never rejects', async () => {
    const ctx = makeCtx();
    const reg = new ModuleRegistry([{
      name: 'm', components: [],
      commands: [{
        data: new SlashCommandBuilder().setName('ac').setDescription('x')
          .addStringOption((o) => o.setName('q').setDescription('q').setAutocomplete(true)),
        async execute() { /* unused */ },
        async autocomplete() { throw new Error('provider boom'); },
      }],
    }], { m: true });
    const hostile = {
      commandName: 'ac',
      isAutocomplete: () => true, isChatInputCommand: () => false, isButton: () => false,
      user: { id: 'u1', displayName: 'u1' }, guildId: null,
      respond: async () => { throw new Error('respond boom'); },
    };
    await expect(routeInteraction(ctx, reg, hostile as unknown as Interaction)).resolves.toBeUndefined();
  });
});

describe('autocomplete routing', () => {
  function acRegistry(handler?: (ctx: unknown, i: unknown) => Promise<void>) {
    return new ModuleRegistry([{
      name: 'm',
      commands: [{
        data: new SlashCommandBuilder().setName('ac').setDescription('d'),
        execute: async () => {},
        ...(handler ? { autocomplete: handler as never } : {}),
      }],
      components: [],
    }], { m: true });
  }

  it('dispatches autocomplete to the command handler', async () => {
    const ctx = makeCtx();
    let called = false;
    const registry = acRegistry(async (_ctx, i) => {
      called = true;
      await (i as { respond(c: unknown): Promise<void> }).respond([{ name: 'x', value: 1 }]);
    });
    const i = fakeAutocomplete({ name: 'ac', user: 'u1', focused: { name: 'egg', value: '' } });
    await routeInteraction(ctx, registry, i.asInteraction());
    expect(called).toBe(true);
    expect(i.replies[0]).toEqual([{ name: 'x', value: 1 }]);
  });

  it('responds [] when the command has no autocomplete handler', async () => {
    const ctx = makeCtx();
    const i = fakeAutocomplete({ name: 'ac', user: 'u1', focused: { name: 'egg', value: '' } });
    await routeInteraction(ctx, acRegistry(), i.asInteraction());
    expect(i.replies[0]).toEqual([]);
  });

  it('responds [] when the provider throws, without crashing', async () => {
    const ctx = makeCtx();
    const registry = acRegistry(async () => { throw new Error('boom'); });
    const i = fakeAutocomplete({ name: 'ac', user: 'u1', focused: { name: 'egg', value: '' } });
    await routeInteraction(ctx, registry, i.asInteraction());
    expect(i.replies[0]).toEqual([]);
  });

  it('does not touch presence on autocomplete', async () => {
    const ctx = makeCtx();
    const i = fakeAutocomplete({ name: 'ac', user: 'u1', guild: 'g1', focused: { name: 'egg', value: '' } });
    await routeInteraction(ctx, acRegistry(), i.asInteraction());
    const rows = ctx.db.select().from(schema.userGuilds).where(eq(schema.userGuilds.userId, 'u1')).all();
    expect(rows).toEqual([]);
  });
});

describe('router select branch', () => {
  const SEASON_1 = 690 * SEASON_DAYS * 86_400_000;   // season 1, day 1 (SEASON_EPOCH is 690)

  const selCtx = () => {
    const ctx = makeCtx();
    ctx.db.insert(schema.users).values({ discordId: 'u1', lastCollectAt: 0, createdAt: 0 }).run();
    return ctx;
  };
  const regWith = (execute: SelectDef['execute']) =>
    new ModuleRegistry([{ name: 'm', commands: [], components: [], selects: [{ prefix: 'm', execute }] }], { m: true });

  it('redacts rejected controls and menu choices even without a dedicated log label', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const registry = new ModuleRegistry([{ name: 'm', commands: [],
      components: [{ prefix: 'm', execute: vi.fn() }], selects: [{ prefix: 'm', execute: vi.fn() }] }], { m: true });
    try {
      const input = { user: 'u1', customId: 'm:private', values: ['secret'] };
      for (const i of [fakeButton({ ...input, componentIds: [] }),
        fakeSelect({ ...input, componentIds: [] }), fakeSelect({ ...input, options: ['other'] })]) {
        await routeInteraction(selCtx(), registry, i.asInteraction());
        expect(i.deferOpts).toEqual([{ kind: 'update' }]);
      }
      expect(warn.mock.calls.map(call => call[0])).toEqual([
        { operation: 'm', stage: 'stale-control' }, { operation: 'm', stage: 'stale-control' },
        { operation: 'm', stage: 'unoffered-values' },
      ]);
    } finally { warn.mockRestore(); }
  });

  it('dispatches a select whose id the message actually carries', async () => {
    let got: string[] | null = null;
    const s = fakeSelect({ customId: 'm:pick', user: 'u1', values: ['a'], componentIds: ['m:pick'] });
    await routeInteraction(selCtx(), regWith(async (_c, i) => { got = i.values; }), s.asInteraction());
    expect(got).toEqual(['a']);
    expect(s.deferOpts).toHaveLength(0);
  });

  it('rejects a forged select id anchored on a message that never carried it', async () => {
    let ran = false;
    const s = fakeSelect({ customId: 'm:pick', user: 'u1', values: ['a'], componentIds: [] });
    await routeInteraction(selCtx(), regWith(async () => { ran = true; }), s.asInteraction());
    expect(ran).toBe(false);
    expect(s.replies).toHaveLength(0);
    expect(s.deferOpts).toHaveLength(1);
    expect(s.deferOpts[0]).toMatchObject({ kind: 'update' });
  });

  it('rejects a select whose submitted value the minted menu never offered', async () => {
    let ran = false;
    // componentIds carries the menu itself (clickedIdIsOnMessage must pass), but its
    // options are ['a', 'b'] — 'evil' was never one of them, so only the second guard,
    // submittedValuesAreOnMessage, is what has to catch this.
    const s = fakeSelect({
      customId: 'm:pick', user: 'u1', values: ['evil'], options: ['a', 'b'], componentIds: ['m:pick'],
    });
    await routeInteraction(selCtx(), regWith(async () => { ran = true; }), s.asInteraction());
    expect(ran).toBe(false);
    expect(s.replies).toHaveLength(0);
    expect(s.deferOpts).toHaveLength(1);
    expect(s.deferOpts[0]).toMatchObject({ kind: 'update' });
  });

  it('dispatches a well-formed select whose values are all among the minted options', async () => {
    let got: string[] | null = null;
    const s = fakeSelect({
      customId: 'm:pick', user: 'u1', values: ['a'], options: ['a', 'b'], componentIds: ['m:pick'],
    });
    await routeInteraction(selCtx(), regWith(async (_c, i) => { got = i.values; }), s.asInteraction());
    expect(got).toEqual(['a']);
    expect(s.deferOpts).toHaveLength(0);
  });

  // componentIds is STATED here, never left to the harness default it happens to equal
  // (the menu's own customId): this case must pin the silent no-op against a message that
  // genuinely never carried the prefix, not against one that coincidentally would have
  // passed clickedIdIsOnMessage had a handler existed to run it.
  it('stays silent for a select prefix no module claims', async () => {
    const s = fakeSelect({ customId: 'unclaimed:x', user: 'u1', values: ['a'], componentIds: [] });
    await routeInteraction(selCtx(), regWith(async () => {}), s.asInteraction());
    expect(s.replies).toHaveLength(0);
    expect(s.deferOpts).toHaveLength(0);
  });

  // The subtlest failure mode in the change, ported from the button branch's own case
  // ("router component guard" below): deferUpdate() sets i.deferred = true, and
  // daily/hooks.ts gates its hint on `!i.deferred && !i.replied` — so a guard that
  // rejected without RETURNING would let a forged select emit a real quest/season
  // followUp and, worse, burn the one-shot notifiedAt / hintedRung stamps for a message
  // nobody asked for. Counting acknowledgements (as the cases above do) cannot see this.
  //
  // The fixture deliberately isolates the SECOND guard: componentIds carries the menu
  // itself, so clickedIdIsOnMessage passes cleanly and never calls deferUpdate, while
  // 'evil' is not among the minted options ['a'], so submittedValuesAreOnMessage is the
  // one guard that rejects. That isolation is load-bearing, not incidental: if BOTH
  // guards were made to reject on the same fixture (an empty componentIds does exactly
  // that, since an absent menu fails the values check too), a return omitted from the
  // FIRST guard would fall through into the SECOND guard's own deferUpdate() call — which
  // throws InteractionAlreadyReplied on an interaction already deferred once. That crash
  // still leaves replies/notifiedAt/hintedRung all looking "safe", but for the wrong
  // reason: the outer catch's generic error reply masks the very regression this test
  // exists to catch, exactly the way the old handler used to. Isolating the LAST-checked
  // guard's rejection is what lets its own missing `return` reach postDispatch cleanly,
  // with no second guard downstream to collide with.
  //
  // The handler MUST also be a true no-op, never one that touches `i` (e.g. i.update()):
  // under the no-RETURN regression, i.deferred is already true from the guard's own
  // deferUpdate(), so a handler that replies would throw InteractionAlreadyReplied before
  // ever reaching postDispatch — masking the regression a second way. Only a handler that
  // does nothing lets the regression run all the way into postDispatch, where it fires the
  // hint and burns both stamps — which is what makes all three assertions below actually
  // fail under that regression, for the reason this comment claims.
  it('rejects before postDispatch — no phantom hint, and both one-shot stamps stay owed', async () => {
    const ctx = makeCtx();
    ctx.setNow(SEASON_1);
    getOrCreateUser(ctx, 'u1', 'u1');
    const quest = ctx.db.insert(schema.dailyQuests)
      .values({ userId: 'u1', dayKey: dayKeyUTC(ctx.now()), slot: 0, questId: 'hatch_1', issuedDefinition: QUESTS.find(q => q.id === 'hatch_1')!, baseline: 0, target: 1 })
      .returning().get();
    track(ctx, 'u1', 'eggs_hatched', 1);            // quest complete, never notified
    rollSeason(ctx, 'u1');
    track(ctx, 'u1', 'expeditions_claimed', 10);    // 50 points = season rung 1, unlocked and unclaimed
    const reg = regWith(async () => {});
    const s = fakeSelect({
      customId: 'm:pick', user: 'u1', values: ['evil'], options: ['a'], componentIds: ['m:pick'],
    });
    await routeInteraction(ctx, reg, s.asInteraction(), dailyRouterHooks);
    expect(s.replies).toHaveLength(0);
    expect(ctx.db.select().from(schema.dailyQuests)
      .where(eq(schema.dailyQuests.id, quest.id)).get()!.notifiedAt).toBeNull();
    expect(seasonView(ctx, 'u1')!.hintedRung).toBe(-1);
  });

  it('does not dispatch a select into a button handler of the same prefix', async () => {
    let button = false; let select = false;
    const registry = new ModuleRegistry([{
      name: 'm', commands: [],
      components: [{ prefix: 'm', execute: async () => { button = true; } }],
      selects: [{ prefix: 'm', execute: async () => { select = true; } }],
    }], { m: true });
    const s = fakeSelect({ customId: 'm:pick', user: 'u1', values: ['a'] });
    await routeInteraction(selCtx(), registry, s.asInteraction());
    expect(select).toBe(true);
    expect(button).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The router-level component guard (src/core/router.ts).
//
// A component interaction can be emitted straight at the gateway with any custom_id,
// anchored on any message the attacker can address, and routeInteraction dispatches on
// the customId PREFIX alone — so before this guard a forged id reached a real handler on
// a message that never carried the button, and 24 branches across 13 prefixes would
// happily i.update() somebody else's message with the attacker's content.
//
// These tests are the ONLY evidence the guard works. 92 fakeButton sites exist and only a
// handful route through routeInteraction; the other 87 call execute directly and
// scripts/test-live.ts bypasses the router by its own design, so both existing gates are
// blind to this change — a simulated version of it ran the whole suite green.
describe('router component guard', () => {
  const SEASON_1 = 690 * SEASON_DAYS * 86_400_000;   // season 1, day 1 (SEASON_EPOCH is 690)

  const guardCtx = () => {
    const ctx = makeCtx();
    ctx.db.insert(schema.users).values({ discordId: 'u1', lastCollectAt: 0, createdAt: 0 }).run();
    return ctx;
  };
  const regWith = (execute: ComponentDef['execute']) =>
    new ModuleRegistry([{ name: 'm', commands: [], components: [{ prefix: 'm', execute }] }], { m: true });

  // One rejection case: route a button through a live handler and report what happened.
  async function route(customId: string, componentIds: string[]) {
    const ctx = guardCtx();
    let ran = false;
    const b = fakeButton({ customId, user: 'u1', componentIds });
    await routeInteraction(ctx, regWith(async () => { ran = true; }), b.asInteraction());
    return { ctx, ran, b };
  }

  it('dispatches a click whose id the message actually carries', async () => {
    // componentIds is STATED here, never left to the harness default it happens to equal:
    // this case must pin the passing side against a real button set.
    const { ran, b } = await route('m:go', ['m:go']);
    expect(ran).toBe(true);
    expect(b.deferOpts).toHaveLength(0);
    expect(b.replies).toHaveLength(0);
  });

  it('rejects — and acknowledges — a forged id on a message carrying no buttons at all', async () => {
    const { ran, b } = await route('m:go', []);
    expect(ran).toBe(false);
    // No distinct text reply: that would be an oracle telling an attacker the GUARD
    // stopped him rather than the handler, and would confuse a pager double-click.
    expect(b.replies).toHaveLength(0);
    // Acknowledged, never a bare return — a bare return paints "This interaction failed"
    // after 3 seconds on every rejected click, including an innocent double-click.
    expect(b.deferOpts).toHaveLength(1);
    // And acknowledged the right WAY: deferReply() also satisfies the length-1 check
    // above but posts a public "thinking…" placeholder that never resolves — exactly the
    // UX the rejection ruling exists to prevent on an innocent pager double-click. Only
    // deferUpdate() is a silent, correct no-op.
    expect(b.deferOpts[0]).toMatchObject({ kind: 'update' });
  });

  it('rejects when the message carries a DIFFERENT id — exact equality, never a prefix match', async () => {
    const cases: Array<[string, string]> = [
      ['m:go', 'm:other'],     // the attack shape: same prefix, an action the message never had
      ['m:go', 'm:go:1'],      // clicked id is a strict prefix of the minted one
      ['m:go:1', 'm:go'],      // minted id is a strict prefix of the clicked one
    ];
    for (const [clicked, minted] of cases) {
      const { ran, b } = await route(clicked, [minted]);
      expect(ran, `clicked ${clicked} against minted ${minted}`).toBe(false);
      expect(b.deferOpts, `clicked ${clicked} against minted ${minted}`).toHaveLength(1);
    }
  });

  it('rejects before the handler can write anything', async () => {
    const ctx = guardCtx();
    const reg = regWith(async (c, i) => {
      track(c, i.user.id, 'eggs_hatched', 1);
      await i.update({ content: 'x' });
    });
    const b = fakeButton({ customId: 'm:go', user: 'u1', componentIds: [] });
    await routeInteraction(ctx, reg, b.asInteraction());
    expect(ctx.db.select().from(schema.userStats).all()).toEqual([]);
    expect(b.replies).toHaveLength(0);
  });

  // The subtlest failure mode in the change, and the same shape as its select-side twin
  // ("rejects before postDispatch" above, in the select describe block): deferUpdate()
  // sets i.deferred = true, and daily/hooks.ts gates its hint on
  // `!i.deferred && !i.replied` — so a guard that rejected without RETURNING would let a
  // forged click emit a real quest/season followUp and, worse, burn the one-shot
  // notifiedAt / hintedRung stamps for a message nobody asked for.
  //
  // The handler MUST be a true no-op, never one that touches `i` (e.g. i.update()):
  // under the no-RETURN regression, i.deferred is already true from the guard's own
  // deferUpdate(), so a handler that replies would throw InteractionAlreadyReplied
  // before ever reaching postDispatch, and the router's outer catch swallows that —
  // leaving notifiedAt and hintedRung looking "safe" for the wrong reason, and only
  // b.replies differentiating, via a crash rather than via the phantom hint this test
  // claims to catch. A true no-op handler runs harmlessly instead, so execution reaches
  // postDispatch under the regression, the hint genuinely fires, and all three
  // assertions below diverge for the reason this comment states.
  it('rejects before postDispatch — no phantom hint, and both one-shot stamps stay owed', async () => {
    const ctx = makeCtx();
    ctx.setNow(SEASON_1);
    getOrCreateUser(ctx, 'u1', 'u1');
    const quest = ctx.db.insert(schema.dailyQuests)
      .values({ userId: 'u1', dayKey: dayKeyUTC(ctx.now()), slot: 0, questId: 'hatch_1', issuedDefinition: QUESTS.find(q => q.id === 'hatch_1')!, baseline: 0, target: 1 })
      .returning().get();
    track(ctx, 'u1', 'eggs_hatched', 1);            // quest complete, never notified
    rollSeason(ctx, 'u1');
    track(ctx, 'u1', 'expeditions_claimed', 10);    // 50 points = season rung 1, unlocked and unclaimed
    const reg = regWith(async () => {});
    const b = fakeButton({ customId: 'm:go', user: 'u1', componentIds: [] });
    await routeInteraction(ctx, reg, b.asInteraction(), dailyRouterHooks);
    expect(b.replies).toHaveLength(0);
    expect(ctx.db.select().from(schema.dailyQuests)
      .where(eq(schema.dailyQuests.id, quest.id)).get()!.notifiedAt).toBeNull();
    expect(seasonView(ctx, 'u1')!.hintedRung).toBe(-1);
  });

  // Pins the guard INSIDE `if (comp)`. Hoisting it above findComponent would make the
  // router acknowledge every unclaimed customId prefix in existence — behaviour pinned
  // as a fully silent no-op since the router was written.
  it('leaves an unrouted prefix a fully silent no-op, with no acknowledgement', async () => {
    const ctx = guardCtx();
    const b = fakeButton({ customId: 'nowhere:at:all', user: 'u1', componentIds: [] });
    await routeInteraction(ctx, new ModuleRegistry([], {}), b.asInteraction());
    expect(b.replies).toHaveLength(0);
    expect(b.deferOpts).toHaveLength(0);
  });

  it('does not record guild membership on a rejected click', async () => {
    const ctx = guardCtx();
    let ran = false;
    const b = fakeButton({ customId: 'm:go', user: 'u1', guild: 'g1', componentIds: [] });
    await routeInteraction(ctx, regWith(async () => { ran = true; }), b.asInteraction());
    expect(ran).toBe(false);
    expect(ctx.db.select().from(schema.userGuilds).all()).toEqual([]);
    expect(b.deferOpts).toHaveLength(1);
  });
});

// Every id the game actually mints must survive the guard. Each id below is read back out
// of the REAL builder JSON of the payload that mints it (the
// `.toJSON().components.map(c => c.custom_id)` idiom already at tests/dex.test.ts), never
// hand-typed — a hand-typed id would prove only that the guard compares two strings
// someone wrote, not that the buttons and select menus the game ships pass it.
describe('router component guard — every live component surface still routes', () => {
  const SEASON_1 = 690 * SEASON_DAYS * 86_400_000;
  // One prefix per surface below; the handler only records, since what is under test is
  // the guard's verdict, not any module's logic.
  const PREFIXES = ['park', 'dex', 'battle', 'hatch', 'season', 'guests', 'daily', 'alert', 'top', 'hub'];

  const componentsOf = (rows: ReadonlyArray<{ toJSON(): unknown }> = []) =>
    rows.flatMap((r) => ((r.toJSON() as {
      components?: Array<{ custom_id?: string; type?: number; options?: Array<{ value: string }> }>;
    }).components ?? [])
      .filter((c): c is { custom_id: string; type?: number; options?: Array<{ value: string }> } =>
        typeof c.custom_id === 'string'));

  it('routes every customId minted by every button- or select-bearing payload in the game', async () => {
    const ctx = makeCtx();
    ctx.setNow(SEASON_1);
    const user = getOrCreateUser(ctx, 'u1', 'u1');
    Object.assign(ctx.config.modules, { expeditions: true, hatchery: true, park: true });
    rollDailyQuests(ctx, 'u1');
    rollSeason(ctx, 'u1');
    // Past the first attendance milestone (200), so /guests mints its claim button.
    ctx.db.update(schema.users).set({ attendanceHighWater: 200 })
      .where(eq(schema.users.discordId, 'u1')).run();
    // Eleven eggs: eggListPayload only mints a pager past one page.
    for (let n = 0; n < 11; n++) {
      ctx.db.insert(schema.eggs)
        .values({ userId: 'u1', rarity: 'common', source: 'expedition', obtainedAt: ctx.now() }).run();
    }
    const eggRows = ctx.db.select().from(schema.eggs).all();
    const chapters: ChaptersView = {
      progress: new Map(), ratingHighWater: 0, energy: 10, energyUpdatedAtMs: 0,
    };
    // The /top board's Visit row is built by a module-private helper, so its ids come from
    // the command's own recorded reply rather than from a direct builder call.
    ctx.db.insert(schema.parkTourShares).values({ guildId: 'g', userId: 'u1', grantId: shareId() }).run();
    const top = fakeCommand({ name: 'top', user: 'u1', guild: 'g', options: { metric: 'cash', scope: 'global' } });
    await leaderboardsModule.commands[0].execute(ctx, top.asChatInput());
    const topRows = (top.replies[0] as { components: Array<{ toJSON(): unknown }> }).components;

    const surfaces: Array<[string, Array<{ custom_id: string; type?: number; options?: Array<{ value: string }> }>]> = [
      ['/park view dashboard', componentsOf(dashboardPayload(user, 1234, { park: 'fixture', now: ctx.now(), hub: true }).components)],
      ['/park view Animals tab', componentsOf(animalsPayload(user, 3, { park: 'test' }).components)],
      ['/park view Lots tab', componentsOf(lotsPayload(user, [], 3, { park: 'test',
        buildable: [{ kind: 'carnivore_paddock', name: 'Carnivore Paddock', cost: 1000 }],
        upgradable: [{ lotId: 1, name: 'Carnivore Paddock', level: 1, cost: 5000 }],
      }).components)],
      ['/park view Prestige tab', componentsOf(prestigePayload(user, { park: 'test' }).components)],
      // hub: true here too, matching production (renderTab passes ctx.config.modules.hub
      // regardless of visit) — the mint sits inside `if (!opts.visit)`, so a visited card
      // must still mint NO hub button even with the flag on. Proves the omission is the
      // visit guard, not the flag never reaching this call.
      ['/park view visited card', componentsOf(dashboardPayload(user, 0, { visit: true, hub: true }).components)],
      ['/dex list pager', componentsOf([dexPageRow('u1', {}, 2, 5)])],
      ['/battle chapters', componentsOf(chaptersPayload('u1', 0, chapters).components)],
      ['/hatch eggs pager', componentsOf(eggListPayload(eggRows, ctx.now(), 'u1').components)],
      ['/season hub', componentsOf(seasonPayload(seasonView(ctx, 'u1')!, 'u1', 'fixture').components)],
      ['/guests view', componentsOf(guestsPayload(ctx, 'u1').components)],
      ['/daily hub', componentsOf(hubPayload(ctx, 'u1').components)],
      ['park alert DM', componentsOf(alertPayload(
        'u1',
        [{ dinoId: 1, name: 'Rexy', escapeAt: ctx.now() + 3_600_000, tier: 'last_call' }],
        { capAt: ctx.now(), pending: 1240, capHours: 8 },
        { endsAt: ctx.now() + 3 * 86_400_000, unclaimed: 2 },
        ctx.now(),
        // true: matches alert-sweep.ts's real ctx.config.modules.hub caller. 'hub' is now
        // in PREFIXES above, so this sweep covers the hub control on the alert DM too,
        // rather than only tolerating it.
        true, 'fixture', 'account',
      )!.components)],
      ['/top board', componentsOf(topRows)],
    ];

    const seen: string[] = [];
    const registry = new ModuleRegistry([{
      name: 'm', commands: [],
      components: PREFIXES.map((prefix): ComponentDef => ({
        prefix, execute: async (_c, i) => { seen.push(i.customId); },
      })),
      selects: PREFIXES.map((prefix): SelectDef => ({
        prefix, execute: async (_c, i) => { seen.push(i.customId); },
      })),
    }], { m: true });

    for (const [label, comps] of surfaces) {
      expect(comps.length, `${label} minted no components — the case would be vacuous`).toBeGreaterThan(0);
      const ids = comps.map((x) => x.custom_id);
      for (const c of comps) {
        const fake = c.type === 3
          ? fakeSelect({
              customId: c.custom_id, user: 'u1',
              values: [c.options![0]!.value], options: c.options!.map((o) => o.value),
              componentIds: ids,
            })
          : fakeButton({ customId: c.custom_id, user: 'u1', componentIds: ids });
        await routeInteraction(ctx, registry, fake.asInteraction());
        expect(seen, `${label}: ${c.custom_id} was rejected by the guard`).toContain(c.custom_id);
        expect(fake.deferOpts, `${label}: ${c.custom_id} was acknowledged instead of dispatched`).toHaveLength(0);
      }
    }
    // Whole-sweep guard: without a type-3 component somewhere in `surfaces`, everything above
    // proves only that the button half still works.
    expect(surfaces.flatMap(([, comps]) => comps).some((c) => c.type === 3),
      'no surface minted a select — the select half of this sweep would be vacuous').toBe(true);
  });
});
