import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const saveDiagram = vi.fn();
vi.mock("./backend", () => ({ backend: { saveDiagram: (...a: unknown[]) => saveDiagram(...a) } }));

const { Autosave } = await import("./autosave");
const { applyStatus, state } = await import("./store");

const status = (id: number) => ({
  id,
  path: `/x/${id}.drawio`,
  error: null,
  version: 1,
  listeners: 0,
  agents: [],
  pending: 0,
  currentPage: 1,
  pages: ["P"],
  compressed: false,
});

function setup() {
  applyStatus({ port: 0, serverError: null, documents: [status(1)] });
  const doc = state.docs.get(1);
  if (!doc) throw new Error("no doc");
  doc.version = 5;
  doc.save = "saved";
  let xml = "<mxfile>v1</mxfile>";
  const view = { serialize: () => xml };
  const errors: string[] = [];
  const autosave = new Autosave(
    () => view as never,
    (m) => errors.push(m),
  );
  return { autosave, doc, errors, setXml: (x: string) => (xml = x) };
}

describe("autosave", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    saveDiagram.mockReset();
  });
  afterEach(() => vi.useRealTimers());

  it("saves once after a burst of edits, with the changed cells and base version", async () => {
    const { autosave, doc } = setup();
    saveDiagram.mockResolvedValue(6);
    autosave.edited(1, ["a"]);
    autosave.edited(1, ["b", "a"]);
    expect(doc.save).toBe("dirty");
    await vi.advanceTimersByTimeAsync(1000);
    expect(saveDiagram).toHaveBeenCalledTimes(1);
    expect(saveDiagram).toHaveBeenCalledWith(1, "<mxfile>v1</mxfile>", 5, ["a", "b"], false);
    expect(doc.save).toBe("saved");
    expect(doc.version).toBe(6);
  });

  it("saves again when edits happen while a save is running", async () => {
    const { autosave, doc, setXml } = setup();
    let finish: (v: number) => void = () => {};
    saveDiagram.mockImplementationOnce(() => new Promise<number>((r) => (finish = r)));
    autosave.edited(1, ["a"]);
    await vi.advanceTimersByTimeAsync(800);
    expect(doc.save).toBe("saving");
    setXml("<mxfile>v2</mxfile>");
    autosave.edited(1, ["b"]);
    finish(6);
    await vi.advanceTimersByTimeAsync(0);
    expect(doc.save).toBe("dirty");
    saveDiagram.mockResolvedValueOnce(7);
    await vi.advanceTimersByTimeAsync(800);
    expect(saveDiagram).toHaveBeenLastCalledWith(1, "<mxfile>v2</mxfile>", 6, ["b"], false);
    expect(doc.save).toBe("saved");
  });

  it("turns a refused save into a conflict and keeps the changed cells for the forced save", async () => {
    const { autosave, doc } = setup();
    saveDiagram.mockRejectedValueOnce("conflict: the file was changed on disk");
    autosave.edited(1, ["a"]);
    await vi.advanceTimersByTimeAsync(800);
    expect(doc.save).toBe("conflict");
    // more edits during the conflict do not overwrite the file behind the user's back
    autosave.edited(1, ["b"]);
    await vi.advanceTimersByTimeAsync(800);
    expect(saveDiagram).toHaveBeenCalledTimes(1);
    expect(doc.save).toBe("conflict");
    saveDiagram.mockResolvedValueOnce(9);
    await autosave.flush(1, true);
    expect(saveDiagram).toHaveBeenLastCalledWith(1, "<mxfile>v1</mxfile>", 5, ["a", "b"], true);
    expect(doc.save).toBe("saved");
  });

  it("reports other errors and can discard unsaved edits", async () => {
    const { autosave, doc, errors } = setup();
    saveDiagram.mockRejectedValueOnce("disk full");
    autosave.edited(1, ["a"]);
    await vi.advanceTimersByTimeAsync(800);
    expect(doc.save).toBe("error");
    expect(errors[0]).toContain("disk full");
    autosave.discard(1);
    expect(doc.save).toBe("saved");
    expect(autosave.isDirty(1)).toBe(false);
  });

  it("never runs two saves at once: the second uses the version the first returned", async () => {
    const { autosave, setXml } = setup();
    let finish: (v: number) => void = () => {};
    saveDiagram.mockImplementationOnce(() => new Promise<number>((r) => (finish = r)));
    autosave.edited(1, ["a"]);
    const first = autosave.flush(1);
    setXml("<mxfile>v2</mxfile>");
    autosave.edited(1, ["b"]);
    saveDiagram.mockResolvedValue(7);
    const second = autosave.flush(1);
    const third = autosave.flush(1);
    await Promise.resolve();
    expect(saveDiagram).toHaveBeenCalledTimes(1);
    finish(6);
    await Promise.all([first, second, third]);
    expect(saveDiagram).toHaveBeenCalledTimes(2);
    expect(saveDiagram.mock.calls[1]?.[2]).toBe(6);
  });

  it("retries a failed save with growing delays and counts as unsaved meanwhile", async () => {
    const { autosave, doc, errors } = setup();
    saveDiagram.mockRejectedValueOnce(new Error("disk full")).mockRejectedValueOnce(new Error("disk full"));
    saveDiagram.mockResolvedValue(6);
    autosave.edited(1, ["a"]);
    await vi.advanceTimersByTimeAsync(800);
    expect(doc.save).toBe("error");
    expect(autosave.isDirty(1)).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(saveDiagram).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5000);
    expect(saveDiagram).toHaveBeenCalledTimes(3);
    expect(doc.save).toBe("saved");
    expect(errors).toHaveLength(1);
  });

  it("does not save when nothing changed", async () => {
    const { autosave } = setup();
    await autosave.flush(1);
    expect(saveDiagram).not.toHaveBeenCalled();
  });
});
