// A Linux host whose kernel keeps no /proc/<pid>/task/<tid>/children (built without CONFIG_PROC_CHILDREN): each read of
// one by the packages' own code fails ENOENT, as there. A test's own read of one is let through. Preloaded (--import), or
// imported before the module under test.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';

const LIST = /^\/proc\/\d+\/task\/\d+\/children$/;
const gone = (path) => Object.assign(new Error(`ENOENT: no such file or directory, open '${path}'`), { code: 'ENOENT' });
const ours = () => /\/dist\//.test(new Error().stack ?? '');
/** The lists asked for and not there. */
export const refused = { count: 0 };
const readFileSync = fs.readFileSync;
fs.readFileSync = (path, ...rest) => {
  if (typeof path === 'string' && LIST.test(path) && ours()) {
    refused.count += 1;
    throw gone(path);
  }
  return readFileSync(path, ...rest);
};
const readFile = fsp.readFile;
fsp.readFile = (path, ...rest) => {
  if (typeof path === 'string' && LIST.test(path) && ours()) {
    refused.count += 1;
    return Promise.reject(gone(path));
  }
  return readFile(path, ...rest);
};
syncBuiltinESMExports();
