import { ValidationError } from "@/core/errors.js";

export interface GridRangeRef {
  sheetId?: number;
  startRowIndex?: number;
  endRowIndex?: number;
  startColumnIndex?: number;
  endColumnIndex?: number;
}

export interface GridCellData {
  formattedValue?: string;
  userEnteredValue?: { stringValue?: string; numberValue?: number; boolValue?: boolean; formulaValue?: string };
  effectiveValue?: { stringValue?: string; numberValue?: number; boolValue?: boolean; errorValue?: { type?: string; message?: string } };
  userEnteredFormat?: { numberFormat?: { type?: string; pattern?: string } };
  dataValidation?: { condition?: { type?: string; values?: { userEnteredValue?: string }[] } };
}

export interface GridRowData {
  values?: GridCellData[];
}

export interface SheetMetadataEntry {
  properties: {
    sheetId: number;
    title: string;
    index: number;
    gridProperties?: { rowCount?: number; columnCount?: number; frozenRowCount?: number; frozenColumnCount?: number };
  };
  merges?: GridRangeRef[];
  data?: { startRow?: number; startColumn?: number; rowData?: GridRowData[] }[];
}

export interface SpreadsheetOverviewResponse {
  properties: { title: string };
  sheets: SheetMetadataEntry[];
}

export interface AnalyzedColumnInfo {
  columnIndex: number;
  columnLetter: string;
  headerLabel: string;
  role: "writable" | "formula_protected" | "empty";
  formulaSample?: string;
  numberFormat?: string;
  dropdownOptions?: string[];
}

export interface SummaryBoundaryRow {
  rowIndex: number;
  label: string;
  hasFormula: boolean;
}

export type CellMatrixValue = string | number | boolean | null;

export interface BatchRangeSlice {
  range: string;
  values: CellMatrixValue[][];
}

export interface ParsedA1Range {
  sheetName?: string;
  startRowIndex: number;
  endRowIndex: number;
  startColumnIndex: number;
  endColumnIndex: number;
}

export interface ParsedA1CellAnchor {
  sheetName?: string;
  rowIndex: number;
  columnIndex: number;
}

export interface NeededGridDimensions {
  sheetName?: string;
  neededRows: number;
  neededCols: number;
}

export interface SheetStructureOverview {
  spreadsheetId: string;
  spreadsheetTitle: string;
  activeSheet: { sheetId: number; title: string; rowCount: number; columnCount: number; frozenRows: number; frozenColumns: number };
  tabs: { sheetId: number; title: string; index: number; rows?: number; columns?: number }[];
  bannerRows: { rowIndex: number; preview: string[] }[];
  merges: { rangeA1: string; startRow: number; endRow: number; startCol: number; endCol: number }[];
  headerSpanRows: { startRow: number; endRow: number };
  headerRowIndex: number;
  columns: AnalyzedColumnInfo[];
  writableColumns: string[];
  writableColumnSpans: string[];
  protectedFormulaColumns: { columnIndex: number; columnLetter: string; formulaSample: string }[];
  lastDataRowIndex: number;
  firstEmptyRowIndex: number;
  totalSummaryRows: SummaryBoundaryRow[];
  formulaInheritanceHint?: string;
  sampleDataRows: CellMatrixValue[][];
}

const TOTAL_LABEL_PATTERN = /^(tổng(\s+cộng|\s+thanh\s+toán)?|tong(\s+cong)?|total|grand\s+total|subtotal|cộng(\s+tiền\s+hàng)?|thuế\s+gtgt|vat\b|chiết\s+khấu)\b/i;
const MAX_ANALYZED_COLUMNS = 52;
const MAX_SAMPLE_ROWS = 5;

export function quoteA1SheetName(title: string): string {
  return `'${title.replace(/'/g, "''")}'`;
}

export function colIndexToLetter(index: number): string {
  if (index < 0) throw new ValidationError(`Column index không hợp lệ: ${index}`);
  let n = index;
  let result = "";
  while (n >= 0) {
    result = String.fromCharCode((n % 26) + 65) + result;
    n = Math.floor(n / 26) - 1;
  }
  return result;
}

export function colLetterToIndex(letter: string): number {
  const upper = letter.trim().toUpperCase();
  if (!/^[A-Z]{1,3}$/.test(upper)) {
    throw new ValidationError(`Tên cột A1 không hợp lệ: "${letter}"`);
  }
  let idx = 0;
  for (let i = 0; i < upper.length; i++) idx = idx * 26 + (upper.charCodeAt(i) - 64);
  return idx - 1;
}

