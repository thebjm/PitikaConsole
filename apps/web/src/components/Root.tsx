import { AppShell } from "./AppShell";
import { AboutDialog } from "./AboutDialog";
import { CopyrightFooter } from "./CopyrightFooter";
import { AuthGate } from "../features/auth/AuthGate";
import { useApplyTheme } from "../lib/applyTheme";
import { useBranding, useBrandingDocument } from "../lib/branding";

/**
 * Theme on <html> for every screen, including sign-in and setup. Every screen also gets the fixed
 * copyright footer below it and the Help → About dialog; the tab icon follows the branding.
 */
export function Root() {
  useApplyTheme();
  useBrandingDocument(useBranding());
  return (
    <div className="flex h-dvh flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto">
        <AuthGate>
          <AppShell />
        </AuthGate>
      </div>
      <CopyrightFooter />
      <AboutDialog />
    </div>
  );
}
