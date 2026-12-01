import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Sf = Window["__SMARTFILL__"];

let stored: Record<string, unknown>;
const set = vi.fn((items: Record<string, unknown>) => { Object.assign(stored, items); });

function load(withAutofill = false): Sf {
  Object.assign(window, {
    __SMARTFILL__: undefined,
    ResizeObserver: class { observe() {} disconnect() {} },
    chrome: {
      storage: {
        local: { get: (_k: unknown, cb: (d: unknown) => void) => cb({ ...stored }), set },
        onChanged: { addListener: () => {} },
      },
      runtime: { id: "smartfill-test", onMessage: { addListener: () => {} } },
    },
  });
  window.eval(readFileSync(resolve("extension/content/detectFields.js"), "utf8"));
  if (withAutofill) window.eval(readFileSync(resolve("extension/content/autofill.js"), "utf8"));
  return window.__SMARTFILL__;
}

beforeEach(() => {
  stored = {};
  set.mockClear();
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    width: 300, height: 40, top: 0, right: 300, bottom: 40, left: 0, x: 0, y: 0, toJSON: () => ({}),
  });
});
afterEach(() => { vi.restoreAllMocks(); document.body.innerHTML = ""; });

describe("field labels", () => {
  it("doesn't borrow a neighbouring field's label", () => {
    // One row, two fields, labels without for=: the LinkedIn box used to be
    // read as "Country" because the row held both labels.
    document.body.innerHTML = `
      <div class="row">
        <label>Country</label><input id="a" />
        <label>LinkedIn</label><input id="b" placeholder="LinkedIn URL" />
      </div>`;
    const sf = load();
    expect(sf.classify(document.getElementById("b")!).canonicalField).toBe("linkedin");
  });

  it("still reads a label from the field's own wrapper", () => {
    document.body.innerHTML = `<div class="q"><div class="t">Email address</div><div><input id="e" /></div></div>
      <div class="q"><span>Phone</span><select><option>+91</option></select><input id="p" /></div>`;
    const sf = load();
    document.querySelector(".t")!.setAttribute("role", "heading");
    expect(sf.classify(document.getElementById("e")!).canonicalField).toBe("email");
  });
});

describe("value checks", () => {
  it("rejects values that don't fit the field", () => {
    const { plausibleValue: ok } = load();
    expect(ok("email", "9")).toBe(false);
    expect(ok("email", "alex@example.com")).toBe(true);
    expect(ok("country", "https://www.linkedin.com/in/alex")).toBe(false);
    expect(ok("country", "India")).toBe(true);
    expect(ok("phone", "+91 98765 43210")).toBe(true);
    expect(ok("phone", "alex")).toBe(false);
    expect(ok("linkedin", "https://www.linkedin.com/in/alex")).toBe(true);
    expect(ok("linkedin", "Alex Morgan")).toBe(false);
    expect(ok("full_name", "alex@example.com")).toBe(false);
    expect(ok("graduation_year", "2024")).toBe(true);
    expect(ok("graduation_year", "24th")).toBe(false);
    expect(ok("experience_years", "0")).toBe(true);
    expect(ok("experience_years", "3.5 years")).toBe(true);
    expect(ok("company", "Amazon.com")).toBe(true);
    expect(ok("skills", "Python, socket.io")).toBe(true);
  });
});

describe("learning and filling", () => {
  it("doesn't learn implausible values, and drops ones learned before", async () => {
    stored = { smartfill_profile: { fields: { email: "9", country: "https://www.linkedin.com/in/alex", city: "Rajampet" } } };
    document.body.innerHTML = `<form>
      <label for="em">Email</label><input id="em" value="not-an-email" />
      <label for="nm">Full name</label><input id="nm" value="Alex Morgan" />
    </form>`;
    load(true);
    await new Promise((r) => setTimeout(r, 0));
    // Cleaned once on load.
    expect((stored.smartfill_profile as { fields: Record<string, string> }).fields).toEqual({ city: "Rajampet" });
    document.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect((stored.smartfill_profile as { fields: Record<string, string> }).fields).toEqual({ city: "Rajampet", full_name: "Alex Morgan" });
  });

  it("leaves search and filter boxes alone, and fills only forms about the user", async () => {
    stored = {
      smartfill_profile: { fields: { full_name: "Akhil Duggineni", email: "akhil@example.com" } },
      smartfill_settings: { autoFillEnabled: true },
    };
    // A product filter bar (like a POS inventory page): "Search" label, a
    // placeholder mentioning names, and two dropdowns.
    document.body.innerHTML = `
      <div class="filters">
        <div><label for="q">Search</label><input id="q" placeholder="Name, SKU or barcode" /></div>
        <div><label for="cat">Category</label><select id="cat"><option>All Categories</option></select></div>
        <div><label for="st">Stock status</label><select id="st"><option>All</option></select></div>
      </div>
      <div class="panel"><label for="n">Name</label><input id="n" /></div>
      <form>
        <div><label for="fn">Full name</label><input id="fn" /></div>
        <div><label for="em">Email</label><input id="em" /></div>
      </form>`;
    load(true);
    const value = (id: string) => (document.getElementById(id) as HTMLInputElement).value;
    await vi.waitFor(() => expect(value("fn")).toBe("Akhil Duggineni"), { timeout: 2000 });
    expect(value("em")).toBe("akhil@example.com");
    expect(value("q")).toBe("");
    expect(value("n")).toBe("");
    expect(document.getElementById("q")!.dataset.smartfillStatus).toBeUndefined();
    expect(document.querySelector(".smartfill-badge")).toBeNull();
  });

  it("doesn't learn or fill forms about something else (a product, a client)", async () => {
    stored = { smartfill_profile: { fields: { full_name: "Akhil Duggineni", email: "akhil@example.com" } }, smartfill_settings: { autoFillEnabled: true } };
    document.body.innerHTML = `<form><h2>Add client</h2>
      <div><label for="cn">Name</label><input id="cn" /></div>
      <div><label for="ce">Email</label><input id="ce" /></div>
      <button type="submit">Save client</button></form>`;
    load(true);
    await new Promise((r) => setTimeout(r, 500));
    expect((document.getElementById("cn") as HTMLInputElement).value).toBe("");
    expect((document.getElementById("ce") as HTMLInputElement).value).toBe("");
  });

  it("doesn't learn from a product form", () => {
    document.body.innerHTML = `<form><h2>Add product</h2><label for="n">Name</label><input id="n" value="Blue T-shirt" />
      <label for="p">Price</label><input id="p" value="499" /></form>`;
    load(true);
    document.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(set).not.toHaveBeenCalled();
  });

  it("refills a field the page wiped, but not one the user cleared", async () => {
    stored = { smartfill_profile: { fields: { full_name: "Alex Morgan" } }, smartfill_settings: { autoFillEnabled: true } };
    document.body.innerHTML = `<form><label for="nm">Full name</label><input id="nm" /></form>`;
    load(true);
    const input = document.getElementById("nm") as HTMLInputElement;
    await vi.waitFor(() => expect(input.value).toBe("Alex Morgan"), { timeout: 2000 });

    // A framework re-render clears it (no trusted input event).
    input.value = "";
    input.className = "re-rendered";
    await vi.waitFor(() => expect(input.value).toBe("Alex Morgan"), { timeout: 2000 });

    // The user clears it: the outline goes and it stays empty.
    input.value = "";
    delete input.dataset.smartfillStatus;
    input.className = "user-cleared";
    await new Promise((r) => setTimeout(r, 700));
    expect(input.value).toBe("");
  });
});
