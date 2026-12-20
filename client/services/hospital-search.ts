/**
 * Hospital search helpers for the driver app picker.
 *
 * Live filtering as the driver types (substring, case-insensitive), plus
 * an exact-match check used ONLY on Search/Enter submit: if the whole
 * typed name matches no registry hospital, the UI shows
 * HOSPITAL_NOT_FOUND_MESSAGE and changes nothing.
 */

export interface HospitalOption {
  id: string;
  name: string;
  latitude?: number | null;
  longitude?: number | null;
}

export const HOSPITAL_NOT_FOUND_MESSAGE =
  "We cannot find this hospital. Please contact your hospital administrator.";

export function normalizeHospitalText(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, " ");
}

/** Live suggestions: substring match on the name (empty query = all). */
export function filterHospitals(
  list: HospitalOption[],
  query: string,
): HospitalOption[] {
  const q = normalizeHospitalText(query);
  if (!q) return list;
  return list.filter((h) => normalizeHospitalText(h.name).includes(q));
}

/** Exact (normalized) match for the submitted whole name, or null. */
export function findHospitalByExactName(
  list: HospitalOption[],
  text: string,
): HospitalOption | null {
  const q = normalizeHospitalText(text);
  if (!q) return null;
  return list.find((h) => normalizeHospitalText(h.name) === q) ?? null;
}
