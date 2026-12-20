// SPDX-License-Identifier: WTFPL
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
  /** layout: only row heights or column widths changed (no cell or value) */
  interface TxOp { undo: () => void; redo: () => void; weight: number; seq: number; layout?: boolean }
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
  /** What a 'saved' event carries. */
  interface SavedEvent { app: App; fmt: string; handle: FileHandle | null }
  const events: {
    on(name: 'init', fn: (app: App) => void): void;
    on(name: 'saved', fn: (evt: SavedEvent) => void): void;
    on(name: string, fn: (evt: ChangeEvent) => void): void;
    emit(name: string, data?: unknown): void;
  };
  function fontCss(st: Style | null, zoom: number): string;
  let autoHeightBusy: () => boolean;
  let rowFit: (app: App, sh: Sheet, r: number) => number | null;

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
    measure(font: string, text: string): number;
    firstVisibleRow(): number;
    scrollY: number;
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
    keysink: HTMLElement;
    cmd(id: string, arg?: unknown): unknown;
    toast(msg: string): void;
    alert(msg: string): void;
    setStatus(msg: string): void;
    run(fn: () => void): void;
    insertNow(kind: 'date' | 'time'): void;
    activateSheet(i: number): void;
    renderTabs(): void;
    moveSelection(dr: number, dc: number, extend: boolean, toEdge: boolean): void;
    onSelectionChange(): void;
    focusGrid(): void;
    undo(): void;
    redo(): void;
    openContextMenu(kind: string, x: number, y: number): void;
    /** The file the workbook was opened from or saved to: a name without extension, its format, and (desktop) a
     *  handle that writes back to it. */
    fileName: string;
    fileFormat: string | null;
    fileHandle: FileHandle | null;
    /** Changes not saved to the file. */
    dirty: boolean;
    hasContent(): boolean;
    updateTitle(): void;
    open(): void;
    /** quiet (AutoSave): resolves true once written, false when it couldn't be saved without asking. */
    saveAs(fmt: string, name?: string, reuseHandle?: boolean, quiet?: boolean): Promise<boolean> | undefined;
    /** Selection mode set by F8 / Shift+F8 (keymap.ts); null when off. */
    selMode?: 'extend' | 'add' | null;
  }

  /** A file the desktop app may write (js/big/native.js). */
  interface FileHandle { path?: string; name: string; createWritable?: unknown }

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
    alert(msg: string, title?: string | null, onClose?: () => void): void;
    confirm(msg: string, onYes: () => void, title?: string): void;
    shortcuts(app: App): void;
  };
  /** Typed font names and sizes, checked as Excel checks them (js/ui/dialogs.js). */
  /** The side panel beside the grid (one at a time): render fills it and may return its cleanup. */
  const Panels: {
    open(id: string, opts: { title?: string; width?: number; render?: (body: HTMLElement, app: App) => (() => void) | void; refresh?: (body: HTMLElement, app: App) => void }): HTMLElement | null;
    close(): void;
    isOpen(id: string): boolean;
    refresh(): void;
  };
  const Fonts: {
    LIST: string[];
    find(v: unknown): string | null;
    complete(typed: string): string | null;
    size(v: unknown): { value?: number; error?: string };
    notFound(v: unknown): string;
    autocomplete(inp: HTMLInputElement): void;
  };
  const BigUI: {
    isBig(sheet: Sheet): boolean;
    isNativeSheet?(sheet: Sheet): boolean;
    /** Desktop: opens a granted path (a workbook, or a large text file as a data table). */
    openPath?(app: App, path: string): Promise<unknown>;
    importPath?(app: App, path: string): Promise<unknown>;
    NativeFileHandle?: { new (path: string): FileHandle };
  } | undefined;
  const Settings: { get<T>(key: string, dflt: T): T; set(key: string, value: unknown): void };
  /** Desktop: set by js/big/native.js (a window per workbook, one running copy). */
  let SINGLE_WINDOW: boolean | undefined;
  /** Desktop: recent files (recent.ts). */
  let Recent: { reattach(app: App, path: string): void; refresh(): Promise<void> } | undefined;
  let Keymap: unknown;
  /** Floating objects cycling (floating.ts). */
  let Floating: { next(app: App, back?: boolean): boolean; count(app: App): number } | undefined;
  /** Key Tips (keytips.ts). */
  let KeyTips: { active(): number; keys(): string[] } | undefined;
  function announce(msg: string): void;
  /** Grouped sheets (sheetgroup.ts). */
  let SheetGroup: { click(app: App, sh: Sheet, e: MouseEvent): boolean; has(app: App, sh: Sheet): boolean; active(app: App): boolean } | undefined;
  const txHooks: Array<(wb: Workbook, tx: Tx) => void>;
  let app: App | undefined;
}
