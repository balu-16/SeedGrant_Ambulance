/**
 * Unit tests for hospital picker search logic (services/hospital-search.ts):
 * live substring filtering as you type ("Rain" -> Rainbow…), and the
 * submit-only exact-match check behind the not-found message.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  filterHospitals,
  findHospitalByExactName,
  HOSPITAL_NOT_FOUND_MESSAGE,
} from "../services/hospital-search";

const LIST = [
  { id: "1", name: "Benz Circle Hospital" },
  { id: "2", name: "Rainbow Hospitals" },
  { id: "3", name: "Rainbow Children's Hospital" },
  { id: "4", name: "Bhabha Hospital" },
];

test("live filter: 'Rain' suggests both Rainbow hospitals", () => {
  const hits = filterHospitals(LIST, "Rain");
  assert.deepEqual(
    hits.map((h) => h.name),
    ["Rainbow Hospitals", "Rainbow Children's Hospital"],
  );
});

test("live filter: empty query returns the full list, case/space-insensitive", () => {
  assert.equal(filterHospitals(LIST, "").length, 4);
  assert.equal(filterHospitals(LIST, "  BENZ ").length, 1);
});

test("exact match: whole typed name resolves, normalized", () => {
  assert.equal(findHospitalByExactName(LIST, "rainbow hospitals")?.id, "2");
  assert.equal(
    findHospitalByExactName(LIST, "  Rainbow  Children's Hospital ")?.id,
    "3",
  );
});

test("exact match: partial or unknown names do not resolve", () => {
  assert.equal(findHospitalByExactName(LIST, "Rain"), null);
  assert.equal(findHospitalByExactName(LIST, "Rainbow"), null);
  assert.equal(findHospitalByExactName(LIST, "Somewhere Clinic"), null);
  assert.equal(findHospitalByExactName(LIST, "   "), null);
});

test("not-found message is the plain administrator wording", () => {
  assert.equal(
    HOSPITAL_NOT_FOUND_MESSAGE,
    "We cannot find this hospital. Please contact your hospital administrator.",
  );
});
