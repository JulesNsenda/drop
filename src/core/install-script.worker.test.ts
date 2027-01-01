/**
 * `install.sh --worker` and `--main-node` write the firewall script and unit
 * that docs/MULTI-NODE.md prints for doing it by hand. Two copies, one text:
 * a fix to either must reach the other.
 */

import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.join(__dirname, '..', '..');
const read = (file: string): string => fs.readFileSync(path.join(ROOT, file), 'utf-8').replace(/\r\n/g, '\n');

/** The text of the one here-document opened by a line that ends in `opening`. */
function heredoc(text: string, opening: string, end: string): string {
  const parts = text.split(`${opening}\n`);
  expect(parts).toHaveLength(2);
  return parts[1].slice(0, parts[1].indexOf(`\n${end}\n`));
}

describe('the tunnel firewall of install.sh', () => {
  const install = read('install.sh');
  const guide = read('docs/MULTI-NODE.md');

  it('is the script in the guide', () => {
    const script = heredoc(install, "<<'FIREWALL'", 'FIREWALL');
    expect(script).toBe(heredoc(guide, "sudo tee /usr/local/sbin/drop-node-firewall >/dev/null <<'EOF'", 'EOF'));
    expect(script).toContain('DOCKER-USER');
  });

  it('is the unit in the guide', () => {
    const unit = heredoc(install, "<<'UNIT'", 'UNIT');
    expect(unit).toBe(
      heredoc(guide, "sudo tee /etc/systemd/system/drop-node-firewall.service >/dev/null <<'EOF'", 'EOF')
    );
    expect(unit).toContain('Before=network-pre.target docker.service');
  });
});
