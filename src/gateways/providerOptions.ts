/**
 * `provider_options` is the escape hatch for model-specific fields. It merges last, so explicit
 * values win, except over fields that pick what is billed, how many times, or which files go out:
 * those have their own checked inputs.
 */
export function mergeProviderOptions(target: Record<string, unknown>, extra: Record<string, unknown>, protectedFields: readonly string[]): void {
  const blocked = protectedFields.filter((key) => Object.hasOwn(extra, key));
  if (blocked.length > 0) {
    throw new Error(`provider_options cannot set ${blocked.join(', ')}: use the tool's own parameters (the model comes from the configuration). Nothing was generated.`);
  }
  Object.assign(target, extra);
}
