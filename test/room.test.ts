import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createImager } from '../src/app';
import { MemberType, type Bitmap, type CastMemberSlot } from '../src/director/index';
import type { FurniCast } from '../src/render';
import { roomKit, roomScene, type RoomScene } from '../src/room';

// A made-up room (the hotel's own casts aren't part of this repository): 32 px tiles, 16 px a height level.
const LAYOUT = `<roomdata>
[#offsetx: 100, #offsety: 50, #factorx: 32, #factory: 16, #factorh: 16]
</roomdata>
<rect>
[10, 20, 730, 480]
</rect>
<elements>
[#member: "floor", #media: #bitmap, #locH: 0, #locV: 0, #ink: 0]
[#member: "click", #media: #shape, #locH: 0, #locV: 0]
[#member: "floor", #id: "splash0", #media: #bitmap, #locH: 500, #locV: 500, #ink: 0]
[#member: "water", #media: #bitmap, #locH: 30, #locV: 30, #ink: 9]
[#member: "lamp", #media: #bitmap, #locH: 60, #locV: 0, #ink: 33, #blend: 50, #locZ: 9000]
[#member: "poster", #media: #bitmap, #locH: 0, #locV: 0]
</elements>`;

type Picture = { width: number; height: number; argb: (x: number, y: number) => number };
const plain = (width: number, height: number, colour: number): Picture => ({ width, height, argb: () => (0xff000000 | colour) >>> 0 });

/** A cast with these members in this order, fields as texts and 32-bit pictures registered at their top left. */
function cast(members: [string, string | Picture][]): FurniCast {
  const slots = members.map(([name, media], i) => ({ slot: i + 1, media, member: { name, memberType: typeof media === 'string' ? MemberType.Text : MemberType.Bitmap, specificData: new Uint8Array([128, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 32]) } }));
  const file = {
    members: slots,
    config: { directorVersion: 1200 },
    mediaSectionId: (s: { slot: number }) => s.slot,
    file: {
      getChunkData: (slot: number) => {
        const text = new TextEncoder().encode(slots[slot - 1]!.media as string);
        const out = new Uint8Array(12 + text.length);
        new DataView(out.buffer).setInt32(0, 12);
        new DataView(out.buffer).setInt32(4, text.length);
        out.set(text, 12);
        return out;
      },
    },
    decodeBitmapMember: (s: { media: Picture }): Bitmap => {
      const { width, height, argb } = s.media;
      return { width, height, bitDepth: 32, nativeAlpha: false, paletteIndices: null, argb: Uint32Array.from({ length: width * height }, (_, i) => argb(i % width, Math.floor(i / width))) };
    },
  };
  return { file, names: new Map(slots.map((s) => [s.member.name.toLowerCase(), { slot: s as unknown as CastMemberSlot, flip: false }])) } as unknown as FurniCast;
}

const room = () => cast([
  ['test.room', LAYOUT],
  ['floor', plain(200, 100, 0x808080)],
  ['water', plain(20, 10, 0x0000ff)],
  ['water_mask', { width: 20, height: 10, argb: (x) => (x < 10 ? 0xff000000 : 0xffffffff) }],
  ['lamp', plain(8, 8, 0xc86400)],
  ['bar_a_0_1_1_2_0', plain(12, 20, 0x00ff00)],
  ['bar_a_0_2_0', plain(12, 20, 0xff0000)],
  ['bar_b_0_2_0', plain(12, 6, 0xffff00)],
  ['bar.props', '["b": [#zshift: [0, 0, 1500], #ink: 0]]'],
  ['Table_a_0_1_2_0', plain(20, 8, 0x0000ff)],
  ['Table_sd', plain(4, 4, 0x000000)],
  ['memberalias.index', 'Bar_a_0_4_0=bar_a_0_2_0*\rBar_b_0_4_0=bar_b_0_2_0*'],
]);

