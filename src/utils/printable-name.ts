/**
 * A name that came from a file on disk, made safe to put in a log line: anything
 * unusual becomes `?`. Do not build a URL or a path from a name this changed.
 */
export function printableName(name: string): string {
  return name.replace(/[^A-Za-z0-9_.-]/g, '?').slice(0, 128);
}
