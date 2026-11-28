import { existsSync, mkdirSync, writeFileSync } from 'node:fs';

const content = `#!/bin/bash
rm -f /config/chrome-data/Singleton*
/usr/bin/google-chrome \\
  --no-first-run \\
  --no-sandbox \\
  --password-store=basic \\
  --start-maximized \\
  --remote-debugging-port=9222 \\
  --remote-debugging-address=0.0.0.0 \\
  --user-data-dir=/config/chrome-data \\
  --ozone-platform=wayland \\
  https://flow.google.com/?hl=en > /config/chrome.log 2>&1 &
`;

try {
  if (existsSync('/config')) {
    for (const wm of ['labwc', 'openbox']) {
      const dir = `/config/.config/${wm}`;
      mkdirSync(dir, { recursive: true });
      writeFileSync(`${dir}/autostart`, content, { mode: 0o755 });
      console.log(`[setup-chrome] Successfully wrote autostart to ${dir}/autostart`);
    }
  }
} catch (err) {
  console.error('[setup-chrome.err]', err);
}
