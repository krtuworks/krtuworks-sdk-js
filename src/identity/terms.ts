/** `terms_required` names the documents in its text: `Accept the current terms: TERMS:v2 PRIVACY:v1.` */
export function termsIn(text: string): string | null {
  const named = text.match(/\b[A-Z][A-Z_]*:v\d+\b/g);
  return named ? [...new Set(named)].join(' ') : null;
}
