/**
 * Prompts wrap outside text in <untrusted> tags. Text from outside (web pages, public posts, lead
 * messages) must never be able to close that wrapper and pose as instructions, so any tag-like
 * "untrusted" marker inside it is made inert (the "<" becomes "‹").
 */
export function neutralizeUntrusted(text: string): string {
  return text.replace(/<(\s*\/?\s*untrusted)/gi, "‹$1");
}

/** Wraps outside text for a prompt, neutralising any wrapper markers inside it. */
export function untrustedBlock(source: string, text: string): string {
  const src = source.replace(/["<>\n]/g, " ").slice(0, 300);
  return `<untrusted source="${src}">\n${neutralizeUntrusted(text)}\n</untrusted>`;
}
