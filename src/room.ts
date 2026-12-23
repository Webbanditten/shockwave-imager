/**
 * A public room as the client builds it, from the room's own casts: its `<layout>.room` field (fuse_client "Visualizer
 * Instance Class" buildVisual: one sprite per element, at #locH/#locV plus the layout's #rect origin, stacked by #locZ
 * or, without one, by its place in the list) and the room's furniture (hh_furni_classes "Passive Object Class": layers
 * `<class>_<a, b, ...>_0[_<w>_<l>]_<direction>_0`, ink and blend from `<class>.props`, the shadow `<class>_sd`), with
 * hh_room's "Room Geometry Class" for where a tile is.
 *
 * For an editor that puts Habbos into the room, the scene comes in slices: a Habbo on tile (x, y) stands at depth
 * 1000 * (x + y + 1) + 2 (plus 1000 per height level in a 64 px room), so everything between two such depths is one
 * picture. Draw the slices in order and a Habbo before the first slice whose z is above its own: it then stands behind
 * the counter and in front of the wall, as in the hotel. Light layers (Add ink) are slices of their own (`add`).
 *
 * For an editor that moves the furniture too, roomKit gives the parts instead: the layout's own sprites one by one, and
 * every piece of furniture the casts can draw, in all its directions, its layers placed relative to its tile.
 */
import { MemberType, type Bitmap, type CastMemberSlot } from './director/index';
import { lingoValue, prop, type LingoValue } from './lingo-value';
import { Canvas, decode, drawLayer, fieldText, type Decoded, type FurniCast, type Layer } from './render';

/** A piece of the room's own furniture (Kepler: public_items without the invisible ones). */
export interface RoomItem {
  sprite: string;
  x: number;
  y: number;
  z: number;
  rotation: number;
  /** sent with a second number (" 2"): the client reads the rotation as the piece's width, 2 as its length */
  extra?: boolean;
  /** drawn from the picture of the way its mirror image faces (4 for 2, 0 for 6), turned over */
  mirrored?: boolean;
}

export interface RoomGeometry {
  /** #factorx: a tile's width in pixels, 32 or 64 */
  zoom: number;
  /** #factorh: pixels one height level lifts a tile */
  heightFactor: number;
  /** where tile (0, 0) at height 0 has its left corner */
  offsetX: number;
  offsetY: number;
}

export interface RoomSlice {
  x: number;
  y: number;
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
  /** its depth: a Habbo with a depth of at least this is drawn after it */
  z: number;
  /** light: add it to what is below (canvas 'lighter') */
  add: boolean;
}

export interface RoomScene extends RoomGeometry {
  width: number;
  height: number;
  slices: RoomSlice[];
  /** furniture and elements the casts have no picture for */
  missing: string[];
}

/** One layer of a piece of furniture: where its picture is from its tile's left corner (at the middle of the tile's
 *  height, lifted by the piece's height), and its depth above the tile's 1000 * (x + y + 1) (+ 1000 * z at zoom 64). */
export type KitLayer = RoomSlice;

export interface KitPiece {
  sprite: string;
  /** the rotations it has a picture of its own for */
  directions: number[];
  /** for a piece sent with `extra`: the widths (its rotation) it has pictures for */
  widths: number[];
  /** what each rotation (0 to 7), or width with `extra` ("w1", "w2", ...), looks like: an index into `looks` */
  look: Record<string, number>;
  looks: KitLayer[][];
}

export interface RoomKit extends RoomGeometry {
  width: number;
  height: number;
  /** the layout's own sprites, back to front, each with its exact depth */
  elements: RoomSlice[];
  furniture: KitPiece[];
  missing: string[];
}

interface Named {
  cast: FurniCast;
  slot: CastMemberSlot;
  flip: boolean;
}

interface Sprite {
  layer: Layer;
  /** where its registration point is */
  locX: number;
  locY: number;
  z: number;
  order: number;
}

const ADD = 33;

