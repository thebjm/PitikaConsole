import { checkPasswordStrength } from "@pitikaconsole/shared";

/** Live strength feedback, using the same rules the server enforces. */
export function PasswordChecklist({ password, username }: { password: string; username: string }) {
  if (password === "") return null;
  const problems = checkPasswordStrength(password, username);
  if (problems.length === 0) {
    return <p className="text-xs text-emerald-600 dark:text-emerald-400">Strong enough.</p>;
  }
  return (
    <ul className="list-disc space-y-0.5 pl-5 text-xs text-amber-700 dark:text-amber-400">
      {problems.map((problem) => (
        <li key={problem.message}>{problem.message}</li>
      ))}
    </ul>
  );
}
