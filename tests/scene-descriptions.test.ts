import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { assetImage } from '../src/core/images.js';

it.each(['banners', 'sites', 'battles'] as const)('describes the existing %s artwork without including the viewer seed', kind => {
  const names = readdirSync(resolve('assets/images', kind))
    .filter(name => name.endsWith('.webp') && !/-v\d+\.webp$/.test(name))
    .map(name => name.slice(0, -5));
  expect(names.length).toBeGreaterThan(0);
  for (const name of names) {
    const base = assetImage(kind, name)!;
    const text = base.file.description;
    expect(text, name).toBeTruthy();
    expect(text!.length, name).toBeLessThanOrEqual(180);
    expect(text, name).not.toMatch(/\.webp|attachment:|<@|https?:/);
    const seeded = assetImage(kind, name, 'private-viewer-id')!;
    expect(seeded.file.description, name).toBe(text);
    expect(seeded.url).toBe('attachment://' + seeded.file.name);
  }
  expect(assetImage(kind, 'missing-artwork')).toBeNull();
});

it('keeps the dig landscape, thumbnail and boss portrait distinct', () => {
  expect(assetImage('sites', 'coastal_dig-banner')!.file.description).toContain('rib cage');
  expect(assetImage('sites', 'coastal_dig-thumb')!.file.description).toContain('skull');
  expect(assetImage('battles', 'boss-coastal_dig-portrait')!.file.description).toContain('teeth');
});