/** All the casts' members under one name table, as the client's Resource Manager has them (later casts win). */
function nameTable(casts: FurniCast[]): Map<string, Named> {
  const names = new Map<string, Named>();
  for (const cast of casts) {
    for (const slot of cast.file.members) if (slot.member.name) names.set(slot.member.name.toLowerCase(), { cast, slot, flip: false });
    for (const line of (fieldText(cast, 'memberalias.index') ?? '').split(/[\r\n]+/)) {
      const eq = line.indexOf('=');
      if (eq <= 0 || line.length <= 2) continue;
      let target = line.slice(eq + 1).trim();
      const flip = target.endsWith('*');
      if (flip) target = target.slice(0, -1);
      const entry = names.get(target.toLowerCase());
      if (!entry || entry.flip) continue;
      names.set(line.slice(0, eq).trim().toLowerCase(), { ...entry, flip });
    }
  }
  return names;
}

const num = (v: LingoValue, or = 0) => (v === undefined ? or : Number(v) || 0);

/** The lines between `<tag>` and `</tag>` of a layout field, each a Lingo value. */
function section(text: string, tag: string): LingoValue[] {
  const open = text.indexOf(`<${tag}>`);
  const close = text.indexOf(`</${tag}>`);
  if (open < 0 || close < open) return [];
  return text
    .slice(open + tag.length + 2, close)
    .split(/[\r\n]+/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map(lingoValue)
    .filter((v) => v !== undefined);
}

function layoutText(casts: FurniCast[], layout: string): string | undefined {
  for (let i = casts.length - 1; i >= 0; i--) {
    const text = fieldText(casts[i]!, `${layout}.room`);
    if (text) return text;
  }
  return undefined;
}

/** A layout's roomdata: where its tiles are. Undefined when the casts have no such layout. */
export function roomGeometry(casts: FurniCast[], layout: string): RoomGeometry | undefined {
  const text = layoutText(casts, layout);
  const data = text === undefined ? undefined : section(text, 'roomdata')[0];
  if (!data) return undefined;
  return { zoom: num(prop(data, 'factorx'), 64) === 32 ? 32 : 64, heightFactor: num(prop(data, 'factorh'), 32), offsetX: num(prop(data, 'offsetx')), offsetY: num(prop(data, 'offsety')) };
}

/** The bitmap at another size, or upside down (elements may stretch their member), its registration point with it. */
function resized(d: Decoded, width: number, height: number, flipV: boolean): Decoded {
  const b = d.bitmap;
  if (width === b.width && height === b.height && !flipV) return d;
  const argb = new Uint32Array(width * height);
  const paletteIndices = b.paletteIndices ? new Uint8Array(width * height) : null;
  for (let y = 0; y < height; y++) {
    const sy = Math.min(b.height - 1, Math.floor(((flipV ? height - 1 - y : y) * b.height) / height));
    for (let x = 0; x < width; x++) {
      const si = sy * b.width + Math.min(b.width - 1, Math.floor((x * b.width) / width));
      argb[y * width + x] = b.argb[si]!;
      if (paletteIndices) paletteIndices[y * width + x] = b.paletteIndices![si]!;
    }
  }
  const regY = Math.round((d.regY * height) / b.height);
  const bitmap: Bitmap = { ...b, width, height, argb, paletteIndices };
  return { ...d, bitmap, regX: Math.round((d.regX * width) / b.width), regY: flipV ? height - regY : regY };
}

/** Mask ink: only where the next member of the cast is dark, the two laid registration point on registration point
 *  (the pools' water, a plain rectangle cut to the pool's edge). */
function masked(d: Decoded, mask: Decoded): Decoded {
  const { width, height, argb } = d.bitmap;
  const m = mask.bitmap, dx = mask.regX - d.regX, dy = mask.regY - d.regY;
  const out = new Uint32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const mx = x + dx, my = y + dy;
      if (mx < 0 || my < 0 || mx >= m.width || my >= m.height) continue;
      const c = m.argb[my * m.width + mx]!;
      const alpha = 255 - Math.round((((c >> 16) & 255) + ((c >> 8) & 255) + (c & 255)) / 3);
      out[y * width + x] = ((alpha << 24) | (argb[y * width + x]! & 0xffffff)) >>> 0;
    }
  }
  return { ...d, bitmap: { ...d.bitmap, argb: out, nativeAlpha: true } };
}