const A1_RANGE_PATTERN =
  /^(?:(?:'((?:[^']|'')+)'|([^'!]+))!)?\$?([A-Za-z]{1,3})\$?(\d+)(?::\$?([A-Za-z]{1,3})\$?(\d+))?$/;
const A1_CELL_PATTERN =
  /^(?:(?:'((?:[^']|'')+)'|([^'!]+))!)?\$?([A-Za-z]{1,3})\$?(\d+)$/;

function extractParsedSheetName(
  quotedName?: string,
  plainName?: string,
): string | undefined {
  if (quotedName !== undefined) {
    return quotedName.replace(/''/g, "'").trim() || undefined;
  }
  if (plainName !== undefined) {
    return plainName.trim() || undefined;
  }
  return undefined;
}

export function parseA1RangeToGrid(
  rawRange: string,
  fallbackSheetName?: string,
): ParsedA1Range {
  const match = A1_RANGE_PATTERN.exec(rawRange.trim());
  if (!match) {
    throw new ValidationError(
      `Range A1 "${rawRange}" không hợp lệ (cần dạng 'Tab'!A1:B10 hoặc A1:B10).`,
    );
  }
  const sheetName =
    extractParsedSheetName(match[1], match[2]) ?? fallbackSheetName?.trim();
  const col1 = colLetterToIndex(match[3]!);
  const row1 = Number(match[4]) - 1;
  const col2 = match[5] ? colLetterToIndex(match[5]) : col1;
  const row2 = match[6] ? Number(match[6]) - 1 : row1;
  if (row1 < 0 || row2 < row1 || col2 < col1) {
    throw new ValidationError(`Range A1 "${rawRange}" có tọa độ đảo ngược hoặc < 1.`);
  }
  return {
    ...(sheetName ? { sheetName } : {}),
    startRowIndex: row1,
    endRowIndex: row2 + 1,
    startColumnIndex: col1,
    endColumnIndex: col2 + 1,
  };
}

export function parseA1CellAnchor(rawCell: string): ParsedA1CellAnchor {
  const match = A1_CELL_PATTERN.exec(rawCell.trim());
  if (!match) {
    throw new ValidationError(
      `Tọa độ neo "${rawCell}" không hợp lệ (cần dạng E2 hoặc 'Biểu đồ'!A20).`,
    );
  }
  const sheetName = extractParsedSheetName(match[1], match[2]);
  const columnIndex = colLetterToIndex(match[3]!);
  const rowIndex = Number(match[4]) - 1;
  if (rowIndex < 0) {
    throw new ValidationError(`Tọa độ neo "${rawCell}" phải có dòng >= 1.`);
  }
  return { ...(sheetName ? { sheetName } : {}), rowIndex, columnIndex };
}

export function computeNeededGridDimensions(params: {
  sheetName?: string;
  range?: string;
  startRow: number;
  matrixRowCount: number;
  matrixColCount: number;
  writableColumns?: string[];
  insertBeforeRow?: number;
}): NeededGridDimensions {
  let targetSheetName = params.sheetName?.trim() || undefined;
  let anchorStartRow = params.startRow;
  let anchorStartColIndex = 0;
  if (params.range?.trim() && (!params.writableColumns || params.writableColumns.length === 0)) {
    const parsedPrefix = /^([^!]+)!(\$?[A-Za-z]{1,3}\$?\d+)/.exec(params.range.trim());
    const cellPart = parsedPrefix ? parsedPrefix[2]! : params.range.trim();
    const rawTab = parsedPrefix
      ? parsedPrefix[1]!.replace(/^'(.*)'$/, "$1").replace(/''/g, "'")
      : undefined;
    if (!targetSheetName && rawTab) targetSheetName = rawTab;
    const startCellMatch = /^\$?([A-Za-z]{1,3})\$?(\d+)/.exec(cellPart);
    if (startCellMatch) {
      anchorStartColIndex = colLetterToIndex(startCellMatch[1]!);
      anchorStartRow = Math.max(anchorStartRow, Number(startCellMatch[2]));
    }
  }
  let neededCols = anchorStartColIndex + Math.max(1, params.matrixColCount);
  if (params.writableColumns && params.writableColumns.length > 0) {
    const maxColIdx = Math.max(...params.writableColumns.map(colLetterToIndex));
    neededCols = Math.max(neededCols, maxColIdx + 1);
  }
  // Nếu có insertBeforeRow, insertDimension sẽ tự nới thêm dòng; chỉ cần lưới hiện tại chứa tới dòng chèn.
  const neededRows = params.insertBeforeRow
    ? Math.max(params.insertBeforeRow, anchorStartRow)
    : anchorStartRow + Math.max(1, params.matrixRowCount) - 1;
  return { ...(targetSheetName ? { sheetName: targetSheetName } : {}), neededRows, neededCols };
}

