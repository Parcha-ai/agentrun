/** `text` with its middle left out and a line that counts it: `keep` characters stay, half at the beginning and half at
 *  the end, never half of a character pair. A text that would not get shorter is returned as it is. Cut secrets first:
 *  half of one is no longer found. */
export function middleOut(text: string, keep: number): string {
  const half = Math.floor(keep / 2);
  if (text.length <= 2 * half) return text;
  let head = half, tail = text.length - half;
  if (/[\uD800-\uDBFF]/.test(text.charAt(head - 1))) head -= 1;
  if (/[\uDC00-\uDFFF]/.test(text.charAt(tail))) tail += 1;
  const cut = `${text.slice(0, head)}\n[... ${(tail - head).toLocaleString("en-US")} characters left out ...]\n${text.slice(tail)}`;
  return cut.length < text.length ? cut : text;
}
