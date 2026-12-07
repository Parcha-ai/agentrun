// The environment of a helper program the server starts itself (pdf_pages' pdfinfo, pdftoppm, pdftotext and ffmpeg): PATH
// to be found, the locale and the temp directory, and nothing else. The server's own environment holds secrets (model and
// tool keys, its token), and a helper parsing a hostile document must not hold them: any process of the same user can read
// a process's environment from /proc/<pid>/environ.
//
// The desktop opener (cli.ts --open) gets a list of its own: what open and xdg-open read, and the browser they start.

/** The names a helper program gets, from the server's environment, when they are set. LD_LIBRARY_PATH and
 *  DYLD_LIBRARY_PATH stay out on purpose: a library path is a load-path hijack (an empty entry is the helper's working
 *  directory) for a program reading a hostile file, and no install needs it (the image's ffmpeg is static; apt, Homebrew,
 *  Nix and conda builds find their libraries by rpath or install name). A build that does goes behind a wrapper on PATH. */
export const HELPER_ENV_NAMES = ["PATH", "LANG", "LC_ALL", "TMPDIR"] as const;

/** A helper program's environment: HELPER_ENV_NAMES from `from` (the server's own by default), nothing else. */
export function helperEnv(from: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return pickEnv(from, HELPER_ENV_NAMES);
}

/** What `open` (macOS) and `xdg-open` read to find the person's desktop and browser, and what that browser reads to show
 *  itself there: the person's own session on their own machine (cli.ts opens the console only where a display is). */
export const OPENER_ENV_NAMES = [
  "PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR",
  "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "XDG_RUNTIME_DIR", "XDG_CURRENT_DESKTOP", "XDG_SESSION_TYPE", "XDG_SESSION_DESKTOP", "DESKTOP_SESSION",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CONFIG_DIRS", "XDG_DATA_DIRS", "DBUS_SESSION_BUS_ADDRESS", "BROWSER", "KDE_FULL_SESSION", "GNOME_DESKTOP_SESSION_ID",
] as const;

/** The desktop opener's environment: OPENER_ENV_NAMES from `from` (the server's own by default), nothing else. */
export function openerEnv(from: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return pickEnv(from, OPENER_ENV_NAMES);
}

/** The variables of `from` that `names` names, where set. */
export function pickEnv(from: NodeJS.ProcessEnv, names: readonly string[]): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of names) if (from[name] !== undefined) env[name] = from[name];
  return env;
}
