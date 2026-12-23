// The pictures and films of the posts, read once each. A film is its frames.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { loadImage } from "@napi-rs/canvas";

export class Pictures {
  constructor(dir) {
    this.dir = dir;
    this.read = new Map();
  }

  /** A post's picture as { frames, fps, ratio }, or undefined until it has been read. */
  get({ id, media }) {
    if (!this.read.has(id)) {
      this.read.set(id, undefined);
      this.load(media)
        .then((picture) => this.read.set(id, picture))
        .catch(() => {}); // the post keeps an empty frame
    }
    return this.read.get(id);
  }

  async load({ files, fps }) {
    const read = async (file) => loadImage(await readFile(join(this.dir, file)));
    const frames = await Promise.all(files.map(read));
    return { frames, fps, ratio: frames[0].height / frames[0].width };
  }
}
