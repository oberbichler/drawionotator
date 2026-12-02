import { describe, expect, it } from "vitest";
import { DRAW_TOOLS, dragRect, lineEnd, styleFor } from "./tools";

const tool = (id: string) => {
  const t = DRAW_TOOLS.find((x) => x.id === id);
  if (!t) throw new Error(id);
  return t;
};

describe("drawing tools", () => {
  it("applies the style defaults that fit the tool", () => {
    const d = { strokeColor: "#ff0000", fillColor: "#dae8fc", strokeWidth: "3", rounded: "1" };
    expect(styleFor(tool("ellipse"), d)).toBe(
      "ellipse;whiteSpace=wrap;html=1;strokeColor=#ff0000;fillColor=#dae8fc;strokeWidth=3;",
    );
    expect(styleFor(tool("rect"), d)).toContain("rounded=1;");
    const arrow = styleFor(tool("arrow"), d);
    expect(arrow).toContain("strokeColor=#ff0000");
    expect(arrow).not.toContain("fillColor");
    expect(styleFor(tool("text"), d)).not.toContain("strokeColor");
    expect(styleFor(tool("rect"), { dashed: null })).not.toContain("dashed");
  });

  it("spans rectangles and squares in any direction", () => {
    expect(dragRect(10, 10, 0, 30, false)).toEqual([0, 10, 10, 20]);
    expect(dragRect(10, 10, 0, 30, true)).toEqual([-10, 10, 20, 20]);
  });

  it("snaps lines to 45°", () => {
    const [x, y] = lineEnd(0, 0, 100, 10, true);
    expect(Math.round(x)).toBe(Math.round(Math.hypot(100, 10)));
    expect(Math.round(y)).toBe(0);
    expect(lineEnd(0, 0, 100, 10, false)).toEqual([100, 10]);
  });

  it("has unique ids and shortcuts", () => {
    const keys = DRAW_TOOLS.flatMap((t) => (t.key ? [t.key] : []));
    expect(new Set(keys).size).toBe(keys.length);
    expect(new Set(DRAW_TOOLS.map((t) => t.id)).size).toBe(DRAW_TOOLS.length);
  });
});
