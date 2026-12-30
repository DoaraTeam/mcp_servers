import { describe, expect, it } from "vitest";
import {
  extractDocumentAsMarkdown,
  markdownToDocsBatchRequests,
  markdownToGoogleHtml,
  resolveDocumentEndIndex,
  type GoogleDocPayload,
} from "@/tools/google_docs/utils/google-docs-markdown.util.js";

describe("google-docs-markdown.util", () => {
  it("extracts headings, styled inline text, nested bullets, and Markdown tables from Google Doc JSON", () => {
    const doc: GoogleDocPayload = {
      documentId: "doc-1",
      title: "Báo cáo Q3",
      body: {
        content: [
          {
            startIndex: 1,
            endIndex: 14,
            paragraph: {
              paragraphStyle: { namedStyleType: "HEADING_1" },
              elements: [{ textRun: { content: "Tổng quan Q3\n" } }],
            },
          },
          {
            startIndex: 14,
            endIndex: 45,
            paragraph: {
              elements: [
                { textRun: { content: "Doanh thu " } },
                { textRun: { content: "tăng 20%", textStyle: { bold: true } } },
                { textRun: { content: " xem tại " } },
                {
                  textRun: {
                    content: "link\n",
                    textStyle: { italic: true, link: { url: "https://example.com" } },
                  },
                },
              ],
            },
          },
          {
            startIndex: 45,
            endIndex: 60,
            paragraph: {
              bullet: { nestingLevel: 1 },
              elements: [{ textRun: { content: "Mục con 1\n" } }],
            },
          },
          {
            startIndex: 60,
            endIndex: 120,
            table: {
              tableRows: [
                {
                  tableCells: [
                    { content: [{ paragraph: { elements: [{ textRun: { content: "Kênh\n" } }] } }] },
                    { content: [{ paragraph: { elements: [{ textRun: { content: "Doanh thu\n" } }] } }] },
                  ],
                },
                {
                  tableCells: [
                    { content: [{ paragraph: { elements: [{ textRun: { content: "Shopee | Mall\n" } }] } }] },
                    { content: [{ paragraph: { elements: [{ textRun: { content: "120M\n" } }] } }] },
                  ],
                },
              ],
            },
          },
        ],
      },
    };

    const md = extractDocumentAsMarkdown(doc);
    expect(md).toContain("# Tổng quan Q3");
    expect(md).toContain("Doanh thu **tăng 20%** xem tại [*link*](https://example.com)");
    expect(md).toContain("  - Mục con 1");
    expect(md).toContain("| Kênh | Doanh thu |");
    expect(md).toContain("| Shopee \\| Mall | 120M |");
    expect(resolveDocumentEndIndex(doc)).toBe(119);
  });

  it("converts Markdown with headings, lists, tables, and unsafe HTML chars into clean Google HTML", () => {
    const md = [
      "# Báo cáo <script>alert(1)</script>",
      "",
      "| Cột A | Cột B |",
      "| --- | --- |",
      "| **Giá trị** | `100` |",
      "",
      "- Ý một",
      "- Ý hai",
    ].join("\n");

    const html = markdownToGoogleHtml(md, "Tiêu đề");
    expect(html).toContain("<title>Tiêu đề</title>");
    expect(html).toContain("<h1>Báo cáo &lt;script&gt;alert(1)&lt;/script&gt;</h1>");
    expect(html).toContain("<table><thead><tr><th>Cột A</th><th>Cột B</th></tr></thead>");
    expect(html).toContain("<td><strong>Giá trị</strong></td><td><code>100</code></td>");
    expect(html).toContain("<ul><li>Ý một</li><li>Ý hai</li></ul>");
  });

  it("builds Google Docs batchUpdate requests with accurate indices for headings, bullets, and inline styles", () => {
    const md = ["# Mục 1", "- Điểm **quan trọng** và *ghi chú*"].join("\n");
    const requests = markdownToDocsBatchRequests(md, 10);
    expect(requests.length).toBeGreaterThanOrEqual(4);
    expect(requests[0]).toEqual({
      insertText: {
        location: { index: 10 },
        text: "Mục 1\nĐiểm quan trọng và ghi chú\n",
      },
    });
    expect(requests).toContainEqual({
      updateParagraphStyle: {
        range: { startIndex: 10, endIndex: 16 },
        paragraphStyle: { namedStyleType: "HEADING_1" },
        fields: "namedStyleType",
      },
    });
    expect(requests).toContainEqual({
      createParagraphBullets: {
        range: { startIndex: 16, endIndex: 43 },
        bulletPreset: "BULLET_DISC_CIRCLE_SQUARE",
      },
    });
    expect(requests).toContainEqual({
      updateTextStyle: {
        range: { startIndex: 21, endIndex: 31 },
        textStyle: { bold: true },
        fields: "bold",
      },
    });
  });
});
