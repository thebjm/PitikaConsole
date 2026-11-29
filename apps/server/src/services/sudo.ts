// sudo password handling for the Services panel.
//
// When a password is available (typed in the confirm dialog, or the SSH credential's password
// when the connection allows it), commands run as `sudo -S -p '<marker>' …`: sudo prints our
// marker as its prompt and reads the password from stdin. The server writes the password only
// after it sees that prompt, so a password is never sent to a command that did not ask for one
// (NOPASSWD rules, cached sudo timestamps), and by then sudo has switched terminal echo off.
// A second prompt means the password was wrong: we stop there (one attempt per request) instead
// of letting sudo retry. The password is never part of the command line or the environment.

/** sudo's prompt (`-p`). Plain ASCII without `%`, so sudo prints it literally. */
export const SUDO_PROMPT = "#pitika-sudo-prompt#";

/** How a command uses sudo. */
export type SudoMode =
  /** No sudo. */
  | "off"
  /** `sudo -n`: works with NOPASSWD rules, fails fast with "a password is required". */
  | "nopass"
  /** `sudo -S -p <marker>`: the server answers the prompt from stdin, once. */
  | "stdin";

export function sudoPrefix(mode: SudoMode): string {
  if (mode === "off") return "";
  if (mode === "nopass") return "sudo -n ";
  return `sudo -S -p '${SUDO_PROMPT}' `;
}

/** sudo's own failure messages (LC_ALL=C), for errors after the prompt was answered. */
export const SUDO_REJECTED_RE =
  /Sorry, try again|incorrect password attempt|no password was provided/i;

/**
 * Removes sudo prompts from a stream of output and counts them. A marker split across chunks is
 * held back until the next chunk (or `flush`) decides whether it is one.
 */
export class SudoPromptWatcher {
  prompts = 0;
  private held = "";

  constructor(private readonly onPrompt: (count: number) => void) {}

  /** Feed raw output; returns the text with prompts removed. */
  feed(text: string): string {
    let data = this.held + text;
    this.held = "";
    let out = "";
    for (;;) {
      const index = data.indexOf(SUDO_PROMPT);
      if (index === -1) break;
      out += data.slice(0, index);
      data = data.slice(index + SUDO_PROMPT.length);
      this.prompts += 1;
      this.onPrompt(this.prompts);
    }
    // Hold back a tail that could be the start of a marker.
    for (let keep = Math.min(SUDO_PROMPT.length - 1, data.length); keep > 0; keep -= 1) {
      if (SUDO_PROMPT.startsWith(data.slice(data.length - keep))) {
        this.held = data.slice(data.length - keep);
        data = data.slice(0, data.length - keep);
        break;
      }
    }
    return out + data;
  }

  flush(): string {
    const rest = this.held;
    this.held = "";
    return rest;
  }
}

/** Where a sudo password came from; decides the error wording when sudo rejects it. */
export type SudoPasswordSource = "typed" | "credential";

/** A password for one command. `take()` hands out the bytes once and wipes the copy after. */
export class OneTimeSudoPassword {
  private bytes: Buffer | null;

  constructor(
    password: string,
    readonly source: SudoPasswordSource,
  ) {
    this.bytes = Buffer.from(`${password}\n`, "utf8");
  }

  /** The password line (with "\n"); null once used or wiped. */
  take(): Buffer | null {
    const bytes = this.bytes;
    this.bytes = null;
    return bytes;
  }

  /** Overwrite and drop the bytes (safe to call more than once). */
  wipe(): void {
    if (this.bytes !== null) this.bytes.fill(0);
    this.bytes = null;
  }
}
