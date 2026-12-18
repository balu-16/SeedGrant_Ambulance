/**
 * HOSPITAL Settings (plan §4.2) — read-only hospital profile card (own
 * hospital, scoped server-side) and the shared change-password card.
 * Notification preferences land with the realtime phase.
 */

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/app/auth-context";
import { currentNavItem, type PortalRole } from "@/app/nav";
import { useLocation } from "react-router-dom";
import { Button, Card, Empty, Field, PageHeader, SectionTitle, Txt } from "@/components/ui";
import { listHospitals, patchMyHospital } from "@/services/portal";
import type { Hospital } from "@/types/portal";
import { Loading, InlineError } from "@/pages/shared/bits";
import { PasswordCard } from "@/pages/shared/PasswordCard";
import { NotificationPrefsCard } from "@/pages/shared/NotificationPrefsCard";

function HospitalProfileForm({ hospital }: { hospital: Hospital }) {
  const qc = useQueryClient();
  const [name, setName] = useState(hospital.name);
  const [address, setAddress] = useState(hospital.address ?? "");
  const [phone, setPhone] = useState(hospital.phone ?? "");
  const [lat, setLat] = useState(
    hospital.latitude != null ? String(hospital.latitude) : "",
  );
  const [lng, setLng] = useState(
    hospital.longitude != null ? String(hospital.longitude) : "",
  );
  const [msg, setMsg] = useState<string | null>(null);

  const save = useMutation({
    mutationFn: () => {
      const body: Partial<{
        name: string;
        address: string;
        phone: string;
        latitude: number;
        longitude: number;
      }> = {};
      if (name.trim() && name.trim() !== hospital.name) body.name = name.trim();
      if (address.trim() !== (hospital.address ?? "")) body.address = address.trim();
      if (phone.trim() !== (hospital.phone ?? "")) body.phone = phone.trim();
      const num = (label: string, raw: string) => {
        if (!raw.trim()) return undefined;
        const v = Number(raw);
        if (!Number.isFinite(v)) throw new Error(`${label} must be a number.`);
        return v;
      };
      const la = num("Latitude", lat);
      const lo = num("Longitude", lng);
      if (la !== undefined && (la < -90 || la > 90))
        throw new Error("Latitude must be between -90 and 90.");
      if (lo !== undefined && (lo < -180 || lo > 180))
        throw new Error("Longitude must be between -180 and 180.");
      if (la !== undefined && la !== hospital.latitude) body.latitude = la;
      if (lo !== undefined && lo !== hospital.longitude) body.longitude = lo;
      if (Object.keys(body).length === 0) throw new Error("No changes to save.");
      return patchMyHospital(body);
    },
    onSuccess: () => {
      setMsg("Saved.");
      void qc.invalidateQueries({ queryKey: ["hospitals"] });
    },
    onError: (e) =>
      setMsg(e instanceof Error ? e.message : "Could not save — try again."),
  });

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4, marginTop: 8 }}>
      <Txt style={{ fontWeight: 600, fontSize: 14 }}>Edit profile</Txt>
      <Field label="Name" value={name} onChange={(e) => setName(e.target.value)} />
      <Field label="Address" value={address} onChange={(e) => setAddress(e.target.value)} />
      <Field label="Phone" value={phone} onChange={(e) => setPhone(e.target.value)} />
      <Field label="Latitude" value={lat} onChange={(e) => setLat(e.target.value)} placeholder="Leave blank to keep current" />
      <Field label="Longitude" value={lng} onChange={(e) => setLng(e.target.value)} placeholder="Leave blank to keep current" />
      {msg ? <Txt muted>{msg}</Txt> : null}
      <div>
        <Button
          title={save.isPending ? "Saving…" : "Save profile"}
          onClick={() => save.mutate()}
          disabled={save.isPending}
        />
      </div>
    </div>
  );
}

export function HospitalSettingsPage() {
  const { user } = useAuth();
  const { pathname } = useLocation();
  const item = currentNavItem(pathname, (user?.role ?? "hospital") as PortalRole);

  const hospitals = useQuery({ queryKey: ["hospitals"], queryFn: listHospitals });

  const hospital =
    (hospitals.data ?? []).find((h) => h.id === user?.hospital_id) ?? null;

  const rows: { label: string; value: string }[] = hospital
    ? [
        { label: "Name", value: hospital.name },
        { label: "Address", value: hospital.address ?? "—" },
        { label: "Phone", value: hospital.phone ?? "—" },
        {
          label: "Coordinates",
          value:
            hospital.latitude !== null && hospital.longitude !== null
              ? `${hospital.latitude.toFixed(5)}, ${hospital.longitude.toFixed(5)}`
              : "—",
        },
        { label: "Hospital ID", value: hospital.id },
      ]
    : [];

  return (
    <div className="page-body">
      <PageHeader
        title="Settings"
        subtitle={item?.subtitle ?? "Profile, password and notification preferences"}
      />

      <SectionTitle>Hospital Profile</SectionTitle>
      {hospitals.error ? (
        <InlineError error={hospitals.error} fallback="Could not load the hospital profile." />
      ) : hospitals.isLoading ? (
        <Loading label="Loading hospital profile" />
      ) : hospital === null ? (
        <Empty
          icon="local_hospital"
          title="Hospital profile unavailable"
          body="Your account is not linked to a hospital yet — ask an administrator to assign one."
        />
      ) : (
        <Card style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {rows.map((row) => (
            <div
              key={row.label}
              style={{
                display: "flex",
                gap: 14,
                alignItems: "baseline",
                flexWrap: "wrap",
              }}
            >
              <Txt muted style={{ minWidth: 110, fontSize: 12, fontWeight: 600, textTransform: "uppercase" }}>
                {row.label}
              </Txt>
              <Txt>{row.value}</Txt>
            </div>
          ))}
          <Txt muted style={{ fontSize: 12 }}>
            You can update your hospital&apos;s contact details and location
            below — changes save to your own hospital only.
          </Txt>
          <HospitalProfileForm hospital={hospital} />
        </Card>
      )}

      <SectionTitle>Password</SectionTitle>
      <PasswordCard />

      <SectionTitle>Notifications</SectionTitle>
      <NotificationPrefsCard />
    </div>
  );
}
