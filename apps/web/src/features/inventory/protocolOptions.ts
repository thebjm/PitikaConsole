import { ProtocolSchema } from "@pitikaconsole/shared";
import type { Protocol } from "@pitikaconsole/shared";

type Options = Record<string, unknown>;

/** Parse the advanced-options JSON text; null when it is not a JSON object (the form reports that). */
export function parseOptionsText(text: string): Options | null {
  if (text.trim() === "") return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    return parsed as Options;
  } catch {
    return null;
  }
}

/** Set (or with undefined, remove) one option and return the new JSON text. */
export function patchOptionsText(text: string, key: string, value: unknown): string {
  const options = Object.fromEntries(
    Object.entries(parseOptionsText(text) ?? {}).filter(([k]) => k !== key),
  );
  if (value !== undefined) options[key] = value;
  return Object.keys(options).length > 0 ? JSON.stringify(options, null, 2) : "";
}

/** Every protocol now has friendly option fields (the advanced JSON box stays for the rest). */
export function hasStructuredOptions(protocol: Protocol): boolean {
  return (ProtocolSchema.options as readonly Protocol[]).includes(protocol);
}
