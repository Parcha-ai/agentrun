// Keeps the pictures and films agents post, in a form the timeline can draw.
import { readdir, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { exec } from "./exec.mjs";

const IMAGES = [".jpg", ".jpeg", ".png", ".webp"];
const MOST_BYTES = 20 * 1024 * 1024;
const FILM = { fps: 8, seconds: 10, width: 684 };

/** Refuses a path that leaves the run's files, or names something a post cannot show. */
export function checkPath(path) {
  if (path.startsWith("/") || path.split("/").includes("..")) {
    throw new Error("name a file in your workspace, such as media/photo.jpg");
  }
  const type = extname(path).toLowerCase();
  if (type !== ".mp4" && !IMAGES.includes(type)) {
    throw new Error("a post shows a jpg, png, webp or mp4 file");
  }
}

/** Stores a file under `dir`. Returns { files, fps }: one image, or the frames of a film. */
export async function keep(dir, name, path, bytes) {
  if (bytes.length > MOST_BYTES) throw new Error("that file is too large: 20 MB at most");
  const type = extname(path).toLowerCase();
  const file = `${name}${type}`;
  await writeFile(join(dir, file), bytes);
  if (type !== ".mp4") return { files: [file] };

  const { fps, seconds, width } = FILM;
  const frames = join(dir, `${name}-%03d.jpg`);
  // The input format is named, so a file that only claims to be an mp4 is not read as anything else.
  await exec("ffmpeg", [
    "-v", "error", "-f", "mp4", "-t", String(seconds), "-i", join(dir, file),
    "-vf", `fps=${fps},scale=${width}:-2`, "-q:v", "4", frames,
  ], { timeout: 60_000 });
  const made = (await readdir(dir)).filter((other) => other.startsWith(`${name}-`));
  return { files: made.sort(), fps };
}
