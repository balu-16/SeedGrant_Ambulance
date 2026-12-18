/**
 * Notification preferences card (shared by ADMIN / HOSPITAL / POLICE
 * Settings) — calls the existing server endpoints
 * GET/PUT /admin/notification-prefs via services/portal. Event keys mirror
 * server NOTIFICATION_EVENT_KEYS; absent = enabled server-side.
 */

import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Button, Card, Txt } from "@/components/ui";
import {
  fetchNotificationPrefs,
  saveNotificationPrefs,
} from "@/services/portal";
import { InlineError, Loading } from "@/pages/shared/bits";
import {
  NOTIFICATION_PREF_OPTIONS,
  withNotificationDefaults,
} from "@/pages/shared/format";

export function NotificationPrefsCard() {
  const query = useQuery({
    queryKey: ["notification-prefs"],
    queryFn: fetchNotificationPrefs,
  });
  const [draft, setDraft] = useState<Record<string, boolean> | null>(null);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);

  const prefs = draft ?? withNotificationDefaults(query.data);

  const mutation = useMutation({
    mutationFn: () => saveNotificationPrefs(prefs),
    onSuccess: (saved) => {
      setDraft(withNotificationDefaults(saved));
      setSavedMsg("Notification preferences saved.");
    },
  });

  return (
    <Card style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <Txt muted style={{ fontSize: 13 }}>
        Choose which events send a push to the driver app on your account.
        Preferences are stored per account and enforced when alerts are
        sent. Portal pages themselves show live data in the browser —
        they are not sent browser pushes.
      </Txt>
      {query.isLoading ? (
        <Loading label="Loading notification preferences" />
      ) : null}
      {query.error ? (
        <InlineError
          error={query.error}
          fallback="Could not load notification preferences."
        />
      ) : null}
      {NOTIFICATION_PREF_OPTIONS.map((opt) => (
        <label
          key={opt.key}
          style={{
            display: "flex",
            alignItems: "center",
            gap: 12,
            cursor: "pointer",
          }}
        >
          <input
            type="checkbox"
            aria-label={opt.label}
            checked={prefs[opt.key] ?? true}
            disabled={query.isLoading || mutation.isPending}
            onChange={(e) => {
              setSavedMsg(null);
              setDraft({ ...prefs, [opt.key]: e.target.checked });
            }}
          />
          <span style={{ flex: 1 }}>
            <Txt style={{ fontWeight: 600 }}>{opt.label}</Txt>
            <br />
            <Txt muted style={{ fontSize: 12 }}>
              {opt.detail}
            </Txt>
          </span>
        </label>
      ))}
      {mutation.error ? (
        <InlineError
          error={mutation.error}
          fallback="Could not save notification preferences."
        />
      ) : null}
      {savedMsg ? <Txt style={{ color: "var(--green)" }}>{savedMsg}</Txt> : null}
      <div>
        <Button
          title={mutation.isPending ? "Saving…" : "Save preferences"}
          onClick={() => mutation.mutate()}
          disabled={query.isLoading || mutation.isPending}
        />
      </div>
    </Card>
  );
}
