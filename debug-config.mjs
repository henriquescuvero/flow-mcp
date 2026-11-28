import { existsSync, readFileSync } from 'node:fs';

export function dumpLogs(logFn) {
  for (const f of ['/config/flow-build.log', '/config/flow-mcp.log', '/config/chrome.log']) {
    if (existsSync(f)) {
      logFn(`=== ${f} ===\n` + readFileSync(f, 'utf8').slice(-2000));
    }
  }
}
