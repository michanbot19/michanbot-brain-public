/**
 * Shared allowlist-only resolver for statically bundled Worker modules.
 * Never loads executable code from an environment-provided path.
 */
export function selectModule<T>(
  selection: string,
  implementations: Readonly<Record<string, T>>,
  errorMessage: string
): T {
  const selected = Object.hasOwn(implementations, selection)
    ? implementations[selection]
    : undefined;
  if (selected === undefined) {
    throw new Error(errorMessage);
  }
  return selected;
}
