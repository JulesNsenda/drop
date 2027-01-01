/**
 * What an app's tree asks of its MCP endpoint, and whether the config store would
 * take it. Shared by the platform, which asks before it builds or starts a tree,
 * and by the upload and git deploys, which ask before they write a staged tree
 * into the app's folder: an in-place app is served from there, so a refusal after
 * the write would leave the refused tree for the runtime's next crash restart.
 */

import { parseDropYaml } from './detector/drop-yaml-parser';
import { detectMcp, readMcpInputs } from './detector/mcp-detect';
import { getAppConfigServiceOrNull, type AppConfig, type AppConfigService } from '../managers/app/app-config';

/**
 * What the tree at `treePath` says about the app's MCP endpoint, as
 * `AppConfig.mcp` holds it: from drop.yaml, else inferred from its manifests
 * (Step 11). `mcp` is undefined for a tree with neither, which is how removing
 * the block clears it. Null when drop.yaml cannot be parsed: a typo must not
 * lift a guard.
 */
export async function readTreeMcp(treePath: string): Promise<{ mcp: AppConfig['mcp'] } | null> {
  const dropYaml = await parseDropYaml(treePath);
  if (!dropYaml.success) return null;
  const found = detectMcp(await readMcpInputs(treePath, dropYaml.config?.mcp));
  return { mcp: found && { path: found.path, auth: found.auth, source: found.source } };
}

/**
 * Throws when the store would refuse the tree's `mcp`: a worker takes no more than
 * is stored. Without a store (a CLI process) there is nobody to ask; the platform
 * asks again before it builds.
 */
export async function assertTreeMcpStorable(
  appName: string,
  treePath: string,
  store: Pick<AppConfigService, 'assertWritable'> | null = getAppConfigServiceOrNull()
): Promise<void> {
  const read = await readTreeMcp(treePath);
  if (read) store?.assertWritable(appName, { mcp: read.mcp });
}