function cellDisplayValue(cell?: GridCellData): CellMatrixValue {
  if (!cell) return null;
  if (cell.formattedValue !== undefined && cell.formattedValue !== "") return cell.formattedValue;
  const eff = cell.effectiveValue;
  if (eff?.stringValue !== undefined) return eff.stringValue;
  if (eff?.numberValue !== undefined) return eff.numberValue;
  if (eff?.boolValue !== undefined) return eff.boolValue;
  const ent = cell.userEnteredValue;
  if (ent?.stringValue !== undefined) return ent.stringValue;
  if (ent?.numberValue !== undefined) return ent.numberValue;
  if (ent?.boolValue !== undefined) return ent.boolValue;
  return null;
}

function formatMergeA1(sheetTitle: string, m: GridRangeRef): string {
  const r1 = (m.startRowIndex ?? 0) + 1;
  const r2 = m.endRowIndex ?? r1;
  const c1 = colIndexToLetter(m.startColumnIndex ?? 0);
  const c2 = colIndexToLetter(Math.max((m.endColumnIndex ?? 1) - 1, m.startColumnIndex ?? 0));
  return `${quoteA1SheetName(sheetTitle)}!${c1}${r1}:${c2}${r2}`;
}

function resolveMergedValue(rowData: GridRowData[], merges: GridRangeRef[], rowIdx: number, colIdx: number): string {
  const direct = cellDisplayValue(rowData[rowIdx]?.values?.[colIdx]);
  if (direct !== null && String(direct).trim() !== "") return String(direct).trim();
  for (const m of merges) {
    const r1 = m.startRowIndex ?? 0;
    const r2 = m.endRowIndex ?? 0;
    const c1 = m.startColumnIndex ?? 0;
    const c2 = m.endColumnIndex ?? 0;
    if (rowIdx >= r1 && rowIdx < r2 && colIdx >= c1 && colIdx < c2) {
      const anchor = cellDisplayValue(rowData[r1]?.values?.[c1]);
      return anchor !== null ? String(anchor).trim() : "";
    }
  }
  return "";
}

function isWideBannerMerge(m: GridRangeRef, estimatedCols: number): boolean {
  const startCol = m.startColumnIndex ?? 0;
  const span = (m.endColumnIndex ?? 0) - startCol;
  if (estimatedCols < 4) return false;
  return (startCol === 0 && span >= estimatedCols) || span >= Math.ceil(estimatedCols * 0.85);
}

function detectHeaderRowZeroBased(rowData: GridRowData[], merges: GridRangeRef[]): number {
  const scanLimit = Math.min(rowData.length, 25);
  const estimatedCols = Math.max(...rowData.slice(0, scanLimit).map((r) => r.values?.length ?? 0), 0);
  let bestIdx = 0;
  let bestScore = -1;
  for (let r = 0; r < scanLimit; r++) {
    const cells = rowData[r]?.values ?? [];
    let nonEmptyText = 0;
    let formulaOrNumeric = 0;
    for (const cell of cells) {
      if (cell.userEnteredValue?.formulaValue) formulaOrNumeric += 2;
      else if (cell.userEnteredValue?.numberValue !== undefined) formulaOrNumeric += 1;
      else {
        const val = cellDisplayValue(cell);
        if (typeof val === "string" && val.trim().length > 0) nonEmptyText += 1;
      }
    }
    const spansFromMergeAbove = merges.some(
      (m) =>
        (m.endRowIndex ?? 0) === r &&
        (m.endColumnIndex ?? 0) - (m.startColumnIndex ?? 0) > 1 &&
        !isWideBannerMerge(m, estimatedCols),
    );
    const score = nonEmptyText * 3 - formulaOrNumeric * 2 + (spansFromMergeAbove ? 3 : 0);
    if (nonEmptyText >= 2 && score > bestScore) {
      bestScore = score;
      bestIdx = r;
    }
  }
  return bestIdx;
}

