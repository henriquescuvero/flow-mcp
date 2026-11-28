import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';

function walk(dir, depth = 0) {
  if (depth > 2 || !existsSync(dir)) return [];
  let files = [];
  try {
    for (const item of readdirSync(dir)) {
      const full = `${dir}/${item}`;
      try {
        const s = statSync(full);
        if (s.isDirectory()) {
          files.push(`${full}/`);
          files.push(...walk(full, depth + 1));
        } else {
          files.push(full);
        }
      } catch (_) {}
    }
  } catch (_) {}
  return files;
}

export function dumpLogs(logFn) {
  try {
    logFn('[debug.walk] ' + walk('/config').filter(f => !f.includes('/chrome-data/')).join(', '));
  } catch (e) {
    logFn('[debug.walk.err] ' + e.message);
  }
}
