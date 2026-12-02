/**
 * Autosave like draw.io desktop: edits are written to the file shortly after
 * they happen. A save names the file version it is based on; if the agent
 * changed the file in between, the backend refuses and the user decides
 * (reload theirs or keep mine).
 */
import { backend } from "./backend";
import { setSave, state } from "./store";
import type { DiagramView } from "./viewer";

const DELAY_MS = 700;
/** After a failed save (not a conflict): retry with growing delays. */
const RETRY_MS = [2000, 5000, 15000, 30000];

export class Autosave {
  private timers = new Map<number, ReturnType<typeof setTimeout>>();
  /** Bumped on every edit, to know whether edits happened during a save. */
  private generation_ = new Map<number, number>();
  private changedCells = new Map<number, Set<string>>();
  private inflight = new Map<number, Promise<void>>();
  private retries = new Map<number, number>();

  constructor(
    private readonly view: (doc: number) => DiagramView | undefined,
    private readonly onError: (message: string) => void,
  ) {}

  /** The diagram of `doc` was edited (cells: ids of changed cells). */
  edited(doc: number, cells: string[]): void {
    this.generation_.set(doc, (this.generation_.get(doc) ?? 0) + 1);
    const set = this.changedCells.get(doc) ?? new Set();
    for (const id of cells) set.add(id);
    this.changedCells.set(doc, set);
    if (state.docs.get(doc)?.save !== "conflict") setSave(doc, "dirty");
    this.schedule(doc);
  }

  private schedule(doc: number): void {
    clearTimeout(this.timers.get(doc));
    this.timers.set(
      doc,
      setTimeout(() => void this.flush(doc), DELAY_MS),
    );
  }

  /** Unsaved edits (or a save in flight, a failed save, an unresolved conflict). */
  isDirty(doc: number): boolean {
    const s = state.docs.get(doc)?.save;
    return s === "dirty" || s === "saving" || s === "conflict" || s === "error";
  }

  /** Number of edits so far (to notice edits made during an async step). */
  generation(doc: number): number {
    return this.generation_.get(doc) ?? 0;
  }

  /** Wait for a running save. */
  async settled(doc: number): Promise<void> {
    await this.inflight.get(doc);
  }

  /** Save now. `force` overwrites a file that changed on disk (keep mine). */
  async flush(doc: number, force = false): Promise<void> {
    clearTimeout(this.timers.get(doc));
    // one save at a time: every save needs the version the previous one returned
    for (let running = this.inflight.get(doc); running; running = this.inflight.get(doc)) await running;
    const d = state.docs.get(doc);
    const view = this.view(doc);
    if (!d || !view) return;
    if (!force && (d.save === "conflict" || d.save === "saved")) return;
    const p = this.save(doc, view, d.version, force);
    this.inflight.set(doc, p);
    try {
      await p;
    } finally {
      if (this.inflight.get(doc) === p) this.inflight.delete(doc);
    }
  }

  private async save(doc: number, view: DiagramView, base: number, force: boolean): Promise<void> {
    const gen = this.generation_.get(doc) ?? 0;
    const cells = [...(this.changedCells.get(doc) ?? [])];
    this.changedCells.set(doc, new Set());
    const xml = view.serialize();
    setSave(doc, "saving");
    try {
      const version = await backend.saveDiagram(doc, xml, base, cells, force);
      const again = (this.generation_.get(doc) ?? 0) !== gen;
      this.retries.delete(doc);
      setSave(doc, again ? "dirty" : "saved", version);
      if (again) this.schedule(doc);
    } catch (e) {
      const set = this.changedCells.get(doc) ?? new Set();
      for (const id of cells) set.add(id);
      this.changedCells.set(doc, set);
      const msg = e instanceof Error ? e.message : String(e);
      if (/^conflict\b/.test(msg)) {
        setSave(doc, "conflict");
      } else {
        setSave(doc, "error");
        const attempt = this.retries.get(doc) ?? 0;
        this.retries.set(doc, attempt + 1);
        if (attempt === 0) this.onError(`Could not save: ${msg}`);
        const delay = RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)] ?? 30000;
        clearTimeout(this.timers.get(doc));
        this.timers.set(
          doc,
          setTimeout(() => void this.flush(doc, false), delay),
        );
      }
    }
  }

  /** Forget unsaved edits (the user chose to reload from disk). */
  discard(doc: number): void {
    clearTimeout(this.timers.get(doc));
    this.changedCells.delete(doc);
    this.retries.delete(doc);
    setSave(doc, "saved");
  }
}