function findNonBannerParentMerges(
  merges: GridRangeRef[],
  headerRowIdx: number,
  colIdx: number,
  estimatedCols: number,
): GridRangeRef[] {
  const ancestors: GridRangeRef[] = [];
  let targetEndRow = headerRowIdx;
  for (let depth = 0; depth < 2; depth++) {
    const match = merges.find((m) => {
      const r1 = m.startRowIndex ?? 0;
      const r2 = m.endRowIndex ?? 0;
      const c1 = m.startColumnIndex ?? 0;
      const c2 = m.endColumnIndex ?? 0;
      return (
        r1 <= targetEndRow - 1 &&
        r2 === targetEndRow &&
        c2 - c1 > 1 &&
        colIdx >= c1 &&
        colIdx < c2 &&
        !isWideBannerMerge(m, estimatedCols)
      );
    });
    if (!match) break;
    ancestors.unshift(match);
    targetEndRow = match.startRowIndex ?? 0;
    if (targetEndRow <= 0) break;
  }
  return ancestors;
}

function buildHeaderLabel(
  rowData: GridRowData[],
  merges: GridRangeRef[],
  headerRowIdx: number,
  colIdx: number,
  estimatedCols: number,
): { label: string; minStartRowZero: number } {
  const current = resolveMergedValue(rowData, merges, headerRowIdx, colIdx);
  if (headerRowIdx === 0) return { label: current || `Column_${colIndexToLetter(colIdx)}`, minStartRowZero: 0 };
  const ancestors = findNonBannerParentMerges(merges, headerRowIdx, colIdx, estimatedCols);
  const parts = ancestors
    .map((m) => resolveMergedValue(rowData, merges, m.startRowIndex ?? 0, m.startColumnIndex ?? 0))
    .filter(Boolean);
  if (current) parts.push(current);
  const deduped = parts.filter((val, idx) => idx === 0 || val !== parts[idx - 1]);
  const minStartRowZero =
    ancestors.length > 0
      ? Math.min(headerRowIdx, ...ancestors.map((m) => m.startRowIndex ?? headerRowIdx))
      : headerRowIdx;
  return {
    label: deduped.length > 0 ? deduped.join(" > ") : `Column_${colIndexToLetter(colIdx)}`,
    minStartRowZero,
  };
}

function isTotalRowValues(rowValues: CellMatrixValue[], hasFormula: boolean): string | null {
  for (const val of rowValues.slice(0, 4)) {
    if (typeof val === "string" && TOTAL_LABEL_PATTERN.test(val.trim())) return val.trim();
  }
  if (hasFormula) {
    const text = rowValues.find((v) => typeof v === "string" && v.trim().length > 0);
    if (typeof text === "string" && TOTAL_LABEL_PATTERN.test(text.trim())) return text.trim();
  }
  return null;
}

export function groupColumnsIntoSpans(columnLetters: string[]): string[] {
  if (columnLetters.length === 0) return [];
  const sorted = [...new Set(columnLetters.map((c) => c.trim().toUpperCase()))].sort((a, b) => colLetterToIndex(a) - colLetterToIndex(b));
  const spans: string[] = [];
  let startIdx = colLetterToIndex(sorted[0]!);
  let prevIdx = startIdx;
  for (let i = 1; i < sorted.length; i++) {
    const cur = colLetterToIndex(sorted[i]!);
    if (cur === prevIdx + 1) {
      prevIdx = cur;
      continue;
    }
    spans.push(startIdx === prevIdx ? colIndexToLetter(startIdx) : `${colIndexToLetter(startIdx)}:${colIndexToLetter(prevIdx)}`);
    startIdx = cur;
    prevIdx = cur;
  }
  spans.push(startIdx === prevIdx ? colIndexToLetter(startIdx) : `${colIndexToLetter(startIdx)}:${colIndexToLetter(prevIdx)}`);
  return spans;
}

