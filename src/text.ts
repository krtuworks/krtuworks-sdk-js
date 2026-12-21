const isHigh = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

/** `text` with every half of a surrogate pair that has no other half replaced by U+FFFD, and no NUL: the server refuses neither kind for good, and a batch it refuses for good never goes. */
export function wellFormed(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0) continue;
    if (isHigh(code) && i + 1 < text.length && isLow(text.charCodeAt(i + 1))) {
      out += text.slice(i, i + 2);
      i += 1;
    } else out += isHigh(code) || isLow(code) ? '�' : text[i];
  }
  return out;
}

/** The first `max` UTF-16 units of `text`, never cutting a character in two. */
export function clipText(text: string, max: number): string {
  const clean = wellFormed(text);
  if (clean.length <= max) return clean;
  return clean.slice(0, max > 0 && isHigh(clean.charCodeAt(max - 1)) ? max - 1 : max);
}

/** The last `max` UTF-16 units of `text`, never starting inside a character. */
export function clipTail(text: string, max: number): string {
  const clean = wellFormed(text);
  if (clean.length <= max) return clean;
  return clean.slice(clean.length - max + (max < clean.length && isLow(clean.charCodeAt(clean.length - max)) ? 1 : 0));
}
