// @vitest-environment jsdom
import { expect, it } from "vitest";
import { escapeAttr, prettyXml, randomId } from "./xml";

it("writes one element per line and keeps newlines in attributes", () => {
  const doc = new DOMParser().parseFromString(
    '<mxfile><diagram name="P"><mxGraphModel><root><mxCell id="0"/><mxCell id="a" value="x&#xa;&lt;b&gt;" parent="0"><mxGeometry as="geometry"/></mxCell></root></mxGraphModel></diagram><diagram name="Z">  abc==  </diagram></mxfile>',
    "application/xml",
  );
  const out = prettyXml(doc.documentElement);
  expect(out).toBe(
    [
      "<mxfile>",
      '  <diagram name="P">',
      "    <mxGraphModel>",
      "      <root>",
      '        <mxCell id="0" />',
      '        <mxCell id="a" value="x&#xa;&lt;b&gt;" parent="0">',
      '          <mxGeometry as="geometry" />',
      "        </mxCell>",
      "      </root>",
      "    </mxGraphModel>",
      "  </diagram>",
      '  <diagram name="Z">abc==</diagram>',
      "</mxfile>",
    ].join("\n"),
  );
  const again = new DOMParser().parseFromString(out, "application/xml");
  expect(again.querySelector('[id="a"]')?.getAttribute("value")).toBe("x\n<b>");
});

it("escapes attribute values", () => {
  expect(escapeAttr('a "b" & c\td')).toBe("a &quot;b&quot; &amp; c&#x9;d");
});

it("makes ids", () => {
  expect(randomId()).toMatch(/^[\w-]{20}$/);
});