function colour(v: LingoValue): number | undefined {
  const m = typeof v === 'string' ? /^#?([0-9a-f]{6})$/i.exec(v) : null;
  const c = m ? parseInt(m[1]!, 16) : 0xffffff;
  return c === 0xffffff ? undefined : c;
}

/** The layout's own sprites. Clickable shapes, the tile highlighter, the billboard's placeholders
 *  and the pools' splashes (hidden until someone jumps) aren't drawn. */
function elementSprites(text: string, names: Map<string, Named>, missing: Set<string>): Sprite[] {
  const rect = section(text, 'rect')[0];
  const [left, top] = Array.isArray(rect) ? [num(rect[0]), num(rect[1])] : [0, 0];
  const out: Sprite[] = [];
  section(text, 'elements').forEach((e, i) => {
    const name = String(prop(e, 'member') ?? '');
    const id = String(prop(e, 'id') ?? '');
    const blend = num(prop(e, 'blend'), 100);
    if (!name || prop(e, 'media') !== 'bitmap' || prop(e, 'type') === 'hiliter' || id === 'hiliter' || /^splash/i.test(id) || blend <= 0) return;
    const found = names.get(name.toLowerCase());
    if (!found || found.slot.member.memberType !== MemberType.Bitmap) return void missing.add(name);
    let decoded = decode(found.cast, found.slot);
    if (!decoded) return;
    let ink = num(prop(e, 'ink'), 8);
    if (ink === 9) {
      const next = found.cast.file.members.find((m) => m.slot === found.slot.slot + 1);
      const mask = next && next.member.memberType === MemberType.Bitmap ? decode(found.cast, next) : undefined;
      if (mask) {
        decoded = masked(decoded, mask);
        ink = 0;
      }
    }
    const width = Math.max(1, num(prop(e, 'width'), decoded.bitmap.width)), height = Math.max(1, num(prop(e, 'height'), decoded.bitmap.height));
    const locZ = prop(e, 'locz');
    out.push({
      layer: {
        name, decoded: resized(decoded, width, height, num(prop(e, 'flipv')) === 1), flip: found.flip !== (num(prop(e, 'fliph')) === 1),
        ink, blend, bgColor: colour(prop(e, 'bgcolor')), z: 0, order: i, shiftX: 0, shiftY: 0, xFactor: 0,
      },
      locX: num(prop(e, 'loch')) + left,
      locY: num(prop(e, 'locv')) + top,
      z: locZ === undefined ? i : Math.round(num(locZ)),
      order: i,
    });
  });
  return out;
}

