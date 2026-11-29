import { afterEach, describe, expect, it } from "vitest";
import { homePage, plansPage, docsPage } from "./pages.js";
import { setAgency75 } from "./plans.js";

// Agency 75 (plans.ts): listed on the public pages only while it's sold (STRIPE_AGENCY75_PRICE_ID, server.ts setAgency75).
describe("Agency 75 on the public pages", () => {
  afterEach(() => setAgency75(false));
  const html = (p: unknown) => JSON.stringify(p);

  it("isn't mentioned until it's sold", () => {
    for (const p of [homePage("https://camberstack.io"), plansPage("https://camberstack.io"), docsPage("https://camberstack.io")])
      expect(html(p)).not.toContain("Agency 75");
  });

  it("is on the pricing section, the plans page, the docs table and the structured data once sold", () => {
    setAgency75(true);
    const home = html(homePage("https://camberstack.io"));
    expect(home).toContain("/account?upgrade=agency75");
    expect(home).toContain("$99/month for 75");
    expect(home).toMatch(/"name\\?":\\?"Agency 75\\?"/);
    expect(html(plansPage("https://camberstack.io"))).toContain("Agency 75 · $99/month");
    expect(html(docsPage("https://camberstack.io"))).toContain("Agency 75, $99/month");
  });
});
