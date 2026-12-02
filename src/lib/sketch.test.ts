import { describe, expect, it } from "vitest";
import {
  cellAt,
  densify,
  describeShapes,
  extendShape,
  insidePolygon,
  isAccidental,
  isClosed,
  type Point,
  type Shape,
  type SketchCell,
  segmentDistance,
  shapePath,
  sketchBounds,
  textShape,
} from "./sketch";

const circle = (cx: number, cy: number, r: number, n = 24): Point[] =>
  Array.from({ length: n + 1 }, (_, i) => [
    cx + r * Math.cos((i / n) * 2 * Math.PI),
    cy + r * Math.sin((i / n) * 2 * Math.PI),
  ]);

const cells: SketchCell[] = [
  { id: "box", name: 'box "Cluster"', bounds: [0, 0, 400, 300] },
  { id: "api", name: 'api "API"', bounds: [40, 40, 120, 60] },
  { id: "db", name: 'db "DB"', bounds: [240, 40, 120, 60] },
  {
    id: "e1",
    name: "e1",
    bounds: [160, 70, 80, 0],
    points: [
      [160, 70],
      [240, 70],
    ],
  },
];

describe("drawing", () => {
  it("adds pen points only when the pointer moved far enough", () => {
    const pen: Shape = { type: "pen", points: [[0, 0]] };
    extendShape(pen, [0.5, 0], 1);
    extendShape(pen, [2, 0], 1);
    expect(pen.points).toEqual([
      [0, 0],
      [2, 0],
    ]);
  });

  it("moves the end of arrows and rectangles", () => {
    const arrow: Shape = { type: "arrow", points: [[0, 0]] };
    extendShape(arrow, [5, 5]);
    extendShape(arrow, [9, 3]);
    expect(arrow.points).toEqual([
      [0, 0],
      [9, 3],
    ]);
  });

  it("drops clicks that drew nothing, measured on screen", () => {
    const tiny: Shape = {
      type: "rect",
      points: [
        [0, 0],
        [1, 1],
      ],
    };
    expect(isAccidental(tiny, 1)).toBe(true);
    expect(isAccidental(tiny, 8)).toBe(false); // zoomed in, the same shape is big
    expect(isAccidental({ type: "text", points: [], label: " " }, 1)).toBe(true);
  });

  it("recognises loops", () => {
    expect(isClosed({ type: "pen", points: circle(50, 50, 40) })).toBe(true);
    expect(isClosed({ type: "pen", points: circle(50, 50, 40).slice(0, 12) })).toBe(false);
  });

  it("draws paths for every shape", () => {
    expect(
      shapePath({
        type: "rect",
        points: [
          [1, 2],
          [3, 4],
        ],
      }),
    ).toBe("M1 2H3V4H1Z");
    expect(
      shapePath({
        type: "arrow",
        points: [
          [0, 0],
          [100, 0],
        ],
      }),
    ).toMatch(/^M0 0L100 0M.+L100 0L/);
    expect(
      shapePath({
        type: "pen",
        points: [
          [0, 0],
          [5, 5],
          [10, 0],
        ],
      }),
    ).toMatch(/^M0 0Q5 5 7\.5 2\.5L10 0$/);
    expect(shapePath({ type: "text", points: [[0, 0]], label: "x" })).toBe("");
  });

  it("pads the screenshot area around all shapes", () => {
    const shapes: Shape[] = [
      {
        type: "rect",
        points: [
          [10, 10],
          [20, 20],
        ],
      },
      textShape([100, 50], "note", 40),
    ];
    const [x, y, w, h] = sketchBounds(shapes, 10);
    expect([x, y]).toEqual([0, 0]);
    expect(x + w).toBe(150);
    expect(y + h).toBeGreaterThan(60);
  });
});

describe("geometry", () => {
  it("measures distances to segments", () => {
    expect(segmentDistance([5, 3], [0, 0], [10, 0])).toBe(3);
    expect(segmentDistance([-4, 3], [0, 0], [10, 0])).toBe(5);
    expect(segmentDistance([1, 1], [0, 0], [0, 0])).toBeCloseTo(Math.SQRT2);
  });

  it("adds points along long segments", () => {
    const pts = densify(
      [
        [0, 0],
        [10, 0],
      ],
      3,
    );
    expect(pts).toHaveLength(5);
    expect(pts.at(-1)).toEqual([10, 0]);
  });

  it("tests points against polygons", () => {
    const square: Point[] = [
      [0, 0],
      [10, 0],
      [10, 10],
      [0, 10],
    ];
    expect(insidePolygon([5, 5], square)).toBe(true);
    expect(insidePolygon([15, 5], square)).toBe(false);
  });

  it("finds the innermost cell; on a connector's line, the connector", () => {
    expect(cellAt(cells, [100, 70], 4)?.id).toBe("api");
    expect(cellAt(cells, [200, 72], 4)?.id).toBe("e1");
    expect(cellAt(cells, [200, 200], 4)?.id).toBe("box");
    expect(cellAt(cells, [900, 900], 4)).toBeNull();
  });
});

describe("description for the agent", () => {
  it("names the cells at both ends of an arrow", () => {
    const { shapes, ids } = describeShapes(
      [
        {
          type: "arrow",
          points: [
            [100, 70],
            [300, 70],
          ],
        },
      ],
      cells,
      4,
    );
    expect(shapes[0]).toMatchObject({
      type: "arrow",
      from: [100, 70],
      to: [300, 70],
      fromCell: 'api "API"',
      toCell: 'db "DB"',
    });
    expect(ids).toEqual(["api", "db"]);
  });

  it("names what a loop encircles, not the container around it", () => {
    const { shapes, ids } = describeShapes([{ type: "pen", points: circle(100, 70, 75) }], cells, 4);
    expect(shapes[0]?.closed).toBe(true);
    expect(shapes[0]?.cells).toEqual(['api "API"']);
    expect(ids).toEqual(["api"]);
  });

  it("names what an open stroke crosses", () => {
    const stroke: Shape = {
      type: "pen",
      points: [
        [60, 110],
        [100, 120],
        [200, 72],
        [300, 90],
      ],
    };
    const { shapes } = describeShapes([stroke], cells, 4);
    expect(shapes[0]?.cells).toEqual(['api "API"', 'db "DB"', "e1"]);
  });

  it("names what a rectangle encloses, or the shape it was drawn inside", () => {
    const around = describeShapes(
      [
        {
          type: "rect",
          points: [
            [30, 30],
            [380, 110],
          ],
        },
      ],
      cells,
      4,
    );
    expect(around.shapes[0]?.cells).toEqual(['api "API"', 'db "DB"', "e1"]);
    const inside = describeShapes(
      [
        {
          type: "rect",
          points: [
            [50, 50],
            [100, 60],
          ],
        },
      ],
      cells,
      4,
    );
    expect(inside.shapes[0]?.cells).toEqual(['api "API"']);
    const empty = describeShapes(
      [
        {
          type: "rect",
          points: [
            [500, 500],
            [600, 600],
          ],
        },
      ],
      cells,
      4,
    );
    expect(empty.shapes[0]?.cells).toEqual([]);
  });

  it("keeps typed notes as they are", () => {
    const { shapes, ids } = describeShapes([textShape([10, 10], "cache?", 50)], cells, 4);
    expect(shapes[0]).toMatchObject({ type: "text", label: "cache?" });
    expect(ids).toEqual([]);
  });
});