/** A piece of furniture's sprites (Passive Object Class solveMembers + updateLocation). */
function itemSprites(item: RoomItem, names: Map<string, Named>, g: RoomGeometry, order: number): Sprite[] {
  const cls = item.sprite;
  const bitmap = (name: string) => {
    const e = names.get(name.toLowerCase());
    return e && e.slot.member.memberType === MemberType.Bitmap ? e : undefined;
  };
  const propsEntry = names.get(`${cls}.props`.toLowerCase());
  const props = propsEntry ? lingoValue(fieldText(propsEntry.cast, `${cls}.props`) ?? '[:]') : undefined;
  const dims = item.extra ? `_${item.rotation}_2` : '';
  const mirrored = !!item.mirrored && !item.extra;
  let direction = item.extra ? undefined : (((mirrored ? 6 - item.rotation : item.rotation) % 8) + 8) % 8;
  const member = (letter: string, dir: number | undefined) =>
    bitmap(`${cls}_${letter}_0${dims}${dir === undefined ? '' : `_${dir}`}_0`) ?? bitmap(`${cls}_${letter}_0${dims}_0_0`);
  // no first layer in this direction: the next one, up to 7
  while (direction !== undefined && direction < 7 && !member('a', direction)) direction++;
  const x = item.extra ? item.x - 1 : item.x, y = item.extra ? item.y - 1 : item.y;
  const locX = Math.round((x - y) * g.zoom * 0.5 + g.offsetX);
  const locY = Math.round((x + y) * g.zoom * 0.25 + g.offsetY - item.z * g.heightFactor);
  const base = 1000 * (x + y + 1) + (g.zoom === 32 ? 0 : item.z * 1000);
  const out: Sprite[] = [];
  const add = (found: Named, letter: string, zshift: number) => {
    const decoded = decode(found.cast, found.slot);
    if (!decoded) return;
    const p = prop(props, letter);
    let blend = num(prop(p, 'blend'), 100);
    if (letter === 'sd' && blend === 100) blend = 20;
    out.push({
      layer: { name: found.slot.member.name ?? letter, decoded, flip: found.flip !== mirrored, ink: num(prop(p, 'ink'), 8), blend, bgColor: undefined, z: 0, order: 0, shiftX: 0, shiftY: 0, xFactor: g.zoom },
      locX, locY, z: Math.round(base + zshift), order: order + out.length / 100,
    });
  };
  for (let i = 0; i < 26; i++) {
    const letter = String.fromCharCode(97 + i);
    const found = member(letter, direction);
    if (!found) break;
    const zshift = prop(prop(props, letter), 'zshift');
    const dir = direction ?? 0;
    add(found, letter, Array.isArray(zshift) ? num(zshift[zshift.length > dir ? dir : 0]) : 0);
  }
  if (out.length === 0) return out; // the client gives up on a piece without a first layer, its shadow too
  const shadow = (direction === undefined ? undefined : bitmap(`${cls}_sd_${direction}`)) ?? bitmap(`${cls}_sd`);
  if (shadow) add(shadow, 'sd', -4000);
  return out;
}

/** Where a sprite's picture is. */
function box(s: Sprite) {
  const { bitmap: b, regX, regY } = s.layer.decoded;
  const locX = s.locX + (s.layer.flip ? s.layer.xFactor : 0);
  const left = s.layer.flip ? locX - (b.width - regX) : locX - regX;
  return { left, top: s.locY - regY, right: left + b.width, bottom: s.locY - regY + b.height };
}

/** A light sprite on its own: its colour times its blend, to be added to what is below. */
function drawLight(c: Canvas, s: Sprite) {
  const { bitmap: b } = s.layer.decoded;
  const { left, top } = box(s);
  const strength = Math.min(100, s.layer.blend) / 100;
  for (let y = 0; y < b.height; y++) {
    for (let x = 0; x < b.width; x++) {
      const argb = b.argb[y * b.width + (s.layer.flip ? b.width - 1 - x : x)]!;
      if ((argb & 0xffffff) === 0xffffff) continue; // the sprite's background colour is see-through
      const dx = c.originX + left + x, dy = c.originY + top + y;
      if (dx < 0 || dy < 0 || dx >= c.width || dy >= c.height) continue;
      const i = (dy * c.width + dx) * 4;
      const a = (b.nativeAlpha ? ((argb >>> 24) & 255) / 255 : 1) * strength;
      c.data[i] = c.data[i]! + ((argb >> 16) & 255) * a;
      c.data[i + 1] = c.data[i + 1]! + ((argb >> 8) & 255) * a;
      c.data[i + 2] = c.data[i + 2]! + (argb & 255) * a;
      c.data[i + 3] = 255;
    }
  }
}

/**
 * The room `layout` (Kepler: rooms_models.model_name) from its casts, with its furniture. Null when the casts have no
 * such layout. `flat`: everything in one slice, the room as a picture.
 */
