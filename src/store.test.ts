import { describe, expect, it } from "vitest";
import type { Comment } from "./lib/comments";
import { addComment, addMessage, applyStatus, markComments, nextCommentId, setActive, state } from "./store";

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

const comment = (id: string): Comment => ({
  id,
  kind: "general",
  page: 0,
  pageName: null,
  pageId: null,
  action: "comment",
  replacement: null,
  cells: [],
  comment: "x",
  rect: null,
  image: null,
  preview: null,
  status: "sent",
  createdAt: 0,
});

describe("store", () => {
  it("follows the server's tabs and keeps the active one valid", () => {
    applyStatus({ port: 0, serverError: null, documents: [status(1), status(2)] });
    expect([...state.docs.keys()]).toEqual([1, 2]);
    expect(state.active).toBe(1);
    setActive(2);
    applyStatus({ port: 0, serverError: null, documents: [status(1)] });
    expect([...state.docs.keys()]).toEqual([1]);
    expect(state.active).toBe(1);
    setActive(99);
    expect(state.active).toBe(1);
  });

  it("keeps comments when the status is refreshed", () => {
    applyStatus({ port: 0, serverError: null, documents: [status(1)] });
    addComment(1, comment("c1"));
    applyStatus({ port: 0, serverError: null, documents: [{ ...status(1), listeners: 1 }] });
    expect(state.docs.get(1)?.comments).toHaveLength(1);
    expect(state.docs.get(1)?.status.listeners).toBe(1);
  });

  it("moves comments forward only and resolves them with agent messages", () => {
    applyStatus({ port: 0, serverError: null, documents: [status(3)] });
    addComment(3, comment("c7"));
    markComments(3, ["c7"], "delivered");
    addMessage(3, { message: "done", resolved: ["c7"], highlight: [], createdAt: 1 });
    markComments(3, ["c7"], "delivered");
    expect(state.docs.get(3)?.comments[0]?.status).toBe("resolved");
    expect(state.docs.get(3)?.messages).toHaveLength(1);
  });

  it("hands out unique comment ids", () => {
    const ids = new Set(Array.from({ length: 50 }, nextCommentId));
    expect(ids.size).toBe(50);
  });
});
