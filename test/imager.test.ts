import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { PNG } from 'pngjs';
import { readFile } from 'node:fs/promises';
import { createImager } from '../src/app';
import { createRenderer } from '../src/imager';

// The service over the casts in samples/ (three furni and the Habbo casts).
let server: Server;
let base: string;

beforeAll(async () => {
  const imager = createImager({ assets: 'samples' });
  server = createServer((req, res) => void imager.handle(req, res)).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
});

async function get(path: string) {
  const res = await fetch(base + path);
  return { status: res.status, type: res.headers.get('content-type'), body: Buffer.from(await res.arrayBuffer()) };
}

/** Width, height and a hash of the pixels, so an encoder change doesn't count but a drawing change does. */
function pixels(body: Buffer) {
  const png = PNG.sync.read(body);
  return [png.width, png.height, createHash('sha1').update(png.data).digest('hex').slice(0, 16)];
}

describe('furni', () => {
  // Pixel hashes of the pictures as drawn when this repository was made (identical to the renderer it came from).
  it.each([
    ['sprite=chair_norja', 47, 61, '243433b1812797c1'],
    ['sprite=chair_norja&colors=%23FF0000&direction=4&shadow=1', 54, 63, '28402bf344b87058'],
    ['sprite=chair_norja&icon=1', 23, 30, '25ab568a0305fe0b'],
    ['sprite=hc_lmp&state=1', 62, 94, '022f8d16cdedc763'],
    ['sprite=poster20&wall=rightwall', 52, 89, 'd124d93f370e298a'],
    // a hotel colour: the chair's seat and back (layers c and d)
    ['sprite=chair_norja*6&colors=%23FFFFFF,%23FFFFFF,%235EAAF8,%235EAAF8', 47, 61, '2c6c05da917ce11f'],
    // 32 px: from the class's own hh_furni_xx_s_<class> cast
    ['sprite=chair_norja&small=1&direction=4&shadow=1', 28, 31, 'b8ad5f8df38f00e8'],
    ['sprite=rare_dragonlamp*0&colors=%23FFFFFF,%23FA2D00,%23FA2D00,%23FFFFFF,%23FFFFFF,%23FFFFFF,%23FFFFFF&small=1&state=0', 30, 38, 'a52bccc3223317a6'],
    ['sprite=poster20&small=1&wall=rightwall', 27, 46, 'feef5433e150ba7a'],
  ])('%s', async (query, width, height, hash) => {
    const res = await get(`/furni?${query}`);
    expect(res.status).toBe(200);
    expect(res.type).toBe('image/png');
    expect(pixels(res.body)).toEqual([width, height, hash]);
  });

  it('part colours change the picture', async () => {
    const plain = await get('/furni?sprite=chair_norja');
    const red = await get('/furni?sprite=chair_norja&colors=%23FF0000');
    expect(pixels(red.body)[2]).not.toBe(pixels(plain.body)[2]);
  });

  const dragon = 'sprite=rare_dragonlamp*0&colors=%23FFFFFF,%23FA2D00,%23FA2D00,%23FFFFFF,%23FFFFFF,%23FFFFFF,%23FFFFFF';

  it('the dragon lamp: still when off, its flame animated when lit', async () => {
    const off = await get(`/furni?${dragon}&state=0`);
    expect(pixels(off.body)).toEqual([60, 76, 'c9ac4f39dffbdf02']);
    const lit = await get(`/furni?${dragon}&anim=1`);
    expect(lit.status).toBe(200);
    expect(lit.body.includes(Buffer.from('acTL'))).toBe(true);
    const small = await get(`/furni?${dragon}&anim=1&small=1`);
    expect(small.body.includes(Buffer.from('acTL'))).toBe(true);
  });

  it('a lit lamp is an animated PNG', async () => {
    const res = await get('/furni?sprite=hc_lmp&anim=1');
    expect(res.status).toBe(200);
    expect(res.body.subarray(1, 4).toString()).toBe('PNG');
    expect(res.body.includes(Buffer.from('acTL'))).toBe(true);
  });

  it('format=gif gives a GIF', async () => {
    const still = await get('/furni?sprite=poster20&format=gif&bg=FFFFFF');
    expect(still.type).toBe('image/gif');
    expect(still.body.subarray(0, 6).toString()).toBe('GIF89a');
    const moving = await get('/furni?sprite=hc_lmp&anim=1&format=gif');
    expect(moving.body.subarray(0, 6).toString()).toBe('GIF89a');
  });

  it('answers 404 for furni it has no cast for, 400 for names that are not furni names', async () => {
    expect((await get('/furni?sprite=throne')).status).toBe(404);
    expect((await get('/furni?sprite=poster999')).status).toBe(404);
    expect((await get('/furni?sprite=../../etc/passwd')).status).toBe(400);
    expect((await get('/furni')).status).toBe(400);
  });
});

