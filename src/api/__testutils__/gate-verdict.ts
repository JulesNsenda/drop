/** Gate verdicts for the private listener suites. */
import type { GateVerdict } from '../private-listener';
import { parseCidr, subnetSetOf } from '../../utils/ip-address';

/** A verdict with these violations that admits peers inside these subnets. */
export function gateVerdict(violations: string[] = [], cidrs: readonly string[] = []): GateVerdict {
  return { violations, peers: subnetSetOf(cidrs.map(text => parseCidr(text)!)) };
}
