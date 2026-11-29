import { AppShell } from "./AppShell";
import { AuthGate } from "../features/auth/AuthGate";
import { useApplyTheme } from "../lib/applyTheme";

/** Theme on <html> for every screen, including sign-in and setup. */
export function Root() {
  useApplyTheme();
  return (
    <AuthGate>
      <AppShell />
    </AuthGate>
  );
}
