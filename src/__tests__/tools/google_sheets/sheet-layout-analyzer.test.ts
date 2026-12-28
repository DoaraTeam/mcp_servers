import { describe, expect, it } from "vitest";
import {
  analyzeSheetLayout,
  colIndexToLetter,
  colLetterToIndex,
  computeExpandedFooterUpdates,
  computeNeededGridDimensions,
  detectIsoDateColumnIndices,
  findFormulaGapSpansFromRow,
  normalizeMatrixForUserEntered,
  parseA1CellAnchor,
  parseA1RangeToGrid,
  quoteA1SheetName,
  splitMatrixByWritableSpans,
  type SheetMetadataEntry,
  type SpreadsheetOverviewResponse,
} from "@/tools/google_sheets/utils/sheet-layout-analyzer.js";

describe("sheet-layout-analyzer", () => {
  it("quotes A1 sheet names with single quotes escaped and converts column letters", () => {
    expect(quoteA1SheetName("Báo cáo 'Q4'")).toBe("'Báo cáo ''Q4'''");
    expect(colIndexToLetter(0)).toBe("A");
    expect(colIndexToLetter(27)).toBe("AB");
    expect(colLetterToIndex("C")).toBe(2);
    expect(colLetterToIndex("AA")).toBe(26);
  });

  it("analyzes enterprise grid with banner, 2-tier merged headers, interleaved formulas, dropdowns, and TOTAL row", () => {
    const targetSheet: SheetMetadataEntry = {
      properties: {
        sheetId: 101,
        title: "Đơn hàng Q4",
        index: 0,
        gridProperties: { rowCount: 20, columnCount: 6, frozenRowCount: 4, frozenColumnCount: 1 },
      },
      merges: [
        { sheetId: 101, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: 5 },
      ],
      data: [
        {
          startRow: 0,
          startColumn: 0,
          rowData: [
            { values: [{ formattedValue: "BÁO CÁO ĐỐI SOÁT DOANH NGHIỆP" }] },
            { values: [] },
            {
              values: [
                { formattedValue: "Thông tin đơn" },
                { formattedValue: "" },
                { formattedValue: "Thanh toán" },
                { formattedValue: "" },
                { formattedValue: "" },
              ],
            },
            {
              values: [
                { formattedValue: "Mã đơn" },
                { formattedValue: "Số lượng" },
                { formattedValue: "Thành tiền (Auto)" },
                { formattedValue: "Trạng thái" },
                { formattedValue: "Ghi chú" },
              ],
            },
            {
              values: [
                { formattedValue: "ORD-01", userEnteredValue: { stringValue: "ORD-01" } },
                { formattedValue: "2", userEnteredValue: { numberValue: 2 } },
                {
                  formattedValue: "200000",
                  userEnteredValue: { formulaValue: "=B5*100000" },
                  userEnteredFormat: { numberFormat: { type: "CURRENCY", pattern: "#,##0" } },
                },
                {
                  formattedValue: "PAID",
                  userEnteredValue: { stringValue: "PAID" },
                  dataValidation: {
                    condition: {
                      type: "ONE_OF_LIST",
                      values: [{ userEnteredValue: "PAID" }, { userEnteredValue: "PENDING" }],
                    },
                  },
                },
                { formattedValue: "OK", userEnteredValue: { stringValue: "OK" } },
              ],
            },
            {
              values: [
                { formattedValue: "TỔNG CỘNG", userEnteredValue: { stringValue: "TỔNG CỘNG" } },
                { formattedValue: "2" },
                { formattedValue: "200000", userEnteredValue: { formulaValue: "=SUM(C5:C5)" } },
              ],
            },
          ],
        },
      ],
    };

    const overview: SpreadsheetOverviewResponse = {
      properties: { title: "Enterprise Workbook" },
      sheets: [targetSheet],
    };

    const result = analyzeSheetLayout({
      spreadsheetId: "ss-1",
      overview,
      targetSheet,
      tailValues: [["ORD-01", 2, 200000, "PAID", "OK"], ["TỔNG CỘNG", 2, 200000]],
      tailStartRow: 5,
    });

    expect(result.spreadsheetTitle).toBe("Enterprise Workbook");
    expect(result.bannerRows.map((b) => b.rowIndex)).toContain(1);
    expect(result.headerRowIndex).toBe(4);
    expect(result.writableColumns).toEqual(["A", "B", "D", "E"]);
    expect(result.writableColumnSpans).toEqual(["A:B", "D:E"]);
    expect(result.protectedFormulaColumns).toEqual([
      { columnIndex: 2, columnLetter: "C", formulaSample: "=B5*100000" },
    ]);
    expect(result.columns[3]?.dropdownOptions).toEqual(["PAID", "PENDING"]);
    expect(result.lastDataRowIndex).toBe(5);
    expect(result.firstEmptyRowIndex).toBe(6);
    expect(result.totalSummaryRows).toEqual([
      { rowIndex: 6, label: "TỔNG CỘNG", hasFormula: true },
    ]);
  });

  it("splits a 2D matrix into disjoint A1 ranges skipping interleaved formula columns", () => {
    const slices = splitMatrixByWritableSpans({
      sheetName: "Đơn hàng 'Q4'",
      startRow: 6,
      writableColumns: ["B", "D", "E"],
      matrix: [
        ["DH-1", "PAID", "ok"],
        ["DH-2", "PENDING", "note"],
      ],
    });

    expect(slices).toEqual([
      {
        range: "'Đơn hàng ''Q4'''!B6:B7",
        values: [["DH-1"], ["DH-2"]],
      },
      {
        range: "'Đơn hàng ''Q4'''!D6:E7",
        values: [["PAID", "ok"], ["PENDING", "note"]],
      },
    ]);
  });

  it("detects 3-tier merged headers while ignoring wide banner merges", () => {
    const sheet: SheetMetadataEntry = {
      properties: { sheetId: 1, title: "ERP", index: 0, gridProperties: { rowCount: 10, columnCount: 5 } },
      merges: [
        { sheetId: 1, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: 5 },
        { sheetId: 1, startRowIndex: 1, endRowIndex: 2, startColumnIndex: 1, endColumnIndex: 5 },
        { sheetId: 1, startRowIndex: 2, endRowIndex: 3, startColumnIndex: 1, endColumnIndex: 3 },
      ],
      data: [
        {
          startRow: 0,
          startColumn: 0,
          rowData: [
            { values: [{ formattedValue: "BÁO CÁO QUẢN TRỊ TỔNG HỢP" }] },
            { values: [{ formattedValue: "" }, { formattedValue: "Chi tiết giao dịch" }] },
            { values: [{ formattedValue: "" }, { formattedValue: "Khách hàng" }, { formattedValue: "" }, { formattedValue: "Số tiền" }] },
            { values: [{ formattedValue: "ID" }, { formattedValue: "Tên" }, { formattedValue: "SĐT" }, { formattedValue: "Trước thuế" }, { formattedValue: "Thuế" }] },
            { values: [{ formattedValue: "1" }, { formattedValue: "An" }, { formattedValue: "090" }, { userEnteredValue: { numberValue: 100 } }, { userEnteredValue: { formulaValue: "=D5*0.1" } }] },
          ],
        },
      ],
    };

    const result = analyzeSheetLayout({
      spreadsheetId: "ss-2",
      overview: { properties: { title: "ERP" }, sheets: [sheet] },
      targetSheet: sheet,
    });

    expect(result.headerSpanRows).toEqual({ startRow: 2, endRow: 4 });
    expect(result.headerRowIndex).toBe(4);
    expect(result.bannerRows.map((b) => b.rowIndex)).toEqual([1]);
    expect(result.columns[1]?.headerLabel).toBe("Chi tiết giao dịch > Khách hàng > Tên");
    expect(result.columns[2]?.headerLabel).toBe("Chi tiết giao dịch > Khách hàng > SĐT");
  });

  it("ignores SUM formulas on TỔNG CỘNG footer rows when classifying writable vs protected columns", () => {
    const sheet: SheetMetadataEntry = {
      properties: { sheetId: 2, title: "Report", index: 0, gridProperties: { rowCount: 10, columnCount: 3 } },
      data: [
        {
          startRow: 0,
          startColumn: 0,
          rowData: [
            { values: [{ formattedValue: "Item" }, { formattedValue: "Qty" }, { formattedValue: "Total" }] },
            { values: [{ formattedValue: "SKU-1" }, { userEnteredValue: { numberValue: 3 } }, { userEnteredValue: { formulaValue: "=B2*100" } }] },
            { values: [{ formattedValue: "TỔNG CỘNG" }, { userEnteredValue: { formulaValue: "=SUM(B2:B2)" } }, { userEnteredValue: { formulaValue: "=SUM(C2:C2)" } }] },
          ],
        },
      ],
    };

    const result = analyzeSheetLayout({
      spreadsheetId: "ss-3",
      overview: { properties: { title: "WB" }, sheets: [sheet] },
      targetSheet: sheet,
    });

    expect(result.writableColumns).toEqual(["A", "B"]);
    expect(result.protectedFormulaColumns).toEqual([
      { columnIndex: 2, columnLetter: "C", formulaSample: "=B2*100" },
    ]);
    expect(result.totalSummaryRows).toEqual([{ rowIndex: 3, label: "TỔNG CỘNG", hasFormula: true }]);
  });

  it("prefixes leading-zero and 15+ digit numeric strings for USER_ENTERED without mutating numbers, decimals, or dates", () => {
    const raw = [
      ["0826441582", "00123", "1234567890123456", "0", "0.5", "2026-12-06", 199000],
    ];
    expect(normalizeMatrixForUserEntered(raw, "USER_ENTERED")).toEqual([
      ["'0826441582", "'00123", "'1234567890123456", "0", "0.5", "2026-12-06", 199000],
    ]);
    expect(normalizeMatrixForUserEntered(raw, "RAW")).toEqual(raw);
  });

  it("detects ISO date columns mapped to sheet column indices", () => {
    const matrix = [
      ["ORD-1", "2026-12-01", "Shopee"],
      ["ORD-2", "2026-12-02", "Website"],
    ];
    expect(detectIsoDateColumnIndices(matrix, ["A", "D", "F"])).toEqual([3]);
  });

  it("finds contiguous non-writable formula spans from template row and skips ARRAYFORMULA", () => {
    const templateRow = ["ORD-0", "2026-11-30", "=A6&B6", "Paid", "=E6*2", "=F6+1", "=ARRAYFORMULA(G6:G)", ""];
    expect(findFormulaGapSpansFromRow(templateRow, ["A", "B", "D", "H"])).toEqual([
      { startColIndex: 2, endColIndex: 2 },
      { startColIndex: 4, endColIndex: 5 },
    ]);
  });

  it("expands footer aggregate formulas (=SUM(G6), =SUM(I6:I6), =SUBTOTAL(9, K6)) to the new endRow", () => {
    const footerRow = ["TỔNG CỘNG", "", "", "", "", "", "=SUM(G6)", "", "=SUM(I6:I6)", "", "=SUBTOTAL(9, K6)"];
    expect(computeExpandedFooterUpdates(footerRow, 7, 2428)).toEqual([
      { columnLetter: "G", formula: "=SUM(G6:G2428)" },
      { columnLetter: "I", formula: "=SUM(I6:I2428)" },
      { columnLetter: "K", formula: "=SUBTOTAL(9, K6:K2428)" },
    ]);
  });

  it("recognizes multi-tier Vietnamese footer labels like Cộng tiền hàng and Tổng thanh toán", () => {
    const sheet: SheetMetadataEntry = {
      properties: { sheetId: 3, title: "MultiFooter", index: 0, gridProperties: { rowCount: 10, columnCount: 2 } },
      data: [
        {
          startRow: 0,
          startColumn: 0,
          rowData: [
            { values: [{ formattedValue: "Item" }, { formattedValue: "Amount" }] },
            { values: [{ formattedValue: "SP-1" }, { userEnteredValue: { numberValue: 100 } }] },
            { values: [{ formattedValue: "Cộng tiền hàng" }, { userEnteredValue: { formulaValue: "=SUM(B2:B2)" } }] },
            { values: [{ formattedValue: "Thuế GTGT 10%" }, { userEnteredValue: { formulaValue: "=B3*0.1" } }] },
            { values: [{ formattedValue: "Tổng thanh toán" }, { userEnteredValue: { formulaValue: "=B3+B4" } }] },
          ],
        },
      ],
    };
    const result = analyzeSheetLayout({
      spreadsheetId: "ss-4",
      overview: { properties: { title: "WB" }, sheets: [sheet] },
      targetSheet: sheet,
    });
    expect(result.totalSummaryRows.map((r) => r.label)).toEqual([
      "Cộng tiền hàng",
      "Thuế GTGT 10%",
      "Tổng thanh toán",
    ]);
    expect(result.firstEmptyRowIndex).toBe(3);
  });

  it("parses A1 ranges, anchor cells, and computes needed grid dimensions", () => {
    expect(parseA1RangeToGrid("'Biểu đồ'!B5:D15")).toEqual({
      sheetName: "Biểu đồ",
      startRowIndex: 4,
      endRowIndex: 15,
      startColumnIndex: 1,
      endColumnIndex: 4,
    });
    expect(parseA1CellAnchor("'Biểu đồ'!E10")).toEqual({
      sheetName: "Biểu đồ",
      rowIndex: 9,
      columnIndex: 4,
    });
    expect(
      computeNeededGridDimensions({
        range: "'BOM'!C5",
        startRow: 1,
        matrixRowCount: 5808,
        matrixColCount: 32,
      }),
    ).toEqual({ sheetName: "BOM", neededRows: 5812, neededCols: 34 });
  });
});
