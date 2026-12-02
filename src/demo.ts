/**
 * Browser-only stand-in for the Rust backend (`npm run dev` opened in a normal
 * browser): shows `examples/architecture.drawio` and answers comments with a
 * scripted agent, so the UI can be developed and tested without Tauri.
 */
import { backend, type DocStatus, dispatchLocal, type ServerStatus } from "./backend";
import type { FeedbackPayload } from "./lib/comments";

const params = new URLSearchParams(location.search);
/** `?demo=platform` shows examples/platform.drawio. */
const PATH = `/examples/${(params.get("demo") ?? "architecture").replace(/[^\w-]/g, "")}.drawio`;
/** `?agent=…` names the (scripted) agent in the status chip. */
const AGENT = params.get("agent") ?? "Demo agent";

/** What a scripted agent does with comments (used by scripts/record-demo.mjs). */
type DemoAgent = (
  items: FeedbackPayload[],
) => { edit?: (xml: string) => string; message: string; highlight?: string[]; delay?: number } | undefined;

export async function startDemo(): Promise<void> {
  let xml = await (await fetch(PATH)).text();
  let version = 1;
  const doc: DocStatus = {
    id: 1,
    path: `/demo${PATH}`,
    error: null,
    version: 1,
    listeners: 1,
    agents: [AGENT],
    pending: 0,
    currentPage: 1,
    pages: ["Overview", "Checkout flow"],
    compressed: false,
  };
  const status = (): ServerStatus => ({ port: 0, serverError: null, documents: [doc] });
  // the demo recording reads the file like an agent would
  (window as unknown as { demoXml: () => string }).demoXml = () => xml;
  // UI tests: the agent writes the file
  (window as unknown as { demoAgentEdit: (f: (xml: string) => string) => void }).demoAgentEdit = (f) => {
    xml = f(xml);
    version += 1;
    dispatchLocal("diagram-changed", { doc: 1, path: doc.path ?? "", version });
  };
  Object.assign(backend, {
    appInfo: async () => ({
      version: "demo",
      executable: "/Applications/drawionotator.app/Contents/MacOS/drawionotator",
    }),
    getStatus: async () => status(),
    readDiagram: async () => ({ xml, version }),
    saveDiagram: async (_doc: number, next: string, base: number, changed: string[], force: boolean) => {
      // UI tests: window.demoFailSaves = n makes the next n saves fail
      const w = window as unknown as { demoFailSaves?: number };
      if (w.demoFailSaves) {
        w.demoFailSaves -= 1;
        throw new Error("disk full");
      }
      if (base !== version && !force) throw new Error("conflict: the file was changed on disk");
      xml = next;
      version += 1;
      (window as unknown as { saved: { xml: string; changed: string[] }[] }).saved ??= [];
      (window as unknown as { saved: { xml: string; changed: string[] }[] }).saved.push({ xml, changed });
      return version;
    },
    openDocument: async () => 1,
    closeDocument: async () => {},
    revealDocument: async (_doc: number, how: "folder" | "app") => {
      (window as unknown as { revealed: string[] }).revealed ??= [];
      (window as unknown as { revealed: string[] }).revealed.push(how);
    },
    setView: async (_doc: number, page: number) => {
      doc.currentPage = page;
    },
    submitFeedback: async (_doc: number, items: FeedbackPayload[]) => {
      (window as unknown as { lastFeedback: FeedbackPayload[] }).lastFeedback = items;
      const ids = items.map((i) => i.id);
      window.setTimeout(() => dispatchLocal("feedback-delivered", { doc: 1, ids }), 600);
      // a scripted agent (the demo recording sets one) edits the file like a real one would
      const scripted = (window as unknown as { demoAgent?: DemoAgent }).demoAgent?.(items);
      window.setTimeout(() => {
        if (scripted?.edit) {
          xml = scripted.edit(xml);
          version += 1;
          dispatchLocal("diagram-changed", { doc: 1, path: doc.path ?? "", version });
        }
        const cells = items.flatMap((i) => i.cells.map((c) => c.id));
        window.setTimeout(
          () =>
            dispatchLocal("agent-message", {
              doc: 1,
              message: scripted?.message ?? `Done: handled ${ids.join(", ")}.`,
              resolved: ids,
              highlight: scripted?.highlight ?? cells,
            }),
          scripted?.edit ? 400 : 0,
        );
      }, scripted?.delay ?? 2200);
    },
  });
}
