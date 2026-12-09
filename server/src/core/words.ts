/**
 * Lowercase ASCII letters and digits, with every other run turned into one hyphen and accents dropped, at most 40
 * characters; `fallback` when nothing is left.
 */
export function slugify(raw: string, fallback: string): string {
  const slug = raw
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  return slug || fallback;
}
