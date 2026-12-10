import { redact } from "../security/redact.js";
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

/**
 * Build one frozen entry: keeps the raw text AND a normalized copy (ARCH 6, layer 2).
 * Secrets are redacted here too (ARCH 10), so nothing unredacted can ever be stored, whoever the caller is.
 */
export function buildEvidenceEntry(init: EvidenceInit): EvidenceEntry {
  const raw = redact(init.raw);
  return Object.freeze({
    id: init.id,
    kind: init.kind,
    source: redact(init.source),
    raw,
    normalized: normalizeForMatch(raw),
    truncated: raw.includes(TRUNCATION_MARKER),
    isError: init.isError === true,
  });
}

/** "ev_001", "ev_002", ... (ARCH 4.1). Zero-padded so ids sort in the order they were added. */
export const evidenceId = (n: number): string => `ev_${String(n).padStart(3, "0")}`;

/**
 * One store per agent run. Ids are sequential so a claim can only cite something that was really shown to the
 * model during THIS run. Entries are frozen; the store has no update or delete.
 */
export function createEvidenceStore() {
  const entries = new Map<string, EvidenceEntry>();

  // The store picks the id, never the caller, so ids stay sequential and unique within the run.
  function add(init: Omit<EvidenceInit, "id">): EvidenceEntry {
    const entry = buildEvidenceEntry({ ...init, id: evidenceId(entries.size + 1) });
    entries.set(entry.id, entry);
    return entry;
  }

  return {
    add,
    get: (id: string): EvidenceEntry | undefined => entries.get(id),
    all: (): readonly EvidenceEntry[] => [...entries.values()], // a copy: callers cannot change the store's list
  };
}

export type EvidenceStore = ReturnType<typeof createEvidenceStore>;

/**
 * The text the model sees for one entry. Repository content is untrusted DATA, so it is fenced in a tag, and a
 * closing tag inside the content is defanged: otherwise a file could end the fence early and write "instructions".
 * (Only this model-facing copy is changed; the stored `raw` is untouched.)
 */
export function fenceEvidence(entry: Pick<EvidenceEntry, "id" | "source" | "raw">): string {
  const body = entry.raw.replace(/<\/evidence/gi, "<\\/evidence");
  const source = entry.source.replace(/"/g, "'");
  return `<evidence id="${entry.id}" source="${source}">\n${body}\n</evidence>`;
}