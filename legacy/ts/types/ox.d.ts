// SPDX-License-Identifier: MIT OR Apache-2.0
// Types for the parts of the global OX namespace (the JavaScript UI and engine) used by the TypeScript UI
// modules. They describe the existing objects; extend them as more of the UI moves to TypeScript.

declare namespace OX {
  interface Pos { r: number; c: number }
  interface Rect { r1: number; c1: number; r2: number; c2: number }
  interface Selection { active: Pos; anchor: Pos; ranges: Rect[] }

  interface FormulaError { code: string }
  type Value = number | string | boolean | null | FormulaError | unknown[][];

  interface Cell { f?: unknown; n?: string | null; v?: Value }
  interface Style { nf?: string; wrap?: boolean; sz?: number; rot?: number }

  /** A precedent of a formula (engine `precedents`). */
  interface Dep { sheetName: string | null; host: Sheet; r1: number; c1: number; r2: number; c2: number }

  interface Sheet {
    id: number;
    name: string;
    cells: Map<number, Cell>;
    hiddenRows: Set<number>;
    hiddenCols: Set<number>;
    filterHidden: Set<number>;
    freezeRows: number;
    freezeCols: number;
    /** Rows in the sheet (data tables: the header and data rows). */
    maxRows: number;
    /** Data tables: the number of columns. */
    ncols: number;
    getCell(r: number, c: number): Cell | undefined;
    getValue(r: number, c: number): Value;
    getInput(r: number, c: number): string;
    usedExtent(): Rect;
    spillAnchor(r: number, c: number): Pos | null;
    isRowHidden(r: number): boolean;
    styleAt(r: number, c: number): Style | null;
    /** The style a cell is drawn with (its own, its row's or column's, table styles, ...). */
    displayStyle(r: number, c: number): Style | null;
    mergeAt(r: number, c: number): Rect | null;
    colWidth(c: number): number;
    rowHeights: Map<number, number>;
    /** Rows whose height follows their content (wrapped text) rather than being set by hand. */
    autoRows: Set<number>;
    colWidths: Map<number, number>;
    defaultRowHeight: number;
    /** 'table' for a data table. */
    kind?: string;
  }

  /** One cell change recorded by a transaction. */
  interface TxCell { sheet: Sheet; key: number }
  interface TxOp { undo: () => void; redo: () => void; weight: number; seq: number }
  interface Tx { label: string; cells: Map<number, TxCell>; ops: TxOp[] }

  interface Name { name: string; sheet: string | null; ast?: unknown }

  interface Workbook {
    sheets: Sheet[];
    activeSheet: number;
    names: Map<string, Name>;
    version: number;
    precedents(sheet: Sheet, cell: Cell, key?: number): Dep[];
    getSheet(name: string): Sheet | null;
    tx(label: string, fn: () => void): void;
    defineName(name: string, formula: string, scopeSheet?: string | null): void;
    canRedo(): boolean;
    /** Evaluates a formula (text without '=' or AST) as if in cell (r, c) of `sheet`, without spilling. */
    evaluateFormula(src: string, sheet: Sheet, r: number, c: number): Value;
    setMapValue<K, V>(map: Map<K, V>, k: K, v: V | null | undefined): void;
    setSetMember<K>(set: Set<K>, k: K, on: boolean): void;
    undoStack: Tx[];
    /** The open transaction, if any. */
    _tx: Tx | null;
  }
  const Workbook: { prototype: Workbook };

  /** What a 'change' event carries. */
  interface ChangeEvent { label?: string; tx?: Tx }
  const events: { on(name: 'init', fn: (app: App) => void): void; on(name: string, fn: (evt: ChangeEvent) => void): void };
  function fontCss(st: Style | null, zoom: number): string;

  interface Grid {
    sel: Selection;
    select(r: number, c: number, extend?: boolean): void;
    selectRect(rect: Rect, active?: Pos): void;
    scrollTo(r: number, c: number): void;
    requestRender(): void;
    visibleRowCount(): number;
    resize(): void;
    /** Text of a value as the cell shows it. */
    displayFor(r: number, c: number, v: Value, st: Style | null): { text: string };
    /** A text broken into the lines a wrapped cell `maxW` pixels wide shows. */
    wrapLines(text: string, font: string, maxW: number): string[];
    /** Forces the row and column geometry to be worked out again. */
    axisKey: string | null;
    updateSpacer(): void;
  }

  interface Editor {
    active: boolean;
    mode: string;
    text: string;
    focusTarget: HTMLTextAreaElement;
    /** The in-cell editor (the formula bar is #formula-input). */
    ta: HTMLTextAreaElement;
    start(text: string, mode: 'enter' | 'edit', fromFormulaBar?: boolean): void;
    commit(dir?: string | null): boolean;
    cancel(): void;
    replaceRange(start: number, end: number, text: string): void;
    cycleAbsolute(): void;
  }

  interface App {
    wb: Workbook;
    sheet: Sheet;
    sel: Selection;
    range: Rect;
    grid: Grid;
    editor: Editor;
    gridHost: HTMLElement;
    cmd(id: string, arg?: unknown): unknown;
    toast(msg: string): void;
    alert(msg: string): void;
    setStatus(msg: string): void;
    run(fn: () => void): void;
    insertNow(kind: 'date' | 'time'): void;
    activateSheet(i: number): void;
    moveSelection(dr: number, dc: number, extend: boolean, toEdge: boolean): void;
    onSelectionChange(): void;
    focusGrid(): void;
    undo(): void;
    redo(): void;
    openContextMenu(kind: string, x: number, y: number): void;
    /** Selection mode set by F8 / Shift+F8 (keymap.ts); null when off. */
    selMode?: 'extend' | 'add' | null;
  }

  interface CommandDef {
    id: string;
    label: string;
    category?: string;
    keywords?: string;
    run: (app: App, arg?: unknown) => unknown;
    enabled?: (app: App) => boolean;
    /** Runs while a cell is being edited without finishing the entry first. */
    whileEditing?: boolean;
  }

  interface DialogButton { label: string; primary?: boolean; action?: (close?: () => void) => unknown }
  interface DialogHandle { close(): void; box: HTMLElement; body: HTMLElement }

  const isMac: boolean;
  const MAX_COLS: number;
  /** Rows of the active sheet (data tables have their own count). */
  function ROWS(): number;
  function selectionSize(app: App): string;
  let app: App;
  function addr(r: number, c: number): string;
  function numToString(n: number): string;
  function colToName(c: number): string;
  function h(tag: string, ...rest: unknown[]): HTMLElement;
  /** True for an engine error value. */
  const FormulaError: { new (code: string): FormulaError; prototype: FormulaError };

  const CommandRegistry: { register(def: CommandDef): void; get(id: string): CommandDef | undefined };
  const Commands: { run(app: App, id: string, arg?: unknown): unknown };
  const Ops: {
    currentRegion(sheet: Sheet, r: number, c: number): Rect;
    isFullCols(r: Rect): boolean;
    isFullRows(r: Rect): boolean;
    clipToUsed(sheet: Sheet, r: Rect): Rect;
  };
  const Dialogs: {
    dialog(opts: { title: string; width?: number; body: unknown; buttons: DialogButton[]; modeless?: boolean }): DialogHandle;
    alert(msg: string): void;
    shortcuts(app: App): void;
  };
  const BigUI: { isBig(sheet: Sheet): boolean } | undefined;
  let Keymap: unknown;
}
