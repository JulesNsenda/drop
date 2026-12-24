/**
 * This node's instance id (multi-node M1): a UUID minted at the first boot and
 * kept in `data/drop-svc/node.json`, so that two installations are never taken
 * for one. `/admin/node` reports it.
 *
 * An identifier, not an authenticator: it is printed to every admin caller, so
 * knowing it proves nothing.
 *
 * Deliberately not in a backup (`DROP_SVC_FILES`): a box restored from another
 * node's backup keeps its own id.
 *
 * Never fatal. A file that cannot be read, or that holds no id, gives null and
 * one warning, and is left as it is: minting over it would silently turn the
 * node into a new one.
 */

import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import { writeJsonAtomic } from '../utils/atomic-write';

/** How the warnings name the file: the operator knows the root, and a log line need not repeat it. */
const NODE_FILE = 'data/drop-svc/node.json';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function nodeFilePath(dropRoot: string): string {
  return path.join(dropRoot, 'data', 'drop-svc', 'node.json');
}

/** The id this node keeps, minted now when it has none yet. Null, with one warning, when the file cannot be used. Never throws. */
export async function loadNodeInstanceId(dropRoot: string, warn: (message: string) => void): Promise<string | null> {
  const filePath = nodeFilePath(dropRoot);
  let raw: string;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return mintInstanceId(filePath, warn);
    warn(
      `${NODE_FILE} could not be read (${codeOf(error)}), so this node reports no instance id. ` +
        'The file is left as it is: make it readable to DROP and restart.'
    );
    return null;
  }

  const id = storedIdOf(raw);
  if (id === null) {
    warn(
      `${NODE_FILE} does not hold an instance id, so this node reports none. The file is left as it is: ` +
        'restore it, or remove it and restart to give this node a new id.'
    );
  }
  return id;
}

/** Null when the write fails: an id that is not kept would be a different one after every restart. */
async function mintInstanceId(filePath: string, warn: (message: string) => void): Promise<string | null> {
  const instanceId = crypto.randomUUID();
  try {
    await writeJsonAtomic(filePath, { instanceId }, { mode: 0o600 });
    return instanceId;
  } catch (error) {
    warn(
      `${NODE_FILE} could not be written (${codeOf(error)}), so this node reports no instance id. ` +
        'One is minted at the next start that can write the file.'
    );
    return null;
  }
}

function storedIdOf(raw: string): string | null {
  try {
    const { instanceId } = JSON.parse(raw) as { instanceId?: unknown };
    return typeof instanceId === 'string' && UUID_RE.test(instanceId) ? instanceId : null;
  } catch {
    return null;
  }
}

/** The error code only: an fs error's message carries the absolute path. */
function codeOf(error: unknown): string {
  return (error as NodeJS.ErrnoException | undefined)?.code ?? 'unknown error';
}
