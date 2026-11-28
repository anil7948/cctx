import { buildFtsTokens } from "../store/file-index.js";

export interface ParsedQuery {
  /** Case-preserved code-shaped tokens — drive ripgrep exact search. */
  identifiers: string[];
  /** Lowercased prose tokens (stopwords removed) — drive FTS matching. */
  keywords: string[];
}

const IDENTIFIER_RE = /[A-Za-z_$][\w$]*/g;

function looksLikeIdentifier(tok: string): boolean {
  if (tok.includes("_") || tok.includes("$")) return true;
  // camelCase / PascalCase-with-interior-caps
  if (/[a-z][A-Z]/.test(tok)) return true;
  // Long single words are usually symbol names in code queries
  return tok.length >= 5 && /^[A-Za-z]/.test(tok);
}

/**
 * Split a free-form query into ripgrep patterns and FTS keywords.
 * Dotted references ("cfg.enforcement.mode") contribute both the full parts
 * and their segments; identifiers keep their original casing so ripgrep can
 * match exactly while staying case-insensitive via -i.
 */
export function parseQuery(query: string): ParsedQuery {
  const identifiers: string[] = [];
  const seen = new Set<string>();
  for (const match of query.matchAll(IDENTIFIER_RE)) {
    const tok = match[0]!;
    if (looksLikeIdentifier(tok) && !seen.has(tok.toLowerCase())) {
      seen.add(tok.toLowerCase());
      identifiers.push(tok);
    }
  }
  return {
    identifiers: identifiers.slice(0, 8),
    keywords: buildFtsTokens(query).slice(0, 12),
  };
}