export function splitMatrixByWritableSpans(params: {
  sheetName: string;
  startRow: number;
  writableColumns: string[];
  matrix: CellMatrixValue[][];
}): BatchRangeSlice[] {
  const { sheetName, startRow, writableColumns, matrix } = params;
  if (writableColumns.length === 0) throw new ValidationError("writableColumns không được rỗng khi tách multi-range.");
  if (matrix.length === 0) throw new ValidationError("Dữ liệu matrix không được rỗng.");
  for (let r = 0; r < matrix.length; r++) {
    if ((matrix[r]?.length ?? 0) !== writableColumns.length) {
      throw new ValidationError(`Dòng thứ ${r + 1} có ${matrix[r]?.length ?? 0} giá trị, nhưng writableColumns khai báo ${writableColumns.length} cột.`);
    }
  }
  const sorted = writableColumns.map((letter, pos) => ({ idx: colLetterToIndex(letter), letter: letter.trim().toUpperCase(), pos })).sort((a, b) => a.idx - b.idx);
  const groups: typeof sorted[] = [[sorted[0]!]];
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i]!.idx === sorted[i - 1]!.idx + 1) groups[groups.length - 1]!.push(sorted[i]!);
    else groups.push([sorted[i]!]);
  }
  const quotedTab = quoteA1SheetName(sheetName);
  const endRow = startRow + matrix.length - 1;
  return groups.map((group) => {
    const firstCol = group[0]!.letter;
    const lastCol = group[group.length - 1]!.letter;
    const range = firstCol === lastCol ? `${quotedTab}!${firstCol}${startRow}:${firstCol}${endRow}` : `${quotedTab}!${firstCol}${startRow}:${lastCol}${endRow}`;
    return { range, values: matrix.map((row) => group.map((col) => row[col.pos] ?? null)) };
  });
}

interface ScannedBodyState {
  lastDataRowIndex: number;
  totalSummaryRows: SummaryBoundaryRow[];
  formulaSamples: Map<number, string>;
  numberFormats: Map<number, string>;
  dropdowns: Map<number, string[]>;
}

function extractBannerRows(rowData: GridRowData[], headerZeroIdx: number) {
  const bannerRows: { rowIndex: number; preview: string[] }[] = [];
  for (let r = 0; r < headerZeroIdx; r++) {
    const vals = (rowData[r]?.values ?? []).map((c) => cellDisplayValue(c)).filter((v): v is string | number | boolean => v !== null && String(v).trim() !== "").map(String);
    if (vals.length > 0) bannerRows.push({ rowIndex: r + 1, preview: vals.slice(0, 6) });
  }
  return bannerRows;
}

function scanBodyRows(rowData: GridRowData[], headerZeroIdx: number, maxCols: number): ScannedBodyState {
  const state: ScannedBodyState = { lastDataRowIndex: headerZeroIdx + 1, totalSummaryRows: [], formulaSamples: new Map(), numberFormats: new Map(), dropdowns: new Map() };
  for (let r = headerZeroIdx + 1; r < rowData.length; r++) {
    const cells = rowData[r]?.values ?? [];
    const rowDisplay: CellMatrixValue[] = [];
    const rowFormulas = new Map<number, string>();
    const rowFormats = new Map<number, string>();
    const rowDropdowns = new Map<number, string[]>();
    let hasFormula = false;
    let nonEmpty = false;
    for (let c = 0; c < maxCols; c++) {
      const cell = cells[c];
      const formula = cell?.userEnteredValue?.formulaValue;
      if (formula) {
        hasFormula = true;
        rowFormulas.set(c, formula);
      }
      const nf = cell?.userEnteredFormat?.numberFormat;
      if (nf?.type && nf.type !== "TEXT") rowFormats.set(c, nf.pattern ? `${nf.type}:${nf.pattern}` : nf.type);
      const dv = cell?.dataValidation?.condition;
      if (dv?.type === "ONE_OF_LIST" && dv.values) {
        const opts = dv.values.map((v) => v.userEnteredValue).filter((v): v is string => Boolean(v));
        if (opts.length > 0) rowDropdowns.set(c, opts);
      }
      const val = cellDisplayValue(cell);
      if (val !== null && String(val).trim() !== "") nonEmpty = true;
      rowDisplay.push(val);
    }
    const totalLabel = isTotalRowValues(rowDisplay, hasFormula);
    if (totalLabel) {
      state.totalSummaryRows.push({ rowIndex: r + 1, label: totalLabel, hasFormula });
      continue;
    }
    for (const [c, f] of rowFormulas) if (!state.formulaSamples.has(c)) state.formulaSamples.set(c, f);
    for (const [c, nf] of rowFormats) if (!state.numberFormats.has(c)) state.numberFormats.set(c, nf);
    for (const [c, opts] of rowDropdowns) if (!state.dropdowns.has(c)) state.dropdowns.set(c, opts);
    if (nonEmpty) state.lastDataRowIndex = r + 1;
  }
  return state;
}

