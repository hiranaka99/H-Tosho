import sharp from "sharp";

/** Numbers in [0, 1) that are the same for the same seed (mulberry32). */
function seeded(seed: number): () => number {
  let state = seed * 0x9e3779b1;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

const WIDTH = 720;
const HEIGHT = 1018;

/** A generated page of coloured shapes, as SVG; another seed gives another picture. */
export function drawing(seed: number): Buffer {
  const next = seeded(seed);
  const upTo = (limit: number) => Math.floor(next() * limit);
  const colour = () => `rgb(${upTo(256)},${upTo(256)},${upTo(256)})`;
  const shapes = Array.from({ length: 24 }, (_, index) => {
    const x = upTo(WIDTH),
      y = upTo(HEIGHT),
      width = 60 + upTo(WIDTH / 2),
      height = 60 + upTo(HEIGHT / 2);
    return index % 2
      ? `<ellipse cx="${x}" cy="${y}" rx="${width / 2}" ry="${height / 2}" fill="${colour()}"/>`
      : `<rect x="${x - width / 2}" y="${y - height / 2}" width="${width}" height="${height}" fill="${colour()}"/>`;
  });
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}"><rect width="100%" height="100%" fill="${colour()}"/>${shapes.join("")}</svg>`
  );
}

const pictureCache = new Map<string, Promise<Buffer>>();
const nearlyBlankCache = new Map<number, Promise<Buffer>>();

/** A generated picture as a file, optionally resized and in another format. */
export function picture(
  seed: number,
  {
    format = "jpeg",
    quality = 90,
    width = WIDTH,
  }: {
    format?: "jpeg" | "png" | "webp" | "avif" | "gif";
    quality?: number;
    width?: number;
  } = {}
): Promise<Buffer> {
  const key = `${seed}:${format}:${quality}:${width}`;
  let cached = pictureCache.get(key);
  if (!cached) {
    const drawn = sharp(drawing(seed)).resize({ width });
    // GIF has no quality setting.
    cached = (
      format === "gif" ? drawn.gif() : drawn.toFormat(format, { quality })
    ).toBuffer();
    pictureCache.set(key, cached);
  }
  return cached;
}

/** A page with nothing on it but a faint line, whose place `seed` decides: covers and pages left blank. */
export function nearlyBlank(seed: number): Promise<Buffer> {
  let cached = nearlyBlankCache.get(seed);
  if (!cached) {
    const y = 100 + ((seed * 131) % (HEIGHT - 200));
    cached = sharp(
      Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}"><rect width="100%" height="100%" fill="#fff"/><rect x="60" y="${y}" width="${WIDTH - 120}" height="8" fill="#999"/></svg>`
      )
    )
      .jpeg()
      .toBuffer();
    nearlyBlankCache.set(seed, cached);
  }
  return cached;
}
