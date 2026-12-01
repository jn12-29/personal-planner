import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [action, config, logDir] = process.argv.slice(2);
const labels = ['com.personal-planner.app', 'com.personal-planner.backup'];
const systemDir = '/Library/LaunchDaemons';
const sudo = (program, ...args) => execFileSync('sudo', [program, ...args], { stdio: 'inherit' });
const plist = (label) => label + '.plist';
const xml = (text) => text.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[char]));

if (action === 'uninstall' && !config && !logDir) {
  for (const label of labels) {
    const path = join(systemDir, plist(label));
    try {
      sudo('/bin/launchctl', 'bootout', 'system/' + label);
    } catch (error) {
      console.error('Service not loaded or could not unload:', label, error.status);
    }
    if (existsSync(path)) sudo('/usr/bin/unlink', path);
  }
} else if (action === 'install' && config && logDir && isAbsolute(config) && isAbsolute(logDir)) {
  const staging = mkdtempSync(join(tmpdir(), 'xu-launchd-'));
  const cli = fileURLToPath(new URL('../../server/cli.js', import.meta.url));
  try {
    mkdirSync(logDir, { recursive: true, mode: 0o700 });
    for (const label of labels) {
      const filename = plist(label);
      const source = readFileSync(new URL(filename, import.meta.url), 'utf8');
      const rendered = source.replaceAll('REPLACE_WITH_MACOS_USER', xml(userInfo().username))
        .replaceAll('/absolute/path/to/node', xml(process.execPath))
        .replaceAll('/absolute/path/to/personal-planner/server/cli.js', xml(cli))
        .replaceAll('/absolute/path/to/production.yaml', xml(config))
        .replaceAll('/absolute/path/to/logs', xml(logDir));
      const path = join(staging, filename);
      writeFileSync(path, rendered);
      execFileSync('/usr/bin/plutil', ['-lint', path], { stdio: 'inherit' });
      sudo('/usr/bin/install', '-o', 'root', '-g', 'wheel', '-m', '0644', path, systemDir);
      sudo('/bin/launchctl', 'bootstrap', 'system', join(systemDir, filename));
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
} else {
  console.error('Usage: node deploy/macos/launchd.mjs install /absolute/config.yaml /absolute/logs | uninstall');
  process.exitCode = 1;
}
