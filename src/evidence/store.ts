import { normalizeForMatch } from "../utils/normalize.js";
import { TRUNCATION_MARKER } from "../utils/text.js";
import type { EvidenceEntry } from "./types.js";

export type EvidenceInit = {
  id: string;
  kind: EvidenceEntry["kind"];
  source: string;
  raw: string;
  isError?: boolean | undefined;
};

/** Build one entry: keeps the raw text AND a normalized copy (section 4, layer 2). */
export function buildEvidenceEntry(init: EvidenceInit): EvidenceEntry {
  return {
    id: init.id,
    kind: init.kind,
    source: init.source,
    raw: init.raw,
    normalized: normalizeForMatch(init.raw),
    truncated: init.raw.includes(TRUNCATION_MARKER),
    isError: init.isError === true,
  };
}

/**
 * One store per agent run. Ids are sequential (E1, E2, ...) so a claim can only cite something that
 * was really shown to the model during THIS run.
 */
export function createEvidenceStore() {
  const entries = new Map<string, EvidenceEntry>();

  function add(init: Omit<EvidenceInit, "id">): EvidenceEntry {
    const entry = buildEvidenceEntry({ ...init, id: `E${entries.size + 1}` });
    entries.set(entry.id, entry);
    return entry;
  }

  return { add, get: (id: string) => entries.get(id), all: () => [...entries.values()] };
}

export type EvidenceStore = ReturnType<typeof createEvidenceStore>;

/**
 * The text the model sees for one entry. Repository content is untrusted DATA, so it is fenced in a tag, and a
 * closing tag inside the content is defanged: otherwise a file could end the fence early and write "instructions".
 * (Only this model-facing copy is changed; the stored `raw` is untouched.)
 */
export function fenceEvidence(entry: EvidenceEntry): string {
  const body = entry.raw.replace(/<\/evidence/gi, "<\\/evidence");
  const source = entry.source.replace(/"/g, "'");
  return `<evidence id="${entry.id}" source="${source}">\n${body}\n</evidence>`;
}