import { describe, expect, it } from "vitest";
import {
  actionsFor,
  advance,
  type CellRef,
  type CommentDraft,
  cellName,
  commit,
  describeTarget,
  nextAction,
  toPayload,
} from "./comments";

const cell = (id: string, label = "", kind: CellRef["kind"] = "vertex"): CellRef => ({
  id,
  kind,
  label,
  style: null,
  bounds: [0, 0, 10, 10],
  source: null,
  target: null,
  container: null,
});

const draft = (cells: CellRef[], kind: CommentDraft["kind"] = "cells"): CommentDraft => ({
  kind,
  page: 1,
  pageName: "Overview",
  pageId: "p1",
  cells,
  rect: null,
  image: null,
  preview: null,
});

describe("actions", () => {
  it("offers relabel only for a single cell", () => {
    expect(actionsFor(draft([cell("a")]))).toEqual(["comment", "relabel", "delete"]);
    expect(actionsFor(draft([cell("a"), cell("b")]))).toEqual(["comment", "delete"]);
    expect(actionsFor(draft([], "general"))).toEqual(["comment"]);
    expect(actionsFor(draft([cell("a")], "area"))).toEqual(["comment"]);
  });

  it("cycles in both directions", () => {
    const all = actionsFor(draft([cell("a")]));
    expect(nextAction("comment", all)).toBe("relabel");
    expect(nextAction("delete", all)).toBe("comment");
    expect(nextAction("comment", all, -1)).toBe("delete");
  });
});

describe("commit", () => {
  it("needs text for plain comments but not for areas or deletions", () => {
    expect(commit(draft([cell("a")]), "comment", "  ", "c1")).toBeNull();
    expect(commit(draft([], "area"), "comment", "", "c1")?.comment).toBe("");
    const del = commit(draft([cell("a")]), "delete", "", "c2");
    expect(del?.action).toBe("delete");
    expect(del?.status).toBe("sent");
  });

  it("turns relabel text into the replacement", () => {
    const c = commit(draft([cell("a", "Old")]), "relabel", " New name ", "c3", 42);
    expect(c).toMatchObject({
      id: "c3",
      action: "relabel",
      replacement: "New name",
      comment: "",
      createdAt: 42,
    });
    expect(commit(draft([cell("a"), cell("b")]), "relabel", "x", "c4")).toBeNull();
  });

  it("serialises without UI state", () => {
    const c = commit(draft([cell("a")]), "comment", "bigger", "c5");
    if (!c) throw new Error("expected a comment");
    const payload = toPayload(c);
    expect(payload).not.toHaveProperty("status");
    expect(payload).not.toHaveProperty("createdAt");
    expect(payload).not.toHaveProperty("pageId");
    expect(payload).toMatchObject({ id: "c5", kind: "cells", page: 1, comment: "bigger" });
  });
});

describe("labels", () => {
  it("names cells by label, falling back to their id", () => {
    expect(cellName(cell("a", "API\nGateway"))).toBe("API Gateway");
    expect(cellName(cell("e1", "", "edge"))).toBe("connector e1");
    expect(cellName(cell("x"))).toBe("#x");
    expect(cellName(cell("x", "y".repeat(50)))).toHaveLength(32);
  });

  it("summarises targets", () => {
    const three = draft([cell("a", "A"), cell("b", "B"), cell("c", "C")]);
    expect(describeTarget(three)).toBe("A, B +1");
    expect(describeTarget(draft([cell("a")], "area"))).toBe("Area · 1 cell");
    expect(describeTarget(draft([], "general"))).toBe("Message");
  });
});

it("only advances statuses", () => {
  expect(advance("sent", "delivered")).toBe("delivered");
  expect(advance("resolved", "delivered")).toBe("resolved");
});
