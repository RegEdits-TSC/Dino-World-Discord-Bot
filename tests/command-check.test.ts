import { describe, expect, it, vi } from 'vitest';
import { Routes } from 'discord.js';
import { compareCommands, readRegistrations } from '../src/core/command-check.js';
import { ALL_MODULES } from '../src/core/module-list.js';
import { ModuleRegistry } from '../src/core/modules.js';
import { loadModules } from '../src/core/config.js';

function definitions(flags = loadModules()) {
  return new ModuleRegistry(ALL_MODULES, flags).commands().map(c => c.data.toJSON());
}

const current = definitions();
const settings = {
  type: 1, name: 'settings', description: 'Settings', default_member_permissions: '32',
  options: [{ type: 1, name: 'channel', description: 'Channel', options: [
    { type: 7, name: 'room', description: 'Room', channel_types: [0, 5], required: true },
    { type: 4, name: 'units', description: 'Units', min_value: 0, max_value: 10, autocomplete: true },
    { type: 3, name: 'state', description: 'State', choices: [{ name: 'On', value: 'on' }, { name: 'Off', value: 'off' }] },
  ] }],
};

describe('read-only command comparison', () => {
  it('accepts the deployed registry with server fields, defaults and a different top-level order', () => {
    const remote = current.map(c => ({
      ...JSON.parse(JSON.stringify(c)), id: '123', version: '456', application_id: '789',
      default_member_permissions: c.default_member_permissions ?? null, nsfw: false,
      default_permission: true, dm_permission: true, name_localizations: null,
      description_localizations: null, contexts: [0, 1, 2], integration_types: [0],
    })).reverse();
    expect(remote).toHaveLength(31);
    expect(compareCommands(current, remote)).toEqual([]);
    expect(compareCommands(definitions({}), [])).toEqual(['Missing /account']);
  });

  it('detects a stale /sell option even when every registered command name matches', () => {
    const stale = structuredClone(current);
    const sell = stale.find(c => c.name === 'sell')!;
    expect(sell.options?.[0]).toMatchObject({ name: 'dino', autocomplete: true });
    Object.assign(sell.options![0], { autocomplete: false });
    expect(compareCommands(current, stale)).toEqual(['Changed /sell (options)']);
    expect(compareCommands(stale, current)).toEqual(['Changed /sell (options)']);
  });

  it('detects removals, additions and permission changes without printing remote input', () => {
    const malicious = { ...settings, name: 'foreign\ninput' };
    expect(compareCommands([settings], [malicious])).toEqual(['Missing /settings', 'Unexpected registrations: 1']);
    expect(compareCommands([settings], [{ ...settings, default_member_permissions: null }]))
      .toEqual(['Changed /settings (default_member_permissions)']);
    expect(compareCommands([settings], [{ ...settings, default_member_permissions: '0' }]))
      .toEqual(['Changed /settings (default_member_permissions)']);
    expect(compareCommands(definitions({}), current)).toEqual(['Unexpected registrations: 30']);
  });

  it('distinguishes unordered channel sets from ordered options and choices', () => {
    const changed = structuredClone(settings);
    const opts = changed.options[0].options;
    opts[0].channel_types!.reverse();
    Object.assign(opts[1], { required: false, choices: [] });
    expect(compareCommands([settings], [changed])).toEqual([]);
    opts[2].choices!.reverse();
    expect(compareCommands([settings], [changed])).toEqual(['Changed /settings (options)']);
    opts[2].choices!.reverse();
    opts.reverse();
    expect(compareCommands([settings], [changed])).toEqual(['Changed /settings (options)']);
  });

  it.each([{ required: true }, { max_value: 11 }, { min_value: undefined }, { type: 3 },
    { description: 'Changed' }, { name_localizations: { fr: 'quantité' } }])('compares nested fields %j', patch => {
    const changed = structuredClone(settings);
    Object.assign(changed.options[0].options[1], patch);
    expect(compareCommands([settings], [changed])).toEqual(['Changed /settings (options)']);
  });

  it('checks explicit contexts and installation types without assuming application defaults', () => {
    const expected = { ...settings, contexts: [0, 1], integration_types: [0] };
    expect(compareCommands([expected], [{ ...expected, contexts: [1, 0] }])).toEqual([]);
    expect(compareCommands([expected], [{ ...settings, contexts: [0] }]))
      .toEqual(['Changed /settings (contexts, integration_types)']);
  });

  it('rejects malformed responses and duplicate keys', () => {
    for (const response of [null, {}, [null], [{ name: 'x' }], [settings, settings]]) {
      expect(() => compareCommands(current, response)).toThrow();
    }
  });

  it('validates unexpected commands in both scopes before reporting drift', () => {
    for (const patch of [{ options: 'invalid' }, { options: [null] }, { nsfw: 1 },
      { options: [{ ...settings.options[0], options: [{ type: 3 }] }] }]) {
      const invalid = { ...settings, ...patch, name: 'foreign' };
      expect(() => compareCommands(current, [...current, invalid])).toThrow();
      expect(() => compareCommands(current, current, [invalid])).toThrow();
    }
  });

  it('rejects unknown Discord types even when the guild matches and the global entry is unrelated', () => {
    const other = { ...settings, name: 'foreign' };
    for (const invalid of [{ ...other, type: 999 }, { ...other, options: [{ ...settings.options[0], type: 999 }] }]) {
      expect(() => compareCommands(current, current, [invalid])).toThrow();
    }
  });

  it('counts overlapping disabled commands without printing untrusted names', () => {
    const extra = { ...settings, name: 'foreign\ninput' };
    expect(compareCommands([], [extra], [extra])).toEqual([
      'Unexpected registrations also global: 1', 'Unexpected registrations: 1',
    ]);
  });

  it('reads only global commands without a development guild', async () => {
    const get = vi.fn().mockResolvedValue(current);
    const result = await readRegistrations({ get }, '123');
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith(Routes.applicationCommands('123'), { query: new URLSearchParams({ with_localizations: 'true' }) });
    expect(compareCommands(current, result.actual, result.global)).toEqual([]);
  });

  it('checks the development guild separately and warns when a name is also global', async () => {
    const get = vi.fn().mockResolvedValueOnce([settings]).mockResolvedValueOnce(current);
    const result = await readRegistrations({ get }, '123', '456');
    expect(get).toHaveBeenCalledTimes(2);
    expect(get.mock.calls[1][0]).toBe(Routes.applicationGuildCommands('123', '456'));
    expect(compareCommands(current, result.actual, result.global)).toEqual(['Also registered globally /settings']);
  });

  it('rejects invalid identifiers before calling Discord and never treats failed reads as a match', async () => {
    const get = vi.fn().mockRejectedValue(new Error('unavailable'));
    await expect(readRegistrations({ get }, '1', '../guild')).rejects.toThrow();
    await expect(readRegistrations({ get }, 'bad')).rejects.toThrow();
    expect(get).not.toHaveBeenCalled();
    await expect(readRegistrations({ get }, '123')).rejects.toThrow('unavailable');
  });
});
