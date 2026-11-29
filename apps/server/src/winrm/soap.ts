// WS-Management SOAP envelopes for the Windows Remote Shell (WinRS) resource, and small,
// namespace-prefix-agnostic readers for the replies. No XML library: the replies we read have a
// fixed, simple shape, and every value we put in is escaped.
import { randomUUID } from "node:crypto";

export const NS = {
  soap: "http://www.w3.org/2003/05/soap-envelope",
  addressing: "http://schemas.xmlsoap.org/ws/2004/08/addressing",
  wsman: "http://schemas.dmtf.org/wbem/wsman/1/wsman.xsd",
  msWsman: "http://schemas.microsoft.com/wbem/wsman/1/wsman.xsd",
  shell: "http://schemas.microsoft.com/wbem/wsman/1/windows/shell",
} as const;

export const SHELL_RESOURCE = "http://schemas.microsoft.com/wbem/wsman/1/windows/shell/cmd";
export const ACTIONS = {
  create: "http://schemas.xmlsoap.org/ws/2004/09/transfer/Create",
  delete: "http://schemas.xmlsoap.org/ws/2004/09/transfer/Delete",
  command: "http://schemas.microsoft.com/wbem/wsman/1/windows/shell/Command",
  receive: "http://schemas.microsoft.com/wbem/wsman/1/windows/shell/Receive",
  signal: "http://schemas.microsoft.com/wbem/wsman/1/windows/shell/Signal",
} as const;
export const SIGNAL_TERMINATE =
  "http://schemas.microsoft.com/wbem/wsman/1/windows/shell/signal/terminate";
export const STATE_DONE =
  "http://schemas.microsoft.com/wbem/wsman/1/windows/shell/CommandState/Done";
/** WSManFault code for "no output within the operation timeout": simply poll again. */
export const WSMAN_TIMED_OUT = "2150858793";

export function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function xmlUnescape(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, "&");
}

export interface EnvelopeInput {
  to: string;
  action: string;
  shellId?: string;
  options?: Record<string, string>;
  /** ISO 8601 duration, e.g. PT20S. */
  operationTimeout?: string;
  body: string;
  messageId?: string;
}

export function envelope(input: EnvelopeInput): string {
  const selector =
    input.shellId === undefined
      ? ""
      : `<wsman:SelectorSet><wsman:Selector Name="ShellId">${xmlEscape(input.shellId)}</wsman:Selector></wsman:SelectorSet>`;
  const options =
    input.options === undefined
      ? ""
      : `<wsman:OptionSet>${Object.entries(input.options)
          .map(
            ([name, value]) =>
              `<wsman:Option Name="${xmlEscape(name)}">${xmlEscape(value)}</wsman:Option>`,
          )
          .join("")}</wsman:OptionSet>`;
  return (
    `<?xml version="1.0" encoding="utf-8"?>` +
    `<s:Envelope xmlns:s="${NS.soap}" xmlns:wsa="${NS.addressing}" xmlns:wsman="${NS.wsman}" xmlns:p="${NS.msWsman}" xmlns:rsp="${NS.shell}">` +
    `<s:Header>` +
    `<wsa:To>${xmlEscape(input.to)}</wsa:To>` +
    `<wsman:ResourceURI s:mustUnderstand="true">${SHELL_RESOURCE}</wsman:ResourceURI>` +
    `<wsa:ReplyTo><wsa:Address s:mustUnderstand="true">http://schemas.xmlsoap.org/ws/2004/08/addressing/role/anonymous</wsa:Address></wsa:ReplyTo>` +
    `<wsa:Action s:mustUnderstand="true">${input.action}</wsa:Action>` +
    `<wsman:MaxEnvelopeSize s:mustUnderstand="true">512000</wsman:MaxEnvelopeSize>` +
    `<wsa:MessageID>uuid:${input.messageId ?? randomUUID().toUpperCase()}</wsa:MessageID>` +
    `<wsman:Locale xml:lang="en-US" s:mustUnderstand="false"/>` +
    `<p:DataLocale xml:lang="en-US" s:mustUnderstand="false"/>` +
    `<wsman:OperationTimeout>${input.operationTimeout ?? "PT60S"}</wsman:OperationTimeout>` +
    selector +
    options +
    `</s:Header><s:Body>${input.body}</s:Body></s:Envelope>`
  );
}