export function roomScene(casts: FurniCast[], layout: string, items: RoomItem[], flat = false): RoomScene | null {
  const text = layoutText(casts, layout);
  const g = roomGeometry(casts, layout);
  if (text === undefined || !g) return null;
  const names = nameTable(casts);
  const missing = new Set<string>();
  const sprites = elementSprites(text, names, missing);
  items.forEach((item, i) => {
    if (Math.abs(item.z) > 100) return; // hidden by the hotel far above the room (the sun deck's bar mask, z 100000)
    const own = itemSprites(item, names, g, 10000 + i);
    if (own.length === 0) missing.add(item.sprite);
    sprites.push(...own);
  });
  if (sprites.length === 0) return null;
  sprites.sort((a, b) => a.z - b.z || a.order - b.order);

  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const s of sprites) {
    const b = box(s);
    x0 = Math.min(x0, b.left); y0 = Math.min(y0, b.top); x1 = Math.max(x1, b.right); y1 = Math.max(y1, b.bottom);
  }
  const width = x1 - x0, height = y1 - y0;

  // Neighbours in the stacking order with no Habbo depth between them share a slice; light over anything but the
  // room's background becomes its own.
  const groups: { band: number; add: boolean; sprites: Sprite[] }[] = [];
  for (const s of sprites) {
    const band = flat ? 1 : Math.max(1, Math.ceil((s.z - 2) / 1000)); // the first Habbo depth, 1000 * band + 2, in front of it
    const add = band > 1 && s.layer.ink === ADD;
    const last = groups[groups.length - 1];
    if (last && last.band === band && last.add === add) last.sprites.push(s);
    else groups.push({ band, add, sprites: [s] });
  }
  const slices = groups.map(({ band, add, sprites: group }): RoomSlice => {
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    for (const s of group) {
      const b = box(s);
      left = Math.min(left, b.left); top = Math.min(top, b.top); right = Math.max(right, b.right); bottom = Math.max(bottom, b.bottom);
    }
    const canvas = new Canvas(right - left, bottom - top, -left, -top);
    for (const s of group) {
      if (add) drawLight(canvas, s);
      else drawLayer(canvas, { ...s.layer, shiftX: s.locX, shiftY: s.locY });
    }
    return { x: left - x0, y: top - y0, width: canvas.width, height: canvas.height, rgba: canvas.data, z: band * 1000 + 2, add };
  });
  if (flat) return { ...g, offsetX: g.offsetX - x0, offsetY: g.offsetY - y0, width, height, slices, missing: [...missing] };
  const view = shown(slices, width, height);
  for (const s of slices) {
    s.x -= view.x;
    s.y -= view.y;
  }
  return { ...g, offsetX: g.offsetX - x0 - view.x, offsetY: g.offsetY - y0 - view.y, width: view.width, height: view.height, slices, missing: [...missing] };
}

/** One sprite as a picture of its own, where it is on the stage. */
function alone(s: Sprite): RoomSlice {
  const { left, top, right, bottom } = box(s);
  const canvas = new Canvas(right - left, bottom - top, -left, -top);
  const add = s.layer.ink === ADD;
  if (add) drawLight(canvas, s);
  else drawLayer(canvas, { ...s.layer, shiftX: s.locX, shiftY: s.locY });
  return { x: left, y: top, width: canvas.width, height: canvas.height, rgba: canvas.data, z: s.z, add };
}

/**
 * The room `layout` in parts: its own sprites, and all the furniture its casts have pictures for. Draw everything by
 * depth: an element's `z`, or a layer's `z` + 1000 * (x + y + 1) for its piece on tile (x, y), plus 1000 per height level
 * at zoom 64; between equals elements come first, then furniture in its order. `items` (the furniture that is there)
 * only make the picture big enough. Null when the casts have no such layout.
 */