function appendTailSummary(state: ScannedBodyState, tailValues?: CellMatrixValue[][], tailStartRow?: number): void {
  if (!tailValues || !tailStartRow || tailValues.length === 0) return;
  for (let i = 0; i < tailValues.length; i++) {
    const rowIndex = tailStartRow + i;
    const row = tailValues[i] ?? [];
    const hasFormula = row.some((v) => typeof v === "string" && v.startsWith("="));
    const totalLabel = isTotalRowValues(row, hasFormula);
    const nonEmpty = row.some((v) => v !== null && String(v).trim() !== "");
    if (totalLabel) {
      if (!state.totalSummaryRows.some((entry) => entry.rowIndex === rowIndex)) {
        state.totalSummaryRows.push({ rowIndex, label: totalLabel, hasFormula });
      }
    } else if (nonEmpty && rowIndex > state.lastDataRowIndex) {
      state.lastDataRowIndex = rowIndex;
    }
  }
}

const MAX_ROWS_PER_BATCH_CHUNK = 1_500;
const MAX_CELLS_PER_BATCH_CHUNK = 25_000;

export function calculateBatchChunkSize(colsPerRow: number): number {
  const safeCols = Math.max(1, colsPerRow);
  return Math.max(
    1,
    Math.min(MAX_ROWS_PER_BATCH_CHUNK, Math.floor(MAX_CELLS_PER_BATCH_CHUNK / safeCols)),
  );
}

function buildAnalyzedColumns(
  rowData: GridRowData[],
  merges: GridRangeRef[],
  headerZeroIdx: number,
  maxCols: number,
  state: ScannedBodyState,
): { columns: AnalyzedColumnInfo[]; headerStartZeroIdx: number } {
  const hasDataRows = state.lastDataRowIndex > headerZeroIdx + 1;
  let headerStartZeroIdx = headerZeroIdx;
  const columns = Array.from({ length: maxCols }, (_, c) => {
    const letter = colIndexToLetter(c);
    const { label, minStartRowZero } = buildHeaderLabel(rowData, merges, headerZeroIdx, c, maxCols);
    headerStartZeroIdx = Math.min(headerStartZeroIdx, minStartRowZero);
    const formulaSample = state.formulaSamples.get(c);
    const role: AnalyzedColumnInfo["role"] = formulaSample
      ? "formula_protected"
      : label.startsWith("Column_") && !hasDataRows
        ? "empty"
        : "writable";
    return {
      columnIndex: c,
      columnLetter: letter,
      headerLabel: label,
      role,
      ...(formulaSample ? { formulaSample } : {}),
      ...(state.numberFormats.has(c) ? { numberFormat: state.numberFormats.get(c) } : {}),
      ...(state.dropdowns.has(c) ? { dropdownOptions: state.dropdowns.get(c) } : {}),
    };
  });
  return { columns, headerStartZeroIdx };
}

function computeFormulaInheritanceHint(
  rowData: GridRowData[],
  headerZeroIdx: number,
  firstEmptyRowIndex: number,
  protectedFormulaColumns: { columnIndex: number; columnLetter: string; formulaSample: string }[],
): string | undefined {
  if (protectedFormulaColumns.length === 0) return undefined;
  const hasArrayFormula = protectedFormulaColumns.some((c) => /ARRAYFORMULA/i.test(c.formulaSample));
  if (hasArrayFormula) return undefined;
  const prevRowZero = firstEmptyRowIndex - 2;
  if (prevRowZero <= headerZeroIdx) {
    return "Template dùng công thức theo dòng nhưng chưa có dòng mẫu ngay trên firstEmptyRowIndex; cần kiểm tra công thức sau khi chèn mới.";
  }
  const prevCells = rowData[prevRowZero]?.values ?? [];
  const missingFormulaAbove = protectedFormulaColumns.some(
    (c) => !prevCells[c.columnIndex]?.userEnteredValue?.formulaValue,
  );
  return missingFormulaAbove
    ? "Một số cột công thức không có formula ở dòng ngay trên firstEmptyRowIndex — insertDimension inheritFromBefore sẽ không tự sao chép công thức cho các dòng mới."
    : undefined;
}

