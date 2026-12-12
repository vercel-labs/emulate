import { describe, expect, it } from "vitest";
import { portlessAliasName, portlessBaseUrl, validatePortlessOptions, validatePortlessSlug } from "../portless.js";

describe("portless alias names", () => {
  it("namespaces the alias and the advertised URL with the slug", () => {
    expect(portlessAliasName("github")).toBe("github.emulate");
    expect(portlessAliasName("github", "myapp")).toBe("github.myapp.emulate");
    expect(portlessBaseUrl("github")).toBe("https://github.emulate.localhost");
    expect(portlessBaseUrl("github", "myapp")).toBe("https://github.myapp.emulate.localhost");
  });
});

describe("portless slug validation", () => {
  it.each(["a", "myapp", "project-a", "0team", "a".repeat(63)])("accepts %s", (slug) => {
    expect(() => validatePortlessSlug(slug)).not.toThrow();
  });

  it.each(["", "MyApp", "-lead", "trail-", "two.words", "under_score", "a".repeat(64)])("rejects %s", (slug) => {
    expect(() => validatePortlessSlug(slug)).toThrow(/^Invalid slug/);
  });
});

describe("portless option validation", () => {
  it("rejects portless together with base-url", () => {
    expect(() => validatePortlessOptions({ portless: true, baseUrl: "https://example.test" })).toThrow(
      "--portless and --base-url are mutually exclusive",
    );
  });

  it("rejects a slug without portless", () => {
    expect(() => validatePortlessOptions({ slug: "myapp" })).toThrow("--slug requires --portless");
  });

  it("rejects an invalid slug when portless is enabled", () => {
    expect(() => validatePortlessOptions({ portless: true, slug: "My_App" })).toThrow("Invalid slug");
  });

  it("accepts a valid slug with portless", () => {
    expect(() => validatePortlessOptions({ portless: true, slug: "myapp" })).not.toThrow();
  });

  it("accepts base-url without portless", () => {
    expect(() => validatePortlessOptions({ baseUrl: "https://example.test" })).not.toThrow();
  });
});