export function roomKit(casts: FurniCast[], layout: string, items: RoomItem[]): RoomKit | null {
  const text = layoutText(casts, layout);
  const g = roomGeometry(casts, layout);
  if (text === undefined || !g) return null;
  const names = nameTable(casts);
  const elements = elementSprites(text, names, new Set()).sort((a, b) => a.z - b.z || a.order - b.order).map(alone);

  const found = new Map<string, { name: string; directions: Set<number>; widths: Set<number> }>();
  for (const [key, { slot, cast }] of names) {
    if (slot.member.memberType !== MemberType.Bitmap) continue;
    const m = /^(.+)_a_0_(\d)(_2)?_0$/.exec(key);
    if (!m || m[1]!.startsWith('--')) continue; // "--" in front: a line somebody took out of the alias index
    // the name as the cast spells it (an alias keeps the spelling of its line, which nameTable lowers)
    const spelled = slot.member.name && slot.member.name.toLowerCase().startsWith(m[1]! + '_a_0') ? slot.member.name.slice(0, m[1]!.length) : spelling(cast, m[1]!);
    const piece = found.get(m[1]!) ?? { name: spelled, directions: new Set<number>(), widths: new Set<number>() };
    if (m[3]) piece.widths.add(+m[2]!);
    else if (+m[2]! < 8) piece.directions.add(+m[2]!);
    found.set(m[1]!, piece);
  }
  const point = { zoom: g.zoom, heightFactor: g.heightFactor, offsetX: 0, offsetY: 0 };
  const furniture = [...found.values()].map((p): KitPiece => {
    const looks: KitLayer[][] = [];
    const look: Record<string, number> = {};
    const seen = new Map<string, number>();
    const at = (key: string, rotation: number, extra: boolean) => {
      const sprites = itemSprites({ sprite: p.name, x: 0, y: 0, z: 0, rotation, extra }, names, point, 0);
      if (sprites.length === 0) return;
      const id = sprites.map((s) => [s.layer.name, s.layer.flip, s.locX, s.locY, s.z].join()).join('|');
      if (!seen.has(id)) {
        seen.set(id, looks.length);
        looks.push(sprites.sort((a, b) => a.z - b.z || a.order - b.order).map((s) => ({ ...alone(s), z: s.z - 1000 })));
      }
      look[key] = seen.get(id)!;
    };
    if (p.directions.size) for (let r = 0; r < 8; r++) at(String(r), r, false);
    for (const w of p.widths) at('w' + w, w, true);
    return { sprite: p.name, directions: [...p.directions].sort(), widths: [...p.widths].sort(), look, looks };
  }).filter((p) => p.looks.length > 0).sort((a, b) => a.sprite.localeCompare(b.sprite));

  // the same picture as roomScene's, so its size and corner
  const scene = roomScene(casts, layout, items);
  if (!scene) return null;
  const { offsetX, offsetY, width, height, missing } = scene;
  for (const s of elements) {
    s.x += offsetX - g.offsetX;
    s.y += offsetY - g.offsetY;
  }
  return { ...g, offsetX, offsetY, width, height, elements, furniture, missing };
}

/** A class name the way the cast's alias index spells it. */
function spelling(cast: FurniCast, lower: string): string {
  const at = (fieldText(cast, 'memberalias.index') ?? '').split(/[\r\n]+/).find((l) => l.toLowerCase().startsWith(lower + '_a_0'));
  return at ? at.slice(0, lower.length) : lower;
}

/** The part of the scene that isn't the black stage some rooms' backgrounds carry around them. */
function shown(slices: RoomSlice[], width: number, height: number) {
  let x0 = width, y0 = height, x1 = 0, y1 = 0;
  for (const s of slices) {
    for (let y = 0; y < s.height; y++) {
      for (let x = 0; x < s.width; x++) {
        const i = (y * s.width + x) * 4;
        if (s.rgba[i + 3]! < 128 || (s.rgba[i]! < 8 && s.rgba[i + 1]! < 8 && s.rgba[i + 2]! < 8)) continue;
        x0 = Math.min(x0, s.x + x); x1 = Math.max(x1, s.x + x + 1);
        y0 = Math.min(y0, s.y + y); y1 = Math.max(y1, s.y + y + 1);
      }
    }
  }
  if (x1 <= x0) return { x: 0, y: 0, width, height };
  const margin = 8;
  x0 = Math.max(0, x0 - margin); y0 = Math.max(0, y0 - margin);
  return { x: x0, y: y0, width: Math.min(width, x1 + margin) - x0, height: Math.min(height, y1 + margin) - y0 };
}
