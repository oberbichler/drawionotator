import { describe, expect, it } from "vitest";
import { formatStyle, hasFlag, parseStyle, toHexColor, waypointIndex, withStyle } from "./style";

describe("styles", () => {
  it("round-trips styles with a leading shape name", () => {
    const s = parseStyle("ellipse;whiteSpace=wrap;fillColor=#fff;");
    expect(s.get("ellipse")).toBe("");
    expect(s.get("fillColor")).toBe("#fff");
    expect(formatStyle(s)).toBe("ellipse;whiteSpace=wrap;fillColor=#fff;");
  });

  it("sets and removes keys in place", () => {
    expect(withStyle("rounded=0;html=1;", "rounded", "1")).toBe("rounded=1;html=1;");
    expect(withStyle("rounded=0;html=1;", "rounded", null)).toBe("html=1;");
    expect(withStyle(null, "shadow", "1")).toBe("shadow=1;");
  });

  it("reads font flags and colours", () => {
    expect(hasFlag("5", 4)).toBe(true);
    expect(hasFlag("5", 2)).toBe(false);
    expect(toHexColor("#ABC")).toBe("#aabbcc");
    expect(toHexColor("none")).toBeNull();
    expect(toHexColor("white")).toBe("#ffffff");
  });

  it("recognises connector styles", () => {
    expect(waypointIndex(parseStyle("endArrow=classic;"))).toBe(0);
    expect(waypointIndex(parseStyle("edgeStyle=orthogonalEdgeStyle;"))).toBe(1);
    expect(waypointIndex(parseStyle("edgeStyle=orthogonalEdgeStyle;curved=1;"))).toBe(5);
    expect(waypointIndex(parseStyle("edgeStyle=elbowEdgeStyle;elbow=vertical;"))).toBe(3);
  });
});
