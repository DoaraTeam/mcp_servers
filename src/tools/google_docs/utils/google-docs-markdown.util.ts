export interface DocTextStyle {
  bold?: boolean;
  italic?: boolean;
  link?: { url?: string };
}

export interface DocParagraphElement {
  textRun?: {
    content?: string;
    textStyle?: DocTextStyle;
  };
}

export interface DocParagraph {
  paragraphStyle?: { namedStyleType?: string };
  bullet?: { nestingLevel?: number };
  elements?: DocParagraphElement[];
}

export interface DocTableCell {
  content?: DocStructuralElement[];
}

export interface DocTableRow {
  tableCells?: DocTableCell[];
}

export interface DocTable {
  tableRows?: DocTableRow[];
}

export interface DocStructuralElement {
  startIndex?: number;
  endIndex?: number;
  paragraph?: DocParagraph;
  table?: DocTable;
}

export interface GoogleDocPayload {
  documentId?: string;
  title?: string;
  body?: { content?: DocStructuralElement[] };
}

function formatParagraphText(paragraph: DocParagraph, inlineOnly = false): string {
  const raw = (paragraph.elements ?? [])
    .map((el) => {
      const content = el.textRun?.content ?? "";
      if (!content) return "";
      const style = el.textRun?.textStyle;
      const trimmed = content.replace(/\n$/, "");
      if (!trimmed.trim()) return content;
      let formatted = trimmed;
      if (style?.bold && style?.italic) {
        formatted = `***${formatted}***`;
      } else if (style?.bold) {
        formatted = `**${formatted}**`;
      } else if (style?.italic) {
        formatted = `*${formatted}*`;
      }
      if (style?.link?.url) {
        formatted = `[${formatted}](${style.link.url})`;
      }
      if (content.endsWith("\n")) return `${formatted}\n`;
      return formatted;
    })
    .join("");

  const cleaned = raw.replace(/\r?\n$/, "");
  if (inlineOnly) {
    return cleaned.replace(/\s+/g, " ").trim();
  }
  if (!cleaned.trim()) return "";

  const styleType = paragraph.paragraphStyle?.namedStyleType ?? "";
  if (styleType === "TITLE" || styleType === "HEADING_1") return `# ${cleaned.trim()}`;
  if (styleType === "SUBTITLE" || styleType === "HEADING_2") return `## ${cleaned.trim()}`;
  if (styleType === "HEADING_3") return `### ${cleaned.trim()}`;
  if (styleType === "HEADING_4") return `#### ${cleaned.trim()}`;

  if (paragraph.bullet) {
    const indent = "  ".repeat(paragraph.bullet.nestingLevel ?? 0);
    return `${indent}- ${cleaned.trim()}`;
  }
  return cleaned;
}

function formatTableAsMarkdown(table: DocTable): string {
  const rows = (table.tableRows ?? []).map((row) =>
    (row.tableCells ?? []).map((cell) => {
      const cellText = (cell.content ?? [])
        .map((el) => {
          if (!el.paragraph) return "";
          return formatParagraphText(el.paragraph, true);
        })
        .filter(Boolean)
        .join(" ");
      return cellText.replace(/\|/g, "\\|");
    }),
  );
  if (rows.length === 0) return "";
  const colCount = Math.max(...rows.map((r) => r.length), 1);
  const padRow = (r: string[]) => {
    const out = [...r];
    while (out.length < colCount) out.push("");
    return `| ${out.join(" | ")} |`;
  };
  const header = padRow(rows[0]);
  const separator = `| ${Array(colCount).fill("---").join(" | ")} |`;
  const body = rows.slice(1).map(padRow);
  return [header, separator, ...body].join("\n");
}

/** Trích xuất toàn bộ Google Doc (Heading, chữ đậm/nghiêng, link, bullet, bảng) ra Markdown sạch. */
export function extractDocumentAsMarkdown(doc: GoogleDocPayload): string {
  const blocks: string[] = [];
  for (const el of doc.body?.content ?? []) {
    if (el.paragraph) {
      const line = formatParagraphText(el.paragraph);
      if (line) blocks.push(line);
    } else if (el.table) {
      const mdTable = formatTableAsMarkdown(el.table);
      if (mdTable) blocks.push(mdTable);
    }
  }
  return blocks.join("\n\n");
}

