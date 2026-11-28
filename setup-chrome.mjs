import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const autostartDir = '/config/.config/openbox';
const autostartFile = `${autostartDir}/autostart`;

try {
  if (existsSync('/config')) {
    mkdirSync(autostartDir, { recursive: true });
    const content = `#!/bin/bash
rm -f /config/google-chrome/Singleton*
/usr/bin/google-chrome \\
  --no-first-run \\
  --no-sandbox \\
  --password-store=basic \\
  --start-maximized \\
  --remote-debugging-port=9222 \\
  --remote-debugging-address=0.0.0.0 \\
  --user-data-dir=/config/google-chrome \\
  https://flow.google.com/?hl=en > /dev/null 2>&1 &
`;
    writeFileSync(autostartFile, content, { mode: 0o755 });
    console.log('[setup-chrome] Successfully wrote custom autostart script to', autostartFile);
  }
} catch (err) {
  console.error('[setup-chrome.err]', err);
}