/** The scene's colour at a point, slices in order. */
function at(scene: RoomScene, x: number, y: number) {
  let out: number[] = [0, 0, 0];
  for (const s of scene.slices) {
    const i = ((y - s.y) * s.width + x - s.x) * 4;
    if (x < s.x || y < s.y || x >= s.x + s.width || y >= s.y + s.height || !s.rgba[i + 3]) continue;
    const c = [...s.rgba.slice(i, i + 3)];
    out = s.add ? out.map((v, n) => Math.min(255, v + c[n]!)) : c;
  }
  return out;
}

describe('roomScene', () => {
  it('has the room\'s geometry, moved with the picture\'s corner', () => {
    const scene = roomScene([room()], 'test', [])!;
    // the floor's corner is at (10, 20) on the stage and (0, 0) in the picture
    expect(scene).toMatchObject({ zoom: 32, heightFactor: 16, offsetX: 90, offsetY: 30, width: 200, height: 100, missing: ['poster'] });
  });

  it('leaves out shapes and the pools\' splashes, and cuts Mask ink by the next member', () => {
    const scene = roomScene([room()], 'test', [])!;
    expect(at(scene, 35, 35)).toEqual([0, 0, 255]);
    expect(at(scene, 45, 35)).toEqual([128, 128, 128]);
  });

  it('keeps light in a slice of its own, to be added', () => {
    const scene = roomScene([room()], 'test', [])!;
    const light = scene.slices.filter((s) => s.add);
    expect(light).toHaveLength(1);
    expect([...light[0]!.rgba.slice(0, 4)]).toEqual([100, 50, 0, 255]);
    expect(at(scene, 62, 2)).toEqual([228, 178, 128]);
  });

  it('puts furniture on its tile, and its layers in front of and behind a Habbo by depth', () => {
    const scene = roomScene([room()], 'test', [{ sprite: 'bar', x: 2, y: 1, z: 1, rotation: 2 }])!;
    // tile (2, 1) one level up: 16 px right of tile (0, 0), 24 px down for the tile, 16 up for the level
    const [bar, front] = scene.slices.filter((s) => s.z >= 4002 && !s.add);
    expect([bar!.x, bar!.y, bar!.width, bar!.height, bar!.z]).toEqual([106, 38, 12, 20, 4002]);
    // layer b's zshift 1500 puts it in front of the next tile's Habbo too (depth 1000 * (x + y + 1) + 2)
    expect([front!.height, front!.z]).toEqual([6, 6002]);
  });

  it('names furniture it has no picture for, and skips what the hotel hides far above the room', () => {
    const scene = roomScene([room()], 'test', [{ sprite: 'sofa', x: 1, y: 1, z: 0, rotation: 0 }, { sprite: 'mask', x: 1, y: 1, z: 100000, rotation: 0 }])!;
    expect(scene.missing).toEqual(['poster', 'sofa']);
  });

  it('is one picture when flat, and nothing without the layout', () => {
    expect(roomScene([room()], 'test', [{ sprite: 'bar', x: 2, y: 1, z: 1, rotation: 2 }], true)!.slices).toHaveLength(1);
    expect(roomScene([room()], 'other', [])).toBeNull();
  });
});

