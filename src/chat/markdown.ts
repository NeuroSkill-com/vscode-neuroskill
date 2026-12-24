/**
 * Markdown for the chat's replies, rendered in the extension (not the page)
 * so it can be tested: headings, lists (nested, numbered, task), quotes,
 * tables, rules, fenced code with a light highlight, and inline code, bold,
 * italic, strikethrough, links and file references. Everything is escaped
 * first; the only markup is what this file writes. Made for text that is
 * still streaming: an unclosed fence is shown as code as it grows.
 */

export interface Rendered {
  html: string;
  /** The finished code blocks, in order, for Copy / Insert (`data-k`). */
  codes: string[];
}

/** Labels the page shows on code blocks. */
export interface MarkdownLabels {
  copy: string;
  insert: string;
  insertTitle: string;
}

import { highlight } from "./highlight";

export { highlight };

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function renderMarkdown(src: string, labels: MarkdownLabels): Rendered {
  const codes: string[] = [];
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const html = blocks(lines, 0, lines.length, codes, labels);
  return { html, codes };
}

// ── Blocks ──────────────────────────────────────────────────────────────────

const FENCE = /^(\s*)(`{3,}|~{3,})\s*([\w+#.-]*)/;
const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const QUOTE = /^\s{0,3}>\s?/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

function blocks(lines: string[], from: number, to: number, codes: string[], labels: MarkdownLabels): string {
  let out = "";
  let i = from;
  let para: string[] = [];
  const flush = () => {
    if (para.length) out += `<p>${para.map(inline).join("<br>")}</p>`;
    para = [];
  };

  while (i < to) {
    const line = lines[i];

    const fence = FENCE.exec(line);
    if (fence) {
      flush();
      const marker = fence[2];
      const lang = fence[3].toLowerCase();
      const body: string[] = [];
      let j = i + 1;
      // Lines lose the fence's own indent (a fence inside a list item).
      const pad = fence[1].length;
      while (j < to && !lines[j].trim().startsWith(marker)) {
        const l = lines[j++];
        body.push(l.slice(Math.min(pad, l.search(/\S|$/))));
      }
      const closed = j < to;
      out += codeBlock(body.join("\n"), lang, closed, codes, labels);
      i = closed ? j + 1 : j;
      continue;
    }

    if (!line.trim()) {
      flush();
      i++;
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      flush();
      const level = Math.min(6, heading[1].length + 2); // h3–h6: the panel is narrow
      out += `<h${level}>${inline(heading[2])}</h${level}>`;
      i++;
      continue;
    }

    if (RULE.test(line)) {
      flush();
      out += "<hr>";
      i++;
      continue;
    }

    if (QUOTE.test(line)) {
      flush();
      const inner: string[] = [];
      while (i < to && QUOTE.test(lines[i])) inner.push(lines[i++].replace(QUOTE, ""));
      out += `<blockquote>${blocks(inner, 0, inner.length, codes, labels)}</blockquote>`;
      continue;
    }

    if (line.includes("|") && i + 1 < to && TABLE_SEP.test(lines[i + 1])) {
      flush();
      const head = cells(line);
      const align = cells(lines[i + 1]).map((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : c.startsWith(":") ? "left" : ""));
      let j = i + 2;
      const rows: string[][] = [];
      while (j < to && lines[j].includes("|") && lines[j].trim()) rows.push(cells(lines[j++]));
      const td = (tag: string, c: string, k: number) => `<${tag}${align[k] ? ` style="text-align:${align[k]}"` : ""}>${inline(c)}</${tag}>`;
      out += `<div class="table"><table><thead><tr>${head.map((c, k) => td("th", c, k)).join("")}</tr></thead><tbody>${rows
        .map((r) => `<tr>${head.map((_, k) => td("td", r[k] ?? "", k)).join("")}</tr>`)
        .join("")}</tbody></table></div>`;
      i = j;
      continue;
    }

    if (ITEM.test(line)) {
      flush();
      const [html, next] = list(lines, i, to, codes, labels);
      out += html;
      i = next;
      continue;
    }

    para.push(line.trim());
    i++;
  }
  flush();
  return out;
}

/** A list from `start`, with items indented further nested in it. */
function list(lines: string[], start: number, to: number, codes: string[], labels: MarkdownLabels): [string, number] {
  const first = ITEM.exec(lines[start])!;
  const indent = first[1].length;
  const ordered = /\d/.test(first[2]);
  const startNum = ordered ? parseInt(first[2], 10) : 1;
  let out = ordered ? `<ol${startNum !== 1 ? ` start="${startNum}"` : ""}>` : "<ul>";
  let i = start;
  while (i < to) {
    const m = ITEM.exec(lines[i]);
    if (!m || m[1].length !== indent || /\d/.test(m[2]) !== ordered) break;
    // The item: its first line, then lines indented past the marker.
    const content = m[1].length + m[2].length + 1;
    const body: string[] = [m[3]];
    let j = i + 1;
    while (j < to) {
      const l = lines[j];
      if (!l.trim()) {
        // A blank line inside the item only if the item goes on after it.
        if (j + 1 < to && lines[j + 1].search(/\S/) > indent) {
          body.push("");
          j++;
          continue;
        }
        break;
      }
      const sub = ITEM.exec(l);
      if (sub && sub[1].length <= indent) break;
      if (!sub && l.search(/\S/) <= indent && !FENCE.test(l)) {
        // A lazy continuation of the item's text.
        body.push(l.trim());
        j++;
        continue;
      }
      body.push(l.slice(Math.min(l.search(/\S/), content)));
      j++;
    }
    let task = "";
    const t = /^\[([ xX])\]\s+/.exec(body[0]);
    if (t) {
      body[0] = body[0].slice(t[0].length);
      task = `<input type="checkbox" disabled${t[1] !== " " ? " checked" : ""}> `;
    }
    const inner = blocks(body, 0, body.length, codes, labels);
    // A one-paragraph item without its <p>, as lists usually look.
    const tight = inner.startsWith("<p>") && inner.indexOf("<p>", 3) < 0 ? inner.replace(/^<p>/, "").replace(/<\/p>/, "") : inner;
    out += `<li${task ? ' class="task"' : ""}>${task}${tight}</li>`;
    i = j;
  }
  return [out + (ordered ? "</ol>" : "</ul>"), i];
}

function cells(row: string): string[] {
  let r = row.trim();
  if (r.startsWith("|")) r = r.slice(1);
  if (r.endsWith("|") && !r.endsWith("\\|")) r = r.slice(0, -1);
  return r.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
}

function codeBlock(code: string, lang: string, closed: boolean, codes: string[], labels: MarkdownLabels): string {
  const body = `<pre><code>${highlight(code, lang)}</code></pre>`;
  const label = lang ? `<span class="lang">${esc(lang)}</span>` : "<span></span>";
  if (!closed) return `<div class="code">${body}</div>`; // still streaming: no buttons yet
  codes.push(code);
  const k = codes.length - 1;
  return (
    `<div class="code"><div class="bar">${label}<span class="acts">` +
    `<button class="secondary" data-act="copy" data-k="${k}">${esc(labels.copy)}</button>` +
    `<button class="secondary" data-act="insert" data-k="${k}" title="${esc(labels.insertTitle)}">${esc(labels.insert)}</button>` +
    `</span></div>${body}</div>`
  );
}

// ── Inline ──────────────────────────────────────────────────────────────────

/** A path the model names, "src/a.ts" or "src/a.ts:12": opens the file. */
const FILE_REF = /^(?:\.{0,2}\/)?[\w@.-]+(?:\/[\w@.-]+)*\.[A-Za-z0-9]{1,8}(?::(\d+))?$/;

function inline(text: string): string {
  // Code spans and links first, kept out of the other rules as placeholders.
  const held: string[] = [];
  const hold = (html: string) => `\u0000${held.push(html) - 1}\u0000`;

  let s = text.replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, (_, _t, code: string) => hold(codeSpan(code.trim())));
  s = s.replace(/!?\[([^\]\n]+)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g, (_, label: string, url: string) => hold(link(url, emphasis(esc(label)))));
  s = s.replace(/\bhttps?:\/\/[^\s<>()]+[^\s<>().,;:!?'"\]]/g, (url) => hold(link(url, esc(url))));
  s = emphasis(esc(s));
  return s.replace(/\u0000(\d+)\u0000/g, (_, k: string) => held[Number(k)]);
}

function emphasis(s: string): string {
  return s
    .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^\w])__(?=\S)([\s\S]*?\S)__(?!\w)/g, "$1<strong>$2</strong>")
    .replace(/(^|[^*\w])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?!\*)/g, "$1<em>$2</em>")
    .replace(/(^|[^\w])_(?=[^\s_])([^_\n]*?[^\s_])_(?!\w)/g, "$1<em>$2</em>")
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "<del>$1</del>");
}

function codeSpan(code: string): string {
  const m = FILE_REF.exec(code);
  if (!m || /^\d/.test(code)) return `<code>${esc(code)}</code>`;
  const path = m[1] ? code.slice(0, code.lastIndexOf(":")) : code;
  return `<a class="file" data-path="${esc(path)}"${m[1] ? ` data-line="${m[1]}"` : ""}><code>${esc(code)}</code></a>`;
}

/** A web link opens in the browser (via the extension); anything else as a file. */
function link(url: string, labelHtml: string): string {
  if (/^(https?:|mailto:)/i.test(url)) return `<a class="url" data-href="${esc(url)}" title="${esc(url)}">${labelHtml}</a>`;
  if (/^[a-z][\w+.-]*:/i.test(url)) return labelHtml; // javascript:, command:, … — not a link
  const m = /^(.*?)(?:#L?(\d+)|:(\d+))?$/.exec(url)!;
  const line = m[2] ?? m[3];
  return `<a class="file" data-path="${esc(m[1])}"${line ? ` data-line="${line}"` : ""}>${labelHtml}</a>`;
}
