// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";
import html from "../../index.html?raw";
import type { CellRef, Comment, CommentDraft } from "../lib/comments";
import { Composer } from "./composer";

const cell = (id: string, label: string): CellRef => ({
  id,
  kind: "vertex",
  label,
  style: null,
  bounds: [0, 0, 10, 10],
  source: null,
  target: null,
  container: null,
});
const draft = (kind: CommentDraft["kind"], cells: CellRef[] = []): CommentDraft => ({
  kind,
  page: 1,
  pageName: "P",
  pageId: "p1",
  cells,
  rect: kind === "area" ? [0, 0, 10, 10] : null,
  image: null,
  preview: null,
});

function setup() {
  document.documentElement.innerHTML = new DOMParser()
    .parseFromString(html, "text/html")
    .documentElement.innerHTML.replace(/<script[\s\S]*?<\/script>/g, "");
  const sent: Array<[number, Comment]> = [];
  let n = 0;
  const onClose = vi.fn();
  const composer = new Composer({
    nextId: () => `c${++n}`,
    submit: async (doc, c) => {
      sent.push([doc, c]);
    },
    onClose,
  });
  const text = document.getElementById("composer-text") as HTMLTextAreaElement;
  const key = (key: string, opts: KeyboardEventInit = {}) =>
    text.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...opts }));
  const actions = () =>
    Array.from(document.querySelectorAll("#composer-actions button")).map((b) => [
      b.textContent,
      b.classList.contains("active"),
    ]);
  return { composer, text, key, sent, onClose, actions };
}

describe("composer", () => {
  beforeEach(() => {
    document.documentElement.innerHTML = "";
  });

  it("sends a comment on Enter and closes", async () => {
    const { composer, text, key, sent, onClose } = setup();
    composer.open(1, draft("cells", [cell("a", "API")]), { text: "M" });
    expect(document.getElementById("composer")?.classList.contains("hidden")).toBe(false);
    expect(document.getElementById("composer-target")?.textContent).toBe("API");
    text.value += "ake it blue";
    key("Enter");
    await Promise.resolve();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.[0]).toBe(1);
    expect(sent[0]?.[1]).toMatchObject({
      id: "c1",
      comment: "Make it blue",
      action: "comment",
      status: "sent",
    });
    expect(composer.isOpen).toBe(false);
    expect(onClose).toHaveBeenCalled();
  });

  it("keeps Shift+Enter for new lines and refuses an empty comment", async () => {
    const { composer, key, sent } = setup();
    composer.open(1, draft("cells", [cell("a", "API")]));
    key("Enter", { shiftKey: true });
    key("Enter");
    await Promise.resolve();
    expect(sent).toHaveLength(0);
    expect(composer.isOpen).toBe(true);
    expect(document.getElementById("composer")?.classList.contains("shake")).toBe(true);
  });

  it("cycles Comment → Rename → Delete with Tab and sends a rename", async () => {
    const { composer, text, key, sent, actions } = setup();
    composer.open(2, draft("cells", [cell("a", "Old")]));
    expect(actions()).toEqual([
      ["Comment", true],
      ["Rename", false],
      ["Delete", false],
    ]);
    key("Tab");
    expect(actions()[1]).toEqual(["Rename", true]);
    key("Tab", { shiftKey: true });
    key("Tab", { shiftKey: true });
    expect(actions()[2]).toEqual(["Delete", true]);
    key("Tab");
    key("Tab");
    text.value = "New name";
    key("Enter");
    await Promise.resolve();
    expect(sent[0]?.[1]).toMatchObject({ action: "relabel", replacement: "New name", comment: "" });
  });

  it("offers no rename for several shapes and only comments for messages", () => {
    const { composer, actions } = setup();
    composer.open(1, draft("cells", [cell("a", "A"), cell("b", "B")]));
    expect(actions().map((a) => a[0])).toEqual(["Comment", "Delete"]);
    composer.close();
    composer.open(1, draft("general"));
    expect(document.getElementById("composer-actions")?.classList.contains("hidden")).toBe(true);
  });

  it("waits for the screenshot before sending an area comment", async () => {
    const { composer, text, key, sent } = setup();
    let deliver: (s: { image: string; preview: string }) => void = () => {};
    const shot = new Promise<{ image: string; preview: string }>((r) => (deliver = r));
    composer.open(3, draft("area"), { shot });
    text.value = "Group these";
    key("Enter");
    await Promise.resolve();
    expect(sent).toHaveLength(0);
    deliver({ image: "full", preview: "small" });
    await new Promise((r) => setTimeout(r, 0));
    expect(sent[0]?.[1]).toMatchObject({
      kind: "area",
      image: "full",
      preview: "small",
      comment: "Group these",
    });
  });

  it("follows the selection and closes when it is gone and nothing was typed", () => {
    const { composer, text } = setup();
    composer.open(1, draft("cells", [cell("a", "A")]));
    composer.retarget(draft("cells", [cell("a", "A"), cell("b", "B")]));
    expect(document.getElementById("composer-target")?.textContent).toBe("A, B");
    text.value = "keep me";
    composer.retarget(null);
    expect(composer.isOpen).toBe(true);
    text.value = "";
    composer.retarget(null);
    expect(composer.isOpen).toBe(false);
  });

  it("closes on Escape without sending", async () => {
    const { composer, key, sent } = setup();
    composer.open(1, draft("general"), { text: "hi" });
    key("Escape");
    await Promise.resolve();
    expect(composer.isOpen).toBe(false);
    expect(sent).toHaveLength(0);
  });
});