describe('roomKit', () => {
  const kit = (items: Parameters<typeof roomKit>[2] = []) => roomKit([room()], 'test', items)!;

  it('has the room\'s own sprites one by one, in roomScene\'s place', () => {
    const { offsetX, offsetY, width, height, elements } = kit();
    expect({ offsetX, offsetY, width, height }).toEqual({ offsetX: 90, offsetY: 30, width: 200, height: 100 });
    expect(elements.map((e) => [e.x, e.y, e.z, e.add])).toEqual([[0, 0, 0, false], [30, 30, 3, false], [60, 0, 9000, true]]);
  });

  it('lists the furniture the casts can draw, with what each rotation looks like', () => {
    const [bar, table] = kit().furniture;
    expect(bar).toMatchObject({ sprite: 'bar', directions: [2, 4], widths: [] });
    // turned to 0 or 1 the client goes on to the next picture it has
    expect([bar!.look['0'], bar!.look['1'], bar!.look['2']]).toEqual([bar!.look['2'], bar!.look['2'], bar!.look['2']]);
    expect(bar!.look['4']).not.toBe(bar!.look['2']);
    expect(table).toMatchObject({ sprite: 'Table', directions: [], widths: [1], look: { w1: 0 } });
  });

  it('places a piece\'s layers from its tile, as roomScene draws it', () => {
    const { offsetX, offsetY, zoom, heightFactor, furniture } = kit();
    const [a, b] = furniture[0]!.looks[furniture[0]!.look['2']!]!;
    const x = offsetX + (2 - 1) * (zoom / 2) + a!.x, y = offsetY + (2 + 1) * (zoom / 4) - heightFactor + a!.y;
    expect([x, y, a!.width, a!.height, a!.z]).toEqual([106, 38, 12, 20, 0]);
    expect(b!.z).toBe(1500);
  });

  it('has every look a mirrored piece needs: roomScene draws it as that look turned over in its tile', () => {
    // a kiosk drawn from one side only, 12 wide with its left half red
    const oneWay = () => cast([
      ['test.room', LAYOUT],
      ['floor', plain(200, 100, 0x808080)],
      ['kiosk_a_0_4_0', { width: 12, height: 20, argb: (x) => (x < 6 ? 0xffff0000 : 0xff0000ff) }],
    ]);
    const [kiosk] = roomKit([oneWay()], 'test', [])!.furniture, [own] = kiosk!.looks[kiosk!.look['4']!]!;
    const item = { sprite: 'kiosk', x: 2, y: 1, z: 0, rotation: 2 };
    const plainScene = roomScene([oneWay()], 'test', [item])!, scene = roomScene([oneWay()], 'test', [{ ...item, mirrored: true }])!;
    const tile = scene.offsetX + 16, y = scene.offsetY + 24 + own!.y + 5, left = tile + scene.zoom - own!.x - own!.width;
    expect([at(scene, left + 1, y), at(scene, left + 11, y), at(scene, left - 1, y)]).toEqual([[0, 0, 255], [255, 0, 0], [128, 128, 128]]);
    // without the flag the client takes the next picture it has, as it is
    expect([at(plainScene, tile + own!.x + 1, y), at(plainScene, tile + own!.x + 11, y)]).toEqual([[255, 0, 0], [0, 0, 255]]);
  });

  it('names what is in the room without a picture, also a piece with only a shadow at that width', () => {
    expect(kit([{ sprite: 'Table', x: 3, y: 3, z: 0, rotation: 0, extra: true }]).missing).toEqual(['poster', 'Table']);
    expect(roomKit([room()], 'other', [])).toBeNull();
  });
});

describe('POST /room', () => {
  let server: Server;
  let url: string;
  beforeAll(async () => {
    server = createServer(createImager({ assets: 'samples' }).handle);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/room`;
  });
  afterAll(() => {
    server.close();
  });
  const post = async (body: string) => (await fetch(url, { method: 'POST', body })).status;

  it.each([
    ['not JSON', '{'],
    ['no layout', '{"casts":"hh_room_x"}'],
    ['a path as a cast', '{"casts":"../secret","layout":"x"}'],
    ['a sprite that isn\'t a name', '{"casts":"hh_room_x","layout":"x","items":[{"sprite":"../a","x":1,"y":1}]}'],
    ['a tile far outside', '{"casts":"hh_room_x","layout":"x","items":[{"sprite":"a","x":1e9,"y":1}]}'],
  ])('refuses %s', async (_, body) => {
    expect(await post(body)).toBe(400);
  });

  it('answers 404 for a room whose casts it doesn\'t have', async () => {
    expect(await post('{"casts":"hh_room_x","layout":"x"}')).toBe(404);
    expect((await fetch(url)).status).toBe(404);
  });
});