/** Tìm vị trí index cuối cùng hợp lệ trong body để chèn nội dung qua Docs API `batchUpdate`. */
export function resolveDocumentEndIndex(doc: GoogleDocPayload): number {
  const elements = doc.body?.content ?? [];
  const last = elements.at(-1);
  if (typeof last?.endIndex === "number" && last.endIndex > 1) {
    return last.endIndex - 1;
  }
  return 1;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderInlineHtml(text: string): string {
  let out = escapeHtml(text);
  out = out.replace(/`([^`]+)`/g, "<code>$1</code>");
  out = out.replace(/\*\*\*([^*]+)\*\*\*/g, "<strong><em>$1</em></strong>");
  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/\*([^*]+)\*/g, "<em>$1</em>");
  out = out.replace(
    /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
    '<a href="$2">$1</a>',
  );
  return out;
}

function isTableSeparatorLine(line: string): boolean {
  return /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(line);
}

function splitMarkdownTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

/** Chuyển Markdown sang HTML có CSS gọn để Google Drive import thành Google Doc giữ nguyên định dạng & bảng. */
export function markdownToGoogleHtml(markdown: string, title?: string): string {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const htmlParts: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) {
      i += 1;
      continue;
    }

    if (trimmed.includes("|") && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) {
      const headers = splitMarkdownTableRow(trimmed);
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length && lines[i].trim().includes("|")) {
        bodyRows.push(splitMarkdownTableRow(lines[i]));
        i += 1;
      }
      const ths = headers.map((h) => `<th>${renderInlineHtml(h)}</th>`).join("");
      const trs = bodyRows
        .map(
          (row) =>
            `<tr>${row.map((c) => `<td>${renderInlineHtml(c)}</td>`).join("")}</tr>`,
        )
        .join("");
      htmlParts.push(`<table><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table>`);
      continue;
    }

    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1].length;
      htmlParts.push(`<h${level}>${renderInlineHtml(headingMatch[2])}</h${level}>`);
      i += 1;
      continue;
    }

    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(`<li>${renderInlineHtml(lines[i].replace(/^\s*[-*+]\s+/, ""))}</li>`);
        i += 1;
      }
      htmlParts.push(`<ul>${items.join("")}</ul>`);
      continue;
    }

    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(`<li>${renderInlineHtml(lines[i].replace(/^\s*\d+\.\s+/, ""))}</li>`);
        i += 1;
      }
      htmlParts.push(`<ol>${items.join("")}</ol>`);
      continue;
    }

    if (/^[-*_]{3,}$/.test(trimmed)) {
      htmlParts.push("<hr/>");
      i += 1;
      continue;
    }

    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !/^#{1,6}\s+/.test(lines[i].trim()) &&
      !/^[-*+]\s+/.test(lines[i].trim()) &&
      !/^\d+\.\s+/.test(lines[i].trim())
    ) {
      paraLines.push(renderInlineHtml(lines[i].trim()));
      i += 1;
    }
    htmlParts.push(`<p>${paraLines.join("<br/>")}</p>`);
  }

  let safeTitle = "";
  if (title) safeTitle = `<title>${escapeHtml(title)}</title>`;
  return [
    "<!DOCTYPE html>",
    '<html><head><meta charset="utf-8"/>',
    safeTitle,
    "<style>",
    "body{font-family:Arial,sans-serif;font-size:11pt;line-height:1.5;color:#1f2937;}",
    "h1{font-size:20pt;color:#111827;margin-top:16pt;margin-bottom:6pt;}",
    "h2{font-size:15pt;color:#1f2937;margin-top:14pt;margin-bottom:4pt;}",
    "h3{font-size:12pt;color:#374151;margin-top:10pt;margin-bottom:4pt;}",
    "table{border-collapse:collapse;width:100%;margin:10pt 0;}",
    "th,td{border:1px solid #d1d5db;padding:6pt 8pt;text-align:left;}",
    "th{background:#f3f4f6;font-weight:bold;}",
    "code{font-family:monospace;background:#f3f4f6;padding:1pt 3pt;}",
    "</style></head><body>",
    htmlParts.join("\n"),
    "</body></html>",
  ].join("");
}

interface InlineSpan {
  startOffset: number;
  endOffset: number;
  bold?: boolean;
  italic?: boolean;
}

function stripInlineMarkdown(raw: string): { plain: string; spans: InlineSpan[] } {
  const spans: InlineSpan[] = [];
  let plain = "";
  const regex = /\*\*\*([^*]+)\*\*\*|\*\*([^*]+)\*\*|\*([^*]+)\*/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(raw)) !== null) {
    plain += raw.slice(lastIndex, match.index);
    const startOffset = plain.length;
    const text = match[1] ?? match[2] ?? match[3] ?? "";
    plain += text;
    spans.push({
      startOffset,
      endOffset: plain.length,
      bold: Boolean(match[1] || match[2]),
      italic: Boolean(match[1] || match[3]),
    });
    lastIndex = regex.lastIndex;
  }
  plain += raw.slice(lastIndex);
  return { plain, spans };
}

/**
 * Chuyển Markdown sang danh sách Google Docs API `batchUpdate` requests
 * (Heading 1-4, bold, italic, bullet/numbered list) chèn từ vị trí `insertIndex`.
 */
export function markdownToDocsBatchRequests(
  markdown: string,
  insertIndex: number,
): Record<string, unknown>[] {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  let fullText = "";
  const styleRequests: Record<string, unknown>[] = [];
  let cursor = insertIndex;

  for (const rawLine of lines) {
    let line = rawLine;
    let namedStyle: string | undefined;
    let bulletPreset: string | undefined;

    const hMatch = /^(#{1,4})\s+(.+)$/.exec(line.trim());
    if (hMatch) {
      namedStyle = `HEADING_${hMatch[1].length}`;
      line = hMatch[2];
    } else if (/^\s*[-*+]\s+/.test(line)) {
      bulletPreset = "BULLET_DISC_CIRCLE_SQUARE";
      line = line.replace(/^\s*[-*+]\s+/, "");
    } else if (/^\s*\d+\.\s+/.test(line)) {
      bulletPreset = "NUMBERED_DECIMAL_ALPHA_ROMAN";
      line = line.replace(/^\s*\d+\.\s+/, "");
    }

    const { plain, spans } = stripInlineMarkdown(line);
    const lineStart = cursor;
    const lineText = `${plain}\n`;
    fullText += lineText;
    const lineEnd = lineStart + lineText.length;

    if (namedStyle && plain.length > 0) {
      styleRequests.push({
        updateParagraphStyle: {
          range: { startIndex: lineStart, endIndex: lineEnd },
          paragraphStyle: { namedStyleType: namedStyle },
          fields: "namedStyleType",
        },
      });
    }
    if (bulletPreset && plain.length > 0) {
      styleRequests.push({
        createParagraphBullets: {
          range: { startIndex: lineStart, endIndex: lineEnd },
          bulletPreset,
        },
      });
    }
    for (const span of spans) {
      const textStyle: Record<string, boolean> = {};
      const fields: string[] = [];
      if (span.bold) {
        textStyle.bold = true;
        fields.push("bold");
      }
      if (span.italic) {
        textStyle.italic = true;
        fields.push("italic");
      }
      if (fields.length > 0) {
        styleRequests.push({
          updateTextStyle: {
            range: {
              startIndex: lineStart + span.startOffset,
              endIndex: lineStart + span.endOffset,
            },
            textStyle,
            fields: fields.join(","),
          },
        });
      }
    }
    cursor = lineEnd;
  }

  if (!fullText) return [];
  return [
    { insertText: { location: { index: insertIndex }, text: fullText } },
    ...styleRequests,
  ];
}
