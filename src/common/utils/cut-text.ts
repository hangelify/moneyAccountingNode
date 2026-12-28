/** The start of a text, without half a character at the cut. */
export function cutText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return text.slice(0, maxLength).replace(/\p{Cs}$/u, '');
}