describe('service', () => {
  it('reports health', async () => {
    const res = await get('/health');
    expect(res.status).toBe(200);
    expect(res.body.toString()).toMatch(/^ok \d+ casts$/);
  });

  it('answers 404 for other paths', async () => {
    expect((await get('/nope')).status).toBe(404);
  });

  it('answers 502 when a cast can not be read', async () => {
    const imager = createImager({ assets: 'samples', peopleCasts: ['dcr/missing.cct'] });
    const broken = createServer((req, res) => void imager.handle(req, res)).listen(0, '127.0.0.1');
    await new Promise((resolve) => broken.once('listening', resolve));
    const res = await fetch(`http://127.0.0.1:${(broken.address() as AddressInfo).port}/avatar?figure=1500118001275343000521525`);
    broken.close();
    expect(res.status).toBe(502);
  });
});

describe('avatar', () => {
  const figure = '1500118001275343000521525';

  it.each([
    [`figure=${figure}`, 64, 110, '7b7af2a70b79a9b1'],
    [`figure=${figure}&size=s&direction=4&action=wav&gesture=sml`, 32, 55, 'f731496ecf0c4efb'],
    [`figure=${figure}&head=1&size=l`, 66, 70, '0881743e678773eb'],
    [`figure=${figure}&crr=5&action=crr&direction=3`, 64, 110, 'f11360b5a237b775'],
  ])('%s', async (query, width, height, hash) => {
    const res = await get(`/avatar?${query}`);
    expect(res.status).toBe(200);
    expect(pixels(res.body)).toEqual([width, height, hash]);
  });

  it('dances as an animated PNG', async () => {
    const res = await get(`/avatar?figure=${figure}&dance=2`);
    expect(res.status).toBe(200);
    expect(res.body.includes(Buffer.from('acTL'))).toBe(true);
  });

  // Patrick's lobby bot Albert, in the bot format (part=model/colour), without his room's casts (not in samples/)
  const bot = 'sd=001&sh=003/41,41,41&lg=006/51,51,51&ch=202/139,24,32&lh=001/255,210,179&rh=001/255,210,179&hd=001/255,204,153&ey=001&fc=001/255,204,153&hr=203/97,62,32&ls=002/139,24,32&rs=002/139,24,32&bd=001/255,204,153';

  it('draws a bot figure (the client bot format) at 64 px, and at 32 px with size=s', async () => {
    const big = await get(`/avatar?figure=${encodeURIComponent(bot)}&direction=2`);
    expect(big.status).toBe(200);
    expect(pixels(big.body).slice(0, 2)).toEqual([64, 110]);
    const small = await get(`/avatar?figure=${encodeURIComponent(bot)}&size=s&raw=1`);
    expect(pixels(small.body).slice(0, 2)).toEqual([32, 62]);
  });

  it('turns a player look into a bot figure that draws the same Habbo', async () => {
    const res = await get(`/convert?figure=${figure}`);
    expect(res.status).toBe(200);
    const bot = JSON.parse(res.body.toString()).figure as string;
    expect(bot).toMatch(/^sd=001\/0&hr=\d{3}\/\d+,\d+,\d+&/);
    expect((await get(`/avatar?figure=${encodeURIComponent(bot)}`)).status).toBe(200);
    expect((await get('/convert?figure=123')).status).toBe(400);
  });

  it('lists the parts a room can dress a bot in', async () => {
    const res = await get('/parts?size=s');
    expect(res.status).toBe(200);
    const json = JSON.parse(res.body.toString());
    expect(json.size).toBe('s');
    expect(json.parts.hr.length).toBeGreaterThan(10);
    expect(json.parts.hr[0]).toHaveProperty('players');
    expect(json).toHaveProperty('heightFactor', null); // no room casts in the samples: no layout
    expect(json.colours.ch.length).toBeGreaterThan(5);
    expect(json.colours.ch[0]).toMatch(/^#[0-9A-F]{6}$/);
    expect((await get('/parts?casts=../etc')).status).toBe(400);
  });

  it('answers 400 without a figure, 404 for figures it does not draw', async () => {
    expect((await get('/avatar')).status).toBe(400);
    expect((await get('/avatar?figure=hd-180-1.ch-210-66')).status).toBe(404); // not a 2006 figure
  });
});

describe('memory', () => {
  /** How often each cast is read when the same three furni are drawn twice. */
  async function reads(maxCastBytes?: number) {
    const read: string[] = [];
    const renderer = createRenderer(async (path) => {
      const bytes = await readFile(`samples/${path}`).catch(() => null);
      if (bytes && path.startsWith('hof_furni/')) read.push(path);
      return bytes;
    }, { maxCastBytes });
    const pictures: string[] = [];
    for (let i = 0; i < 2; i++) for (const sprite of ['chair_norja', 'hc_lmp', 'chair_norja']) {
      const picture = await renderer.render('/furni', new URLSearchParams({ sprite }));
      pictures.push(createHash('sha1').update(JSON.stringify(picture)).digest('hex'));
    }
    return { read, pictures };
  }

  it('keeps casts until they take more than maxCastBytes, and draws the same either way', async () => {
    const kept = await reads(), dropped = await reads(1);
    expect(kept.read).toHaveLength(2);
    expect(dropped.read.length).toBeGreaterThan(2);
    expect(dropped.pictures).toEqual(kept.pictures);
  });
});
