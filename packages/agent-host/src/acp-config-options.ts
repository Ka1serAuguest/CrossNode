type Option = Record<string, unknown>;
const record = (value: unknown): value is Option =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** ACP v1 select options are either flat or grouped one level deep.
 * Keep leaf metadata and provider-specific flat values intact. A group is never a choice. */
export function acpSelectChoices(options: unknown): unknown[] {
  if (!Array.isArray(options)) return [];
  return options.flatMap((entry: unknown) => {
    if (!record(entry) || typeof entry.group !== 'string') return [entry];
    return Array.isArray(entry.options) ? entry.options : [];
  });
}

export function acpSelectIncludes(option: Option | undefined, value: string): boolean {
  return acpSelectChoices(option?.options).some(choice => record(choice) && choice.value === value);
}