export function analyzeSheetLayout(params: {
  spreadsheetId: string;
  overview: SpreadsheetOverviewResponse;
  targetSheet: SheetMetadataEntry;
  tailValues?: CellMatrixValue[][];
  tailStartRow?: number;
}): SheetStructureOverview {
  const { spreadsheetId, overview, targetSheet, tailValues, tailStartRow } = params;
  const props = targetSheet.properties;
  const merges = targetSheet.merges ?? [];
  const rowData = targetSheet.data?.[0]?.rowData ?? [];
  const headerZeroIdx = detectHeaderRowZeroBased(rowData, merges);
  const maxCols = Math.min(
    MAX_ANALYZED_COLUMNS,
    Math.max(rowData[headerZeroIdx]?.values?.length ?? 0, ...rowData.slice(0, Math.min(rowData.length, 40)).map((r) => r.values?.length ?? 0)),
  );
  const body = scanBodyRows(rowData, headerZeroIdx, maxCols);
  appendTailSummary(body, tailValues, tailStartRow);
  const { columns, headerStartZeroIdx } = buildAnalyzedColumns(rowData, merges, headerZeroIdx, maxCols, body);
  const bannerRows = extractBannerRows(rowData, headerStartZeroIdx);
  const writableColumns = columns.filter((col) => col.role === "writable").map((col) => col.columnLetter);
  const protectedFormulaColumns = columns
    .filter((col) => col.role === "formula_protected" && col.formulaSample)
    .map((col) => ({ columnIndex: col.columnIndex, columnLetter: col.columnLetter, formulaSample: col.formulaSample! }));
  const sampleDataRows = rowData
    .slice(headerZeroIdx + 1, Math.min(rowData.length, headerZeroIdx + 1 + MAX_SAMPLE_ROWS))
    .map((row) => Array.from({ length: maxCols }, (_, c) => row.values?.[c]?.userEnteredValue?.formulaValue ?? cellDisplayValue(row.values?.[c])));
  const firstSummaryAfterData = body.totalSummaryRows.find((s) => s.rowIndex > headerZeroIdx + 1);
  const firstEmptyRowIndex = firstSummaryAfterData
    ? Math.min(body.lastDataRowIndex + 1, firstSummaryAfterData.rowIndex)
    : body.lastDataRowIndex + 1;
  const formulaInheritanceHint = computeFormulaInheritanceHint(rowData, headerZeroIdx, firstEmptyRowIndex, protectedFormulaColumns);

  return {
    spreadsheetId,
    spreadsheetTitle: overview.properties.title,
    activeSheet: { sheetId: props.sheetId, title: props.title, rowCount: props.gridProperties?.rowCount ?? rowData.length, columnCount: props.gridProperties?.columnCount ?? maxCols, frozenRows: props.gridProperties?.frozenRowCount ?? 0, frozenColumns: props.gridProperties?.frozenColumnCount ?? 0 },
    tabs: overview.sheets.map((s) => ({ sheetId: s.properties.sheetId, title: s.properties.title, index: s.properties.index, rows: s.properties.gridProperties?.rowCount, columns: s.properties.gridProperties?.columnCount })),
    bannerRows,
    merges: merges.map((m) => ({ rangeA1: formatMergeA1(props.title, m), startRow: (m.startRowIndex ?? 0) + 1, endRow: m.endRowIndex ?? 0, startCol: m.startColumnIndex ?? 0, endCol: m.endColumnIndex ?? 0 })),
    headerSpanRows: { startRow: headerStartZeroIdx + 1, endRow: headerZeroIdx + 1 },
    headerRowIndex: headerZeroIdx + 1,
    columns,
    writableColumns,
    writableColumnSpans: groupColumnsIntoSpans(writableColumns),
    protectedFormulaColumns,
    lastDataRowIndex: body.lastDataRowIndex,
    firstEmptyRowIndex,
    totalSummaryRows: body.totalSummaryRows,
    ...(formulaInheritanceHint ? { formulaInheritanceHint } : {}),
    sampleDataRows,
  };
}

const LEADING_ZERO_TEXT_PATTERN = /^0\d+$/;
const LONG_DIGITS_TEXT_PATTERN = /^\d{15,}$/;
const ISO_DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const FOOTER_AGGREGATE_FORMULA_PATTERN =
  /^=(\s*(?:SUM|AVERAGE|COUNT|COUNTA|MIN|MAX|SUBTOTAL)\s*\((?:\s*\d+\s*,\s*)?)([A-Z]{1,3})(\d+)(?::([A-Z]{1,3})(\d+))?(\s*\))$/i;

/**
 * Khi ghi bằng USER_ENTERED, Google Sheets tự ép chuỗi "0826441582" thành số mất
 * số 0 đầu, hoặc ép chuỗi số >= 15 chữ số (số TK ngân hàng, mã vận đơn) thành ký hiệu
 * khoa học 1.23E+17 gây mất độ chính xác. Tiền tố "'" giữ nguyên kiểu text gốc.
 */
export function normalizeMatrixForUserEntered(
  matrix: CellMatrixValue[][],
  valueInputOption: "USER_ENTERED" | "RAW",
): CellMatrixValue[][] {
  if (valueInputOption !== "USER_ENTERED") return matrix;
  return matrix.map((row) =>
    row.map((cell) =>
      typeof cell === "string" &&
      (LEADING_ZERO_TEXT_PATTERN.test(cell) || LONG_DIGITS_TEXT_PATTERN.test(cell))
        ? `'${cell}`
        : cell,
    ),
  );
}

