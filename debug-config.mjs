import { existsSync, readFileSync } from 'node:fs';

export function dumpLogs(logFn) {
  try {
    if (existsSync('/proc/net/tcp')) {
      const tcp = readFileSync('/proc/net/tcp', 'utf8');
      const ports = tcp.split('\n').slice(1).map(l => {
        const parts = l.trim().split(/\s+/);
        if (parts.length > 2) {
          const hexPort = parts[1].split(':')[1];
          if (hexPort) return parseInt(hexPort, 16);
        }
        return null;
      }).filter(Boolean);
      logFn('[listening.ports] ' + [...new Set(ports)].join(', '));
    }
  } catch (e) {
    logFn('[listening.ports.err] ' + e.message);
  }
}
