/** A parameter that is in the address twice arrives as an array. */
export type SearchParameters = Record<string, string | string[] | undefined>;

/** Reads parameters by name. Of several with one name, the first counts. */
export function parameterReader(parameters: SearchParameters = {}) {
  return (name: string): string | undefined =>
    [parameters[name]].flat().at(0)?.trim();
}
