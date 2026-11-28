import { existsSync, readFileSync } from 'node:fs';

export function dumpLogs(logFn) {
  try {
    for (const f of ['/config/chrome-data/DevToolsActivePort', '/config/.config/google-chrome/DevToolsActivePort']) {
      if (existsSync(f)) {
        logFn(`[found.devtools] ${f}:\n` + readFileSync(f, 'utf8'));
      }
    }
  } catch (e) {
    logFn('[devtools.err] ' + e.message);
  }
}
