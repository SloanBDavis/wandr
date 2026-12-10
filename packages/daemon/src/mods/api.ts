/**
 * The mod API versions this wandr gives mods, in one place: for each major it
 * supports, the newest version of it and the function that makes its `wandr`
 * object. A mod gets the newest version its `api` range accepts.
 *
 * When API 2 comes, it is added here next to API 1, and API 1 stays for as long
 * as wandr promises to run API 1 mods (docs/mods.md, "Compatibility").
 */
import type { MOD_API_VERSION } from '@wandr/mod-api';
import type { ModRegistrar } from './types.ts';
import { buildV1 } from './v1/api.ts';

/**
 * The newest API 1 version: @wandr/mod-api's MOD_API_VERSION, which the type
 * keeps this equal to. It is not imported as a value: the compiled binary also
 * embeds that file as text (for `wandr mod new`), and the two imports of one
 * file must not meet in the bundle.
 */
export const API_V1: typeof MOD_API_VERSION = '1.2.0';

interface ApiVersion {
  /** Its newest version, e.g. "1.2.0". */
  version: string;
  /**
   * The earlier versions of the same major, which it still is: a major only grows. A
   * mod whose range stops short of the newest ("~1.1") gets the newest it accepts.
   */
  earlier: readonly string[];
  build: (r: ModRegistrar, version: string) => unknown;
}

const APIS: readonly ApiVersion[] = [{ version: API_V1, earlier: ['1.0.0', '1.1.0'], build: buildV1 }];

/** "1.2.0" (or "1.2.0, 2.0.0"): what this wandr gives, for messages. */
export const SUPPORTED_API = APIS.map((a) => a.version).join(', ');

const fits = (version: string, range: string): boolean => {
  try {
    return Bun.semver.satisfies(version, range);
  } catch {
    return false;
  }
};

/** The API version to give a mod whose `api` range is `range`, or undefined when none fits. */
export function apiFor(range: string): { version: string; build: ApiVersion['build'] } | undefined {
  return APIS.flatMap((a) =>
    [a.version, ...a.earlier].filter((v) => fits(v, range)).map((version) => ({ version, build: a.build })),
  ).toSorted((a, b) => Bun.semver.order(b.version, a.version))[0];
}