export const bodies = {
  createShell: () =>
    `<rsp:Shell><rsp:InputStreams>stdin</rsp:InputStreams><rsp:OutputStreams>stdout stderr</rsp:OutputStreams></rsp:Shell>`,
  command: (command: string) =>
    `<rsp:CommandLine><rsp:Command>${xmlEscape(command)}</rsp:Command></rsp:CommandLine>`,
  receive: (commandId: string) =>
    `<rsp:Receive><rsp:DesiredStream CommandId="${xmlEscape(commandId)}">stdout stderr</rsp:DesiredStream></rsp:Receive>`,
  signal: (commandId: string) =>
    `<rsp:Signal CommandId="${xmlEscape(commandId)}"><rsp:Code>${SIGNAL_TERMINATE}</rsp:Code></rsp:Signal>`,
};

/** Text content of the first element with this local name (any prefix). */
export function elementText(xml: string, localName: string): string | null {
  const re = new RegExp(
    `<(?:[\\w.-]+:)?${localName}\\b[^>]*?(?:/>|>([\\s\\S]*?)</(?:[\\w.-]+:)?${localName}>)`,
  );
  const match = re.exec(xml);
  if (match === null) return null;
  return xmlUnescape(match[1] ?? "").trim();
}

export function attribute(tag: string, name: string): string | null {
  const match = new RegExp(`\\b(?:[\\w.-]+:)?${name}\\s*=\\s*"([^"]*)"`).exec(tag);
  return match?.[1] === undefined ? null : xmlUnescape(match[1]);
}

export function parseShellId(xml: string): string | null {
  const selector = /<(?:[\w.-]+:)?Selector\b[^>]*\bName="ShellId"[^>]*>([^<]+)</.exec(xml);
  if (selector?.[1] !== undefined) return xmlUnescape(selector[1]).trim();
  return elementText(xml, "ShellId");
}

export function parseCommandId(xml: string): string | null {
  return elementText(xml, "CommandId");
}

export interface ReceiveResult {
  stdout: Buffer;
  stderr: Buffer;
  done: boolean;
  exitCode: number | null;
}

export function parseReceive(xml: string): ReceiveResult {
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  const re = /<(?:[\w.-]+:)?Stream\b([^>]*?)(?:\/>|>([^<]*)<\/(?:[\w.-]+:)?Stream>)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(xml)) !== null) {
    const name = attribute(match[1] ?? "", "Name");
    const data = (match[2] ?? "").trim();
    if (data === "") continue;
    const bytes = Buffer.from(data, "base64");
    if (name === "stdout") stdout.push(bytes);
    else if (name === "stderr") stderr.push(bytes);
  }
  const stateTag = /<(?:[\w.-]+:)?CommandState\b([^>]*)>/.exec(xml);
  const state = stateTag === null ? null : attribute(stateTag[1] ?? "", "State");
  const exit = elementText(xml, "ExitCode");
  return {
    stdout: Buffer.concat(stdout),
    stderr: Buffer.concat(stderr),
    done: state === STATE_DONE,
    exitCode: exit === null || exit === "" ? null : Number(exit),
  };
}

export interface SoapFault {
  /** WSManFault Code attribute (a decimal HRESULT-like number) when present. */
  wsmanCode: string | null;
  subcode: string | null;
  message: string;
}

export function parseFault(xml: string): SoapFault | null {
  if (!/<(?:[\w.-]+:)?Fault\b/.test(xml)) return null;
  const wsmanTag = /<(?:[\w.-]+:)?WSManFault\b([^>]*)>/.exec(xml);
  const wsmanCode = wsmanTag === null ? null : attribute(wsmanTag[1] ?? "", "Code");
  const subcodeBlock = elementText(xml, "Subcode");
  const subcode = subcodeBlock === null ? null : (elementText(subcodeBlock, "Value") ?? null);
  const raw = elementText(xml, "Message") ?? elementText(xml, "Text") ?? "WinRM reported an error.";
  const message = raw
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return { wsmanCode, subcode, message: message.slice(0, 400) };
}

/**
 * PowerShell writes errors to a non-console stderr as CLIXML (`#< CLIXML` + <Objs>). Pull the
 * error strings out and decode the _xHHHH_ escapes; anything else is returned as is.
 */
export function decodeClixml(text: string): string {
  if (!text.includes("#< CLIXML")) return text;
  const lines: string[] = [];
  const re = /<S S="Error">([\s\S]*?)<\/S>/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    lines.push(
      xmlUnescape(match[1] ?? "").replace(/_x([0-9A-Fa-f]{4})_/g, (_, h: string) =>
        String.fromCharCode(parseInt(h, 16)),
      ),
    );
  }
  const rest = text
    .replace(/#< CLIXML\r?\n?/g, "")
    .replace(/<Objs[\s\S]*?<\/Objs>/g, "")
    .trim();
  return (lines.join("") + (rest === "" ? "" : `\n${rest}`)).replace(/\r\n/g, "\n").trim();
}
