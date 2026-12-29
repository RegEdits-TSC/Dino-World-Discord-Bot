import { expect, it } from 'vitest';
import { assetImage, dinoImage } from '../src/core/images.js';
import { RARITY } from '../src/data/rarity.js';
import { allSpecies } from '../src/data/species/index.js';
import { preHatchPayload, revealPayload } from '../src/modules/hatchery/embeds.js';

it('describes the shell and hatch stage without exposing the seed or a future species', () => {
  for (const rarity of Object.keys(RARITY)) {
    const intact = assetImage('eggs', rarity)!.file.description;
    const cracked = assetImage('hatch', rarity + '-crack')!.file.description;
    expect(intact).toContain(rarity + ' egg');
    expect(cracked).toContain(rarity + ' egg');
    expect(cracked).toContain('split');
    expect(intact).not.toEqual(cracked);
    for (const seed of ['123456789012345678', '42', 'another']) {
      expect(assetImage('eggs', rarity, seed)!.file.description).toBe(intact);
      expect(assetImage('hatch', rarity + '-crack', seed)!.file.description).toBe(cracked);
    }
    expect(preHatchPayload(rarity, 42).files?.[0].description).toBe(intact);
  }
});

it('pairs each real portrait with the catalog name and a visual detail on either reveal layout', () => {
  for (const species of allSpecies()) {
    const portrait = dinoImage(species.id, species.archetype, species.diet)!;
    const description = portrait.file.description;
    if (portrait.file.name === species.id + '.webp') {
      expect(description, species.id).toContain(species.name);
      expect(description!.length).toBeGreaterThan(species.name.length + 12);
    } else {
      expect(description).toContain('Shared illustration');
    }
    for (const first of [true, false]) {
      const payload = revealPayload(species, 42, first);
      const embed = payload.embeds[0].toJSON();
      expect(embed.title).toContain(species.name);
      expect(embed.title).toContain(species.rarity.toUpperCase());
      expect(payload.files.find(file => file.name === portrait.file.name)?.description).toBe(description);
      expect(payload.files.every(file => !!file.description && file.description.length <= 180)).toBe(true);
    }
  }
});

it('describes shared fallback art without claiming it depicts a specific species', () => {
  const ref = dinoImage('unknown-private-label', 'tank', 'herbivore')!;
  expect(ref.file.description).toContain('Shared illustration');
  expect(ref.file.description).not.toContain('unknown-private-label');
  expect(ref.file.description).toContain('green');
  expect(dinoImage('unknown-private-label', 'missing', 'missing')).toBeNull();
});
