/**
 * ADMIN Settings (M11) — signed-in account, password change (shared
 * PasswordCard) and notification preferences (shared card, server prefs
 * endpoints). Previously ADMIN had no Settings surface at all.
 */

import { useAuth } from "@/app/auth-context";
import { Card, PageHeader, SectionTitle, Txt } from "@/components/ui";
import { PasswordCard } from "@/pages/shared/PasswordCard";
import { NotificationPrefsCard } from "@/pages/shared/NotificationPrefsCard";
import "@/pages/admin/admin.css";

export function AdminSettingsPage() {
  const { user } = useAuth();

  return (
    <div className="page-body">
      <PageHeader
        title="Settings"
        subtitle="Your account, password and notification preferences"
      />

      <SectionTitle>Account</SectionTitle>
      <Card style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <Txt>
          <b>Signed in as</b> {user?.email ?? "—"}
        </Txt>
        <Txt muted>
          Role: {user?.role ?? "admin"} · Portal accounts are managed under
          Users.
        </Txt>
      </Card>

      <SectionTitle>Password</SectionTitle>
      <PasswordCard />

      <SectionTitle>Notifications</SectionTitle>
      <NotificationPrefsCard />
    </div>
  );
}
