/**
 * HospitalPicker — searchable registry picker (Change Hospital + Profile).
 *
 * Live suggestions filter as the driver types. The not-found message is
 * shown ONLY after the driver enters a whole name and presses Search /
 * Enter: if no registry hospital matches exactly, it says so in plain
 * English and changes nothing. Picking a suggestion selects by id.
 */
import { useState } from "react";
import { StyleSheet, TextInput, View } from "react-native";

import { Button, Txt } from "@/components/ui";
import { colors as c } from "@/constants/theme";
import {
  filterHospitals,
  findHospitalByExactName,
  HOSPITAL_NOT_FOUND_MESSAGE,
  type HospitalOption,
} from "@/services/hospital-search";

export function HospitalPicker({
  hospitals,
  selectedId,
  onPick,
}: {
  hospitals: HospitalOption[];
  selectedId?: string | null;
  onPick: (hospital: HospitalOption) => void;
}) {
  const [query, setQuery] = useState("");
  const [notFound, setNotFound] = useState(false);
  const suggestions = filterHospitals(hospitals, query);

  function submit() {
    const text = query.trim();
    if (!text) return;
    const hit = findHospitalByExactName(hospitals, text);
    if (hit) {
      onPick(hit);
    } else {
      setNotFound(true);
    }
  }

  return (
    <View style={s.wrap}>
      <TextInput
        value={query}
        onChangeText={(v) => {
          setQuery(v);
          setNotFound(false);
        }}
        onSubmitEditing={submit}
        placeholder="Search hospital name"
        placeholderTextColor={c.muted}
        returnKeyType="search"
        accessibilityLabel="Search hospital name"
        style={s.input}
      />
      <Button title="Search" tone="quiet" onPress={submit} />
      {notFound ? (
        <Txt style={s.notFound}>{HOSPITAL_NOT_FOUND_MESSAGE}</Txt>
      ) : null}
      {suggestions.length === 0 && query.trim() ? (
        <Txt muted>No matches yet — press Search to confirm.</Txt>
      ) : null}
      {suggestions.map((h) => (
        <Button
          key={h.id}
          title={selectedId === h.id ? `${h.name} ✓` : h.name}
          tone="quiet"
          onPress={() => onPick(h)}
        />
      ))}
    </View>
  );
}

const s = StyleSheet.create({
  wrap: { gap: 8 },
  input: {
    borderWidth: 1,
    borderColor: "#D7E3F2",
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
    color: c.navy,
    backgroundColor: "#FFFFFF",
  },
  notFound: { color: c.red, fontWeight: "600" },
});
