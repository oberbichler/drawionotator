// biome-ignore-all lint/suspicious/noExplicitAny: draw.io's viewer (public/vendor/viewer-static.min.js) is untyped
/**
 * The parts of draw.io's global API (mxGraph + Graph/Editor from the viewer
 * build) that drawionotator uses. Loaded as a classic script in index.html.
 */
export {};

declare global {
  interface MxCell {
    id: string;
    value: any;
    style: string | null;
    parent: MxCell | null;
    source: MxCell | null;
    target: MxCell | null;
    geometry: { x: number; y: number; width: number; height: number; relative: boolean } | null;
    isVertex(): boolean;
    isEdge(): boolean;
    getChildCount(): number;
    getChildAt(i: number): MxCell;
  }

  interface MxCellState {
    cell: MxCell;
    x: number;
    y: number;
    width: number;
    height: number;
    /** Route of an edge in screen pixels (`null` entries while unconnected). */
    absolutePoints?: Array<{ x: number; y: number } | null> | null;
  }

  interface MxGraphView {
    scale: number;
    translate: { x: number; y: number };
    getState(cell: MxCell): MxCellState | null;
    scaleAndTranslate(scale: number, dx: number, dy: number): void;
    addListener(event: string, fn: (sender: unknown, evt: MxEventObject) => void): void;
  }

  interface MxEventObject {
    getProperty(name: string): any;
  }

  interface MxUndoManager {
    canUndo(): boolean;
    canRedo(): boolean;
    undo(): void;
    redo(): void;
    clear(): void;
    undoableEditHappened(edit: unknown): void;
    addListener(event: string, fn: (sender: unknown, evt: MxEventObject) => void): void;
  }

  interface MxGeometry {
    x: number;
    y: number;
    width: number;
    height: number;
    relative: boolean;
    clone(): MxGeometry;
    setTerminalPoint(point: unknown, isSource: boolean): void;
  }

  interface MxGraphModel {
    contains(cell: MxCell): boolean;
    setGeometry(cell: MxCell, geo: MxGeometry): void;
    setStyle(cell: MxCell, style: string): void;
    setValue(cell: MxCell, value: unknown): void;
    getGeometry(cell: MxCell): MxGeometry | null;
    getChildren(cell: MxCell): MxCell[] | null;
    getChildCount(cell: MxCell): number;
    getChildAt(cell: MxCell, i: number): MxCell;
    addListener(event: string, fn: (sender: unknown, evt: MxEventObject) => void): void;
    root: MxCell;
    clear(): void;
    beginUpdate(): void;
    endUpdate(): void;
    /** `undefined` for unknown ids (also while a new cell is being added). */
    getCell(id: string): MxCell | null | undefined;
    getDescendants(cell: MxCell): MxCell[];
    getParent(cell: MxCell): MxCell | null;
    isVertex(cell: MxCell): boolean;
    isEdge(cell: MxCell): boolean;
    isLayer(cell: MxCell): boolean;
  }

  interface MxGraph {
    /** Click modifier that adds to / removes from the selection. */
    isToggleEvent(evt: MouseEvent): boolean;
    container: HTMLElement;
    view: MxGraphView;
    model: MxGraphModel & { getTopmostCells(cells: MxCell[]): MxCell[] };
    getModel(): MxGraphModel & { getTopmostCells(cells: MxCell[]): MxCell[] };
    getView(): MxGraphView;
    setEnabled(enabled: boolean): void;
    setHtmlLabels(enabled: boolean): void;
    setTooltips(enabled: boolean): void;
    getCellAt(
      x: number,
      y: number,
      parent?: MxCell | null,
      vertices?: boolean,
      edges?: boolean,
    ): MxCell | null;
    getGraphBounds(): { x: number; y: number; width: number; height: number };
    getLabel(cell: MxCell): string;
    convertValueToString(cell: MxCell): string;
    isHtmlLabel(cell: MxCell): boolean;
    getDefaultParent(): MxCell;
    isEnabled(): boolean;
    isEditing(): boolean;
    stopEditing(cancel: boolean): void;
    startEditingAtCell(cell: MxCell): void;
    setConnectable(on: boolean): void;
    setGridEnabled(on: boolean): void;
    isGridEnabled(): boolean;
    setPanning(on: boolean): void;
    gridSize: number;
    clearSelection(): void;
    getSelectionCells(): MxCell[];
    getSelectionCell(): MxCell | null;
    setSelectionCells(cells: MxCell[]): void;
    getSelectionModel(): { addListener(event: string, fn: () => void): void };
    getCellStyle(cell: MxCell): Record<string, any>;
    getCurrentCellStyle(cell: MxCell): Record<string, any>;
    setCellStyles(key: string, value: string | null, cells?: MxCell[]): void;
    toggleCellStyleFlags(key: string, flag: number, cells?: MxCell[]): void;
    selectAll(parent?: MxCell): void;
    selectVertices(): void;
    selectEdges(): void;
    deleteCells(cells: MxCell[], includeEdges?: boolean): void;
    getDeletableCells(cells: MxCell[]): MxCell[];
    getMovableCells(cells: MxCell[]): MxCell[];
    getExportableCells(cells: MxCell[]): MxCell[];
    addAllEdges(cells: MxCell[]): MxCell[];
    duplicateCells(cells?: MxCell[]): MxCell[];
    groupCells(group: MxCell | null, border: number, cells: MxCell[]): MxCell;
    /** The cells that can be grouped with the first one (those sharing its parent). */
    getCellsForGroup(cells: MxCell[]): MxCell[];
    createGroupCell(cells: MxCell[]): MxCell;
    ungroupCells(cells?: MxCell[]): MxCell[];
    orderCells(back: boolean, cells?: MxCell[]): void;
    moveCells(cells: MxCell[], dx: number, dy: number, clone?: boolean): MxCell[];
    alignCells(align: string, cells?: MxCell[]): void;
    distributeCells(horizontal: boolean, cells?: MxCell[]): void;
    setSelectionCell(cell: MxCell | null): void;
    snap(value: number): number;
    addCell(
      cell: MxCell,
      parent?: MxCell,
      index?: number | null,
      source?: MxCell | null,
      target?: MxCell | null,
    ): MxCell;
    isSwimlane(cell: MxCell): boolean;
    insertVertex(
      parent: MxCell,
      id: string | null,
      value: unknown,
      x: number,
      y: number,
      w: number,
      h: number,
      style?: string,
    ): MxCell;
    encodeCells(cells: MxCell[]): Node;
    importGraphModel(node: Element, dx: number, dy: number): MxCell[] | null;
    cellEditor: { textarea?: HTMLElement };
    refresh(): void;
    destroy(): void;
    foldingEnabled: boolean;
    gridEnabled: boolean;
    pageVisible: boolean;
    resizeContainer: boolean;
    border: number;
    [key: string]: any;
  }

  interface MxCellHighlight {
    highlight(state: MxCellState | null): void;
    destroy(): void;
  }

  const Graph: (new (
    container: HTMLElement,
  ) => MxGraph) & {
    compress(data: string): string;
    decompress(data: string): string;
  };
  const GraphViewer: { initCss(): void };
  const mxShape: { prototype: Record<string, any> };
  const HoverIcons: new (graph: MxGraph) => { reset(): void };
  const mxRubberband: new (graph: MxGraph) => unknown;
  const mxUndoManager: new () => MxUndoManager;
  const mxGraphModel: new () => MxGraphModel;
  const mxCell: new (
    value?: unknown,
    geometry?: MxGeometry,
    style?: string,
  ) => MxCell & {
    vertex: boolean;
    edge: boolean;
    setVertex(v: boolean): void;
    setEdge(v: boolean): void;
    setConnectable(v: boolean): void;
  };
  const mxGeometry: new (x?: number, y?: number, w?: number, h?: number) => MxGeometry;
  const mxPoint: new (x?: number, y?: number) => { x: number; y: number };
  const mxResources: { get(key: string): string; parse(text: string): void };
  const Editor: { parseDiagramNode(node: Element): Element | null };
  const mxCodec: new (
    doc: Document,
  ) => { decode(node: Element, into?: unknown): unknown; encode(obj: unknown): Node };
  const mxUtils: {
    parseXml(xml: string): Document;
    convertPoint(container: HTMLElement, x: number, y: number): { x: number; y: number };
    createXmlDocument(): Document;
    getXml(node: Node): string;
    getPrettyXml(node: Node): string;
    htmlEntities(s: string, newline?: boolean): string;
  };
  const mxCellHighlight: new (
    graph: MxGraph,
    color: string,
    strokeWidth: number,
    dashed?: boolean,
  ) => MxCellHighlight;
  const mxSvgCanvas2D: new (
    root: Element,
    styleEnabled?: boolean,
  ) => {
    translate(dx: number, dy: number): void;
    scale(s: number): void;
    foEnabled: boolean;
    [key: string]: any;
  };
  const mxImageExport: new () => { drawState(state: MxCellState | null, canvas: unknown): void };
  const mxConstants: { NS_SVG: string; [key: string]: any };
  const mxEvent: { [key: string]: any };
  const mxClient: { [key: string]: any };
}
