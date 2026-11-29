/**
 * A deliberately small XML reader for import files (mRemoteNG, Guacamole). It understands
 * elements, attributes, text, comments, CDATA and the XML declaration, and REFUSES any DOCTYPE
 * or ENTITY declaration, so entity-expansion and external-entity tricks cannot work. Only the
 * five predefined entities and numeric character references are decoded.
 */
export interface XmlElement {
  name: string;
  attrs: Record<string, string>;
  children: XmlElement[];
  text: string;
}

export class XmlError extends Error {
  override readonly name = "XmlError";
}

const PREDEFINED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

export function decodeXmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, entity: string) => {
    if (entity.startsWith("#x")) {
      const code = Number.parseInt(entity.slice(2), 16);
      return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : "";
    }
    if (entity.startsWith("#")) {
      const code = Number(entity.slice(1));
      return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : "";
    }
    const value = PREDEFINED[entity];
    if (value === undefined) throw new XmlError(`Unknown entity &${entity};`);
    return value;
  });
}

const NAME = /^[A-Za-z_][\w.:-]*/;

export function parseXml(input: string, maxElements = 100_000): XmlElement {
  const text = input.startsWith("\uFEFF") ? input.slice(1) : input;
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) {
    throw new XmlError("DOCTYPE/ENTITY declarations are not allowed in import files");
  }
  const root: XmlElement = { name: "#document", attrs: {}, children: [], text: "" };
  const stack: XmlElement[] = [root];
  let i = 0;
  let count = 0;
  const top = (): XmlElement => stack[stack.length - 1] ?? root;
  while (i < text.length) {
    const lt = text.indexOf("<", i);
    if (lt === -1) {
      top().text += decodeXmlEntities(text.slice(i));
      break;
    }
    if (lt > i) top().text += decodeXmlEntities(text.slice(i, lt));
    if (text.startsWith("<!--", lt)) {
      const end = text.indexOf("-->", lt + 4);
      if (end === -1) throw new XmlError("Unclosed comment");
      i = end + 3;
    } else if (text.startsWith("<![CDATA[", lt)) {
      const end = text.indexOf("]]>", lt + 9);
      if (end === -1) throw new XmlError("Unclosed CDATA section");
      top().text += text.slice(lt + 9, end);
      i = end + 3;
    } else if (text.startsWith("<?", lt)) {
      const end = text.indexOf("?>", lt + 2);
      if (end === -1) throw new XmlError("Unclosed processing instruction");
      i = end + 2;
    } else if (text.startsWith("</", lt)) {
      const end = text.indexOf(">", lt);
      if (end === -1) throw new XmlError("Unclosed end tag");
      const name = text.slice(lt + 2, end).trim();
      const open = stack.pop();
      if (open === undefined || open === root || open.name !== name) {
        throw new XmlError(`Mismatched end tag </${name}>`);
      }
      i = end + 1;
    } else {
      const nameMatch = NAME.exec(text.slice(lt + 1, lt + 200));
      if (!nameMatch) throw new XmlError("Invalid tag");
      const element: XmlElement = { name: nameMatch[0], attrs: {}, children: [], text: "" };
      count += 1;
      if (count > maxElements) throw new XmlError("Too many elements");
      let j = lt + 1 + nameMatch[0].length;
      let selfClosing = false;
      for (;;) {
        while (j < text.length && /\s/.test(text[j] ?? "")) j += 1;
        if (j >= text.length) throw new XmlError(`Unclosed tag <${element.name}>`);
        if (text.startsWith("/>", j)) {
          selfClosing = true;
          j += 2;
          break;
        }
        if (text[j] === ">") {
          j += 1;
          break;
        }
        const attr = NAME.exec(text.slice(j, j + 200));
        if (!attr) throw new XmlError(`Invalid attribute in <${element.name}>`);
        j += attr[0].length;
        while (/\s/.test(text[j] ?? "")) j += 1;
        if (text[j] !== "=") throw new XmlError(`Attribute ${attr[0]} has no value`);
        j += 1;
        while (/\s/.test(text[j] ?? "")) j += 1;
        const quote = text[j];
        if (quote !== '"' && quote !== "'") throw new XmlError(`Unquoted attribute ${attr[0]}`);
        const close = text.indexOf(quote, j + 1);
        if (close === -1) throw new XmlError(`Unclosed attribute ${attr[0]}`);
        element.attrs[attr[0]] = decodeXmlEntities(text.slice(j + 1, close));
        j = close + 1;
      }
      top().children.push(element);
      if (!selfClosing) stack.push(element);
      i = j;
    }
  }
  if (stack.length !== 1) throw new XmlError(`Unclosed element <${top().name}>`);
  const [first] = root.children;
  if (first === undefined) throw new XmlError("No XML root element");
  return first;
}

/** Local name without a namespace prefix ("mrng:Connections" → "Connections"). */
export function localName(element: XmlElement): string {
  const colon = element.name.indexOf(":");
  return colon === -1 ? element.name : element.name.slice(colon + 1);
}
