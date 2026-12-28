import { describe, expect, it } from "vitest";
import { ALL_PAGES, savesAdClicks, tagManagerSetup, type TagManager } from "./gtm.js";

const C = "accounts/1/containers/2";
const tm = (tags: any[], triggers: any[] = []): TagManager => ({ call: async (_m, path) =>
  path.endsWith("/workspaces") ? { workspace: [{ workspaceId: "1", name: "Default Workspace", path: `${C}/workspaces/1` }] }
    : path.endsWith("/tags") ? { tag: tags } : path.endsWith("/triggers") ? { trigger: triggers } : path.endsWith("/versions:live") ? { containerVersionId: "1" } : {} });
const conv = { tagId: "1", name: "Lead", type: "awct", firingTriggerId: ["9"] };
const google = (on: string, extra = {}) => ({ tagId: "2", name: "Google tag", type: "googtag", firingTriggerId: [on], ...extra });
const missing = async (tags: any[], triggers: any[] = []) =>
  (await tagManagerSetup(tm(tags, triggers), C)).issues.some((i) => i.problem.includes("no Conversion Linker"));

describe("the Conversion Linker warning", () => {
  it("stays quiet when a Google tag, a destination or a linker covers every page", async () => {
    expect(await missing([conv, google(ALL_PAGES)])).toBe(false);
    expect(await missing([conv, google("2147479573")])).toBe(false);  // Initialization - All Pages
    expect(await missing([conv, google("5")], [{ triggerId: "5", name: "Every page", type: "pageview" }])).toBe(false);
    expect(await missing([conv, { ...google(ALL_PAGES), type: "dest_aw" }])).toBe(false);
    expect(await missing([conv, { tagId: "3", name: "CL", type: "gclidw", firingTriggerId: [ALL_PAGES] }])).toBe(false);
  });
  it("warns when nothing does", async () => {
    expect(await missing([conv])).toBe(true);
    expect(await missing([conv, google(ALL_PAGES, { paused: true })])).toBe(true);
    expect(await missing([conv, google("6")], [{ triggerId: "6", name: "Home", type: "pageview", filter: [{ type: "equals", parameter: [] }] }])).toBe(true);
    expect(savesAdClicks([{ type: "gaawe", firingTriggerId: [ALL_PAGES] }], [])).toBe(false);  // a GA4 event isn't a Google tag
  });
});
