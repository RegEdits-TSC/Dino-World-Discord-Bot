import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { ApplicationCommandOptionType, ApplicationCommandType, Routes, type REST } from 'discord.js';

type Entry = Record<string, unknown>;
const translations = z.record(z.string(), z.string()).nullish();
const label = { name: z.string().min(1), name_localizations: translations };
const described = {
  ...label, description: z.string(), description_localizations: translations,
};
const numbers = z.array(z.int()).nullish();
const optionSchema = z.object({
  ...described, type: z.enum(ApplicationCommandOptionType),
  required: z.boolean().optional(), autocomplete: z.boolean().optional(),
  min_value: z.number().optional(), max_value: z.number().optional(),
  min_length: z.int().optional(), max_length: z.int().optional(),
  channel_types: numbers,
  choices: z.array(z.object({ ...label, value: z.union([z.string(), z.number()]) })).nullish(),
  get options(): z.ZodType<Entry[] | null | undefined> { return z.array(optionSchema).nullish(); },
});
const commandSchema = z.object({
  ...described, type: z.enum(ApplicationCommandType),
  default_member_permissions: z.string().regex(/^\d+$/).nullish(),
  default_permission: z.boolean().nullish(), dm_permission: z.boolean().nullish(),
  nsfw: z.boolean().optional(), contexts: numbers, integration_types: numbers,
  options: z.array(optionSchema).nullish(),
});
type Command = z.infer<typeof commandSchema>;

function index(commands: unknown): Map<string, Command> {
  if (!Array.isArray(commands)) throw new Error('Invalid command list');
  const result = new Map<string, Command>();
  // Check both scopes, including entries that have no local builder.
  for (const c of z.array(commandSchema).parse(commands)) {
    const key = c.type + ':' + c.name;
    if (result.has(key)) throw new Error('Duplicate command');
    result.set(key, c);
  }
  return result;
}

// Compare the declared slash-command contract. Discord adds IDs and defaults,
// and may return arrays in a different order for unordered sets. Option and
// choice ordering is part of what the player sees, so retain it.
function definition(c: Entry, intended: Entry): Entry {
  const fields: Entry = {
    name: c.name, description: c.description, type: c.type,
    name_localizations: c.name_localizations ?? {},
    description_localizations: c.description_localizations ?? {},
    default_member_permissions: c.default_member_permissions ?? null,
    default_permission: c.default_permission ?? true,
    nsfw: c.nsfw ?? false, dm_permission: c.dm_permission ?? true,
    options: options(c.options),
  };
  // Application defaults are external to the builders. Only compare these
  // when explicitly set on a command in this release.
  for (const key of ['contexts', 'integration_types']) {
    if (intended[key] != null) fields[key] = setValues(c[key]);
  }
  return fields;
}

function setValues(value: unknown) {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new Error('Invalid set');
  return [...value].sort();
}

function options(value: unknown): Entry[] {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new Error('Invalid options');
  return value.map(o => ({
    type: o.type, name: o.name, description: o.description,
    name_localizations: o.name_localizations ?? {},
    description_localizations: o.description_localizations ?? {},
    required: o.required ?? false, autocomplete: o.autocomplete ?? false,
    min_value: o.min_value, max_value: o.max_value,
    min_length: o.min_length, max_length: o.max_length,
    channel_types: setValues(o.channel_types),
    choices: (o.choices ?? []).map((choice: Entry) => ({
      name: choice.name, value: choice.value, name_localizations: choice.name_localizations ?? {},
    })),
    options: options(o.options),
  }));
}

export function compareCommands(expected: unknown, actual: unknown, global?: unknown): string[] {
  const local = index(expected);
  const remote = index(actual);
  const differences: string[] = [];
  for (const [key, command] of local) {
    const registered = remote.get(key);
    if (!registered) {
      differences.push('Missing /' + command.name);
      continue;
    }
    const wanted = definition(command, command);
    const found = definition(registered, command);
    const fields = Object.keys(wanted).filter(k => !isDeepStrictEqual(wanted[k], found[k]));
    if (fields.length) differences.push('Changed /' + command.name + ' (' + fields.join(', ') + ')');
  }
  // Only print names from checked-in builders. Unknown remote strings may
  // contain private text or terminal controls.
  const extra = [...remote.keys()].filter(key => !local.has(key)).length;
  if (extra) differences.push('Unexpected registrations: ' + extra);
  if (global !== undefined) {
    const globals = index(global);
    let unknownOverlaps = 0;
    for (const key of remote.keys()) {
      if (!globals.has(key)) continue;
      const cmd = local.get(key);
      if (cmd) differences.push('Also registered globally /' + cmd.name);
      else unknownOverlaps++;
    }
    if (unknownOverlaps) differences.push('Unexpected registrations also global: ' + unknownOverlaps);
  }
  return differences.sort();
}

export async function readRegistrations(rest: Pick<REST, 'get'>, app: string, guild?: string) {
  if (!/^\d{1,20}$/.test(app) || (guild !== undefined && !/^\d{1,20}$/.test(guild))) {
    throw new Error('Invalid registration scope');
  }
  const get = (route: ReturnType<typeof Routes.applicationCommands> | ReturnType<typeof Routes.applicationGuildCommands>) =>
    rest.get(route, { query: new URLSearchParams({ with_localizations: 'true' }) });
  const global = await get(Routes.applicationCommands(app));
  if (!guild) return { actual: global, global: undefined };
  return { actual: await get(Routes.applicationGuildCommands(app, guild)), global };
}
