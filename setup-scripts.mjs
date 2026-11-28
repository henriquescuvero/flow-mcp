import { writeFileSync, mkdirSync } from 'node:fs';

const patchScript = `#!/bin/bash
echo "[patch-chrome] Patching /usr/bin/wrapped-chrome..."
cat << 'CHROME_EOF' > /usr/bin/wrapped-chrome
#!/bin/bash
BIN=/usr/bin/google-chrome

if pgrep chrome > /dev/null; then
  rm -f /config/chrome-data/Singleton*
  rm -f $HOME/.config/google-chrome/Singleton*
fi

exec \${BIN} \\
  --no-first-run \\
  --no-sandbox \\
  --password-store=basic \\
  --simulate-outdated-no-au='Tue, 31 Dec 2099 23:59:59 GMT' \\
  --start-maximized \\
  --test-type \\
  --remote-debugging-port=9222 \\
  --remote-debugging-address=0.0.0.0 \\
  --user-data-dir=/config/chrome-data \\
  --ozone-platform=wayland \\
  "$@"
CHROME_EOF
chmod +x /usr/bin/wrapped-chrome
echo "[patch-chrome] Done patching /usr/bin/wrapped-chrome"
`;

try {
  mkdirSync('/custom-cont-init.d', { recursive: true });
  writeFileSync('/custom-cont-init.d/01-patch-chrome.sh', patchScript, { mode: 0o755 });
  console.log('[setup-scripts] Successfully wrote /custom-cont-init.d/01-patch-chrome.sh');
} catch (e) {
  console.error('[setup-scripts.err]', e);
}
