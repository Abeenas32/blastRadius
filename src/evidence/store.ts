import { TRUNCATION_MARKER, type Evidence, type NewEvidence } from "./types.js";

// The store is a closure over a Map: plain functions, no classes.
// `normalize` is injected (use your shared util/normalize.ts) so this file has no hidden
// dependencies and the verifier and the store are guaranteed to normalize identically.

export type EvidenceStore = {
  add: (entry: NewEvidence) => Evidence;
  get: (id: string) => Evidence | undefined;
  has: (id: string) => boolean;
  all: () => readonly Evidence[];
};

export function createEvidenceStore(normalize: (text: string) => string): EvidenceStore {
  const items = new Map<string, Evidence>();

  const add = (entry: NewEvidence): Evidence => {
    // Sequential ids matter: the same run must produce the same ids, otherwise the
    // request hash changes and the on-disk LLM cache never hits on a rerun.
    const id = `ev${items.size + 1}`;
    const evidence: Evidence = Object.freeze({ ...entry, id, normalized: normalize(entry.raw) });
    items.set(id, evidence);
    return evidence;
  };

  return {
    add,
    get: (id) => items.get(id),
    has: (id) => items.has(id),
    all: () => [...items.values()],
  };
}

/** Cut text to `max` characters. Head-only: simple, and keeps the marker at the end. */
export function truncateText(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  return { text: `${text.slice(0, max)}\n${TRUNCATION_MARKER}`, truncated: true };
}

/** How evidence is shown to the model. The tags carry the id so a claim can cite it.
 *  The closing tag is defused inside the body so tool output cannot fake an
 *  evidence boundary (prompt injection). The stored text is NOT changed. */
export function formatEvidence(e: Pick<Evidence, "id" | "tool" | "raw">): string {
  const body = e.raw.replaceAll("</evidence", "<\\/evidence");
  return `<evidence id="${e.id}" tool="${e.tool}">\n${body}\n</evidence>`;
}