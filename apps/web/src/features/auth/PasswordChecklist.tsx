import {
  DEFAULT_PASSWORD_POLICY,
  PASSWORD_POLICY_DESCRIPTIONS,
  checkPasswordPolicy,
  passwordStrengthScore,
} from "@pitikaconsole/shared";
import type { PasswordPolicyLevel } from "@pitikaconsole/shared";

const LABELS = ["Very weak", "Weak", "Fair", "Good", "Strong"] as const;
const BAR = [
  "bg-rose-500",
  "bg-orange-500",
  "bg-amber-500",
  "bg-lime-500",
  "bg-emerald-500",
] as const;

/** Live strength meter plus what the password policy still needs. */
export function PasswordChecklist({
  password,
  username,
  level = DEFAULT_PASSWORD_POLICY,
}: {
  password: string;
  username: string;
  level?: PasswordPolicyLevel | undefined;
}) {
  if (password === "") {
    return (
      <p className="text-xs text-slate-500 dark:text-slate-400">
        Policy ({level}): {PASSWORD_POLICY_DESCRIPTIONS[level]}
      </p>
    );
  }
  const problems = checkPasswordPolicy(password, level, username);
  const score = passwordStrengthScore(password);
  return (
    <div className="space-y-1" aria-live="polite">
      <div className="flex items-center gap-2">
        <div className="flex h-1.5 flex-1 gap-0.5" aria-hidden="true">
          {[0, 1, 2, 3].map((i) => (
            <span
              key={i}
              className={`h-full flex-1 rounded ${i < score ? BAR[score] : "bg-slate-200 dark:bg-slate-700"}`}
            />
          ))}
        </div>
        <span className="text-xs text-slate-500 dark:text-slate-400">{LABELS[score]}</span>
      </div>
      {problems.length === 0 ? (
        <p className="text-xs text-emerald-600 dark:text-emerald-400">Meets the {level} policy.</p>
      ) : (
        <ul className="list-disc space-y-0.5 pl-5 text-xs text-amber-700 dark:text-amber-400">
          {problems.map((problem) => (
            <li key={problem.message}>{problem.message}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
