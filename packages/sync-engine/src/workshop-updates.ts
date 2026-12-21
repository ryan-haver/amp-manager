import { usableModVersion } from "./mod-version.js";

export interface WorkshopUpdate {
  result?: number;
  version?: string;
  time_updated?: number;
  file_url?: string;
}

/** Only positive, integral Unix seconds representable by Date are usable. */
export function workshopTime(value: unknown): number | undefined {
  const time = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value;
  return typeof time === "number" && Number.isInteger(time) && time > 0 && time <= 8_640_000_000_000
    ? time : undefined;
}

/** A caller-supplied revision must not be a short numeric version like 2. */
export function installedWorkshopTime(version: string): number | undefined {
  return /^\d{9,}$/.test(version.trim()) ? workshopTime(version) : undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Parse a GetPublishedFileDetails reply. Absent records, malformed envelopes,
 * and records without comparable metadata are separate outcomes for callers.
 */
export function workshopUpdates(payload: unknown): Map<string, WorkshopUpdate> {
  const malformed = (reason: string) => new Error("Steam Workshop API returned a malformed response (" + reason + ")");
  if (!isObject(payload)) throw malformed("the body is not a JSON object");
  const result = new Map<string, WorkshopUpdate>();
  const envelope = payload.response;
  if (envelope === undefined) return result;
  if (!isObject(envelope)) throw malformed("'response' is not an object");
  const records = envelope.publishedfiledetails;
  if (records === undefined) return result;
  if (!Array.isArray(records)) throw malformed("'publishedfiledetails' is not a list");
  for (const record of records) {
    if (!isObject(record)) throw malformed("'publishedfiledetails' holds an entry that is not an object");
    const value = record.publishedfileid;
    const id = Number.isSafeInteger(value) ? String(value) : value;
    if (typeof id !== "string" || !/^\d+$/.test(id)) continue;
    const row: WorkshopUpdate = {
      result: typeof record.result === "number" ? record.result : undefined,
      version: usableModVersion(typeof record.version === "number" ? String(record.version) : record.version),
      time_updated: workshopTime(record.time_updated),
      file_url: typeof record.file_url === "string" ? record.file_url.trim() : undefined,
    };
    const prior = result.get(id);
    // Repeated requests may return the same row. Conflicting records cannot
    // establish which revision is current.
    if (prior && (prior.result !== row.result || prior.version !== row.version || prior.time_updated !== row.time_updated)) {
      throw malformed("conflicting records for a Workshop item");
    }
    result.set(id, row);
  }
  return result;
}