/**
 * Xác định chỉ số cột (0-based trên Sheet) chứa dữ liệu ngày ISO YYYY-MM-DD
 * để áp định dạng DATE yyyy-mm-dd, tránh hiển thị thành số serial thô (VD 46362).
 */
export function detectIsoDateColumnIndices(
  matrix: CellMatrixValue[][],
  writableColumns?: string[],
): number[] {
  const colCount = matrix[0]?.length ?? 0;
  if (colCount === 0) return [];
  const result: number[] = [];

  for (let pos = 0; pos < colCount; pos++) {
    let nonEmpty = 0;
    let isoDateMatches = 0;
    for (const row of matrix) {
      const val = row[pos];
      if (val === null || val === undefined || String(val).trim() === "") continue;
      nonEmpty += 1;
      if (typeof val === "string" && ISO_DATE_ONLY_PATTERN.test(val.trim())) {
        isoDateMatches += 1;
      }
    }
    if (nonEmpty > 0 && isoDateMatches / nonEmpty >= 0.8) {
      const colLetter = writableColumns?.[pos];
      result.push(colLetter ? colLetterToIndex(colLetter) : pos);
    }
  }
  return result;
}

/**
 * Tìm các dải cột liên tiếp nằm NGOÀI writableColumns mà dòng mẫu phía trên (startRow - 1)
 * có chứa công thức thường (không phải ARRAYFORMULA) để PASTE_FORMULA xuống các dòng mới.
 */
export function findFormulaGapSpansFromRow(
  templateRowFormulas: CellMatrixValue[],
  writableColumns: string[],
): { startColIndex: number; endColIndex: number }[] {
  const writableSet = new Set(writableColumns.map((c) => colLetterToIndex(c)));
  const formulaIndices: number[] = [];
  for (let c = 0; c < templateRowFormulas.length; c++) {
    if (writableSet.has(c)) continue;
    const cell = templateRowFormulas[c];
    if (typeof cell === "string" && cell.startsWith("=") && !/ARRAYFORMULA/i.test(cell)) {
      formulaIndices.push(c);
    }
  }
  if (formulaIndices.length === 0) return [];

  const spans: { startColIndex: number; endColIndex: number }[] = [];
  let spanStart = formulaIndices[0]!;
  let spanEnd = spanStart;
  for (let i = 1; i < formulaIndices.length; i++) {
    const cur = formulaIndices[i]!;
    if (cur === spanEnd + 1) {
      spanEnd = cur;
    } else {
      spans.push({ startColIndex: spanStart, endColIndex: spanEnd });
      spanStart = cur;
      spanEnd = cur;
    }
  }
  spans.push({ startColIndex: spanStart, endColIndex: spanEnd });
  return spans;
}

/**
 * Mở rộng công thức tổng hợp ở dòng footer (SUM, AVERAGE, COUNT, COUNTA, MIN, MAX, SUBTOTAL)
 * khi vùng tham chiếu hiện tại dừng ngay trước startRow hoặc chỉ tham chiếu 1 ô (=SUM(G6)).
 */
export function computeExpandedFooterUpdates(
  footerRowFormulas: CellMatrixValue[],
  startRow: number,
  endRow: number,
): { columnLetter: string; formula: string }[] {
  const updates: { columnLetter: string; formula: string }[] = [];
  for (let c = 0; c < footerRowFormulas.length; c++) {
    const cell = footerRowFormulas[c];
    if (typeof cell !== "string" || !cell.startsWith("=")) continue;
    const m = FOOTER_AGGREGATE_FORMULA_PATTERN.exec(cell.trim());
    if (!m) continue;
    const [, prefix, startCol, rawStartNum, endCol, rawEndNum, suffix] = m;
    const refStartRow = Number(rawStartNum);
    const refEndRow = rawEndNum ? Number(rawEndNum) : refStartRow;
    const targetCol = endCol ?? startCol;
    if (startCol.toUpperCase() !== targetCol.toUpperCase()) continue;
    if (refStartRow < startRow && refEndRow < startRow && refEndRow >= startRow - 2) {
      updates.push({
        columnLetter: colIndexToLetter(c),
        formula: `=${prefix}${startCol}${refStartRow}:${targetCol}${endRow}${suffix}`,
      });
    }
  }
  return updates;
}
