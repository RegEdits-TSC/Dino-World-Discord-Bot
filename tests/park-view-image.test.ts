import { shareId } from './leaderboard-guild.js';
import { describe, it, expect, beforeEach } from 'vitest';
import { AttachmentBuilder } from 'discord.js';
import { makeCtx } from './harness.js';
import { fakeCommand } from './harness.js';
import { getOrCreateUser } from '../src/modules/park/service.js';
import { dashboardPayload, withParkImage } from '../src/modules/park/embeds.js';
import { setTourSharing } from '../src/modules/park/visit.js';
import { parkModule } from '../src/modules/park/index.js';

let ctx: ReturnType<typeof makeCtx>;
beforeEach(() => { ctx = makeCtx(); });

describe('withParkImage', () => {
  it('attaches park.png and points the embed image at it', () => {
    const u = getOrCreateUser(ctx, 'a', 'A');
    const base = dashboardPayload(u, 0, { park: 'fixture' });
    const out = withParkImage(base, Buffer.from([1, 2, 3]), 'Open lot — use /build.');
    expect(out.files[0].description).toContain('/build');
    expect(out.files).toHaveLength(1);
    expect(out.embeds[0].data.image?.url).toBe('attachment://park.png');
    expect(out.components).toBe(base.components);   // Collect button preserved
  });

  // Task 7 makes dashboardPayload call attach() for the featured dino's thumbnail.
  // This function used to ASSIGN files, so that upload would have vanished on both
  // /park view branches — no error, no failing test, just a dangling attachment:// URL.
  it('keeps files the payload already carried, park.png last', () => {
    const u = getOrCreateUser(ctx, 'a', 'A');
    const base = dashboardPayload(u, 0, { park: 'fixture' });
    const existing = new AttachmentBuilder(Buffer.from([9]), { name: 'tank-herbivore.webp' });
    const out = withParkImage({ ...base, files: [existing] }, Buffer.from([1, 2, 3]), 'Herbivore Paddock level 1.');
    // Call order is upload order — several tests across the suite pin files by name.
    expect(out.files.map((f) => f.name)).toEqual(['tank-herbivore.webp', 'park.png']);
  });
});

describe('/park view', () => {
  it('always replies with exactly one embed (image or graceful text fallback)', async () => {
    getOrCreateUser(ctx, 'u1', 'U1');
    const cmd = fakeCommand({ name: 'park', sub: 'view', user: 'u1' });
    await parkModule.commands[0].execute(ctx, cmd.asChatInput());
    const reply = cmd.replies[0] as { embeds: unknown[] };
    expect(reply.embeds).toHaveLength(1);
  });

  it('viewing another park is read-only — one embed, no Collect button', async () => {
    getOrCreateUser(ctx, 'u1', 'U1');
    getOrCreateUser(ctx, 'other', 'Other');
    setTourSharing(ctx, 'g', 'other', shareId());
    const cmd = fakeCommand({ name: 'park', sub: 'view', user: 'u1', guild: 'g', options: { user: 'other' } });
    await parkModule.commands[0].execute(ctx, cmd.asChatInput());
    const reply = cmd.replies[0] as { embeds: unknown[] };
    expect(reply.embeds).toHaveLength(1);
    // Was `expect(reply.components).toBeUndefined()`. Discovery puts a Next park button
    // here, so the assertion moves to the property it was actually protecting: this
    // message must never carry the private park:collect control.
    expect(JSON.stringify(reply)).not.toContain('park:collect');
  });
});
