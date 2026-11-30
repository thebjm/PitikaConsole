import type { ReactNode } from "react";
import { useHasRole } from "../../lib/session";
import { CertificateSection, LdapSection } from "./ServerSettings";

function AdminPage({ title, children }: { title: string; children: ReactNode }) {
  const isAdmin = useHasRole("admin");
  return (
    <div className="h-full overflow-y-auto p-4 sm:p-6">
      <div className="mx-auto max-w-2xl space-y-4">
        <h1 className="text-lg font-semibold">{title}</h1>
        {isAdmin ? (
          children
        ) : (
          <p role="status" className="text-sm text-slate-500 dark:text-slate-400">
            Only admins can open this page.
          </p>
        )}
      </div>
    </div>
  );
}

/** User menu → Directory (AD / LDAP). Admins only (the server checks too). */
export function DirectoryPanel() {
  return (
    <AdminPage title="Directory (AD / LDAP)">
      <LdapSection />
    </AdminPage>
  );
}

/** User menu → HTTPS certificate. Admins only (the server checks too). */
export function CertificatePanel() {
  return (
    <AdminPage title="HTTPS certificate">
      <CertificateSection />
    </AdminPage>
  );
}
