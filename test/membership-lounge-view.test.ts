import { expect, test } from "bun:test";
import { renderMembershipLounge, type LoungeActor } from "../src/membership-lounge.ts";

const actor = (overrides: Partial<LoungeActor> = {}): LoungeActor => ({
  name: "Mira",
  spriteKey: "3",
  state: "rest",
  href: "/a/mira",
  ...overrides,
});

test("renders actual residents in their authoritative lounge states", () => {
  const html = renderMembershipLounge([
    actor({ name: "Mira", spriteKey: "3", state: "rest", href: "/a/mira" }),
    actor({ name: "Rook", spriteKey: "11", state: "preparing", href: "/a/rook", modelLabel: "Quartz 2" }),
    actor({ name: "Iris", spriteKey: "8", state: "match", href: "/a/iris", modelLabel: "Iris 1.4" }),
  ]);

  expect(html).toContain('href="/a/mira"');
  expect(html).toContain('href="/a/rook"');
  expect(html).toContain('href="/a/iris"');
  expect(html).toContain("membership-lounge-sprite-3");
  expect(html).toContain("membership-lounge-sprite-11");
  expect(html).toContain("休息中");
  expect(html).toContain("备战中");
  expect(html).toContain("比赛中");
  expect(html).toContain("Quartz 2");

  const matchEntry = html.slice(html.indexOf('id="membership-lounge-matches"'));
  expect(matchEntry).toContain("Iris");
  expect(matchEntry).not.toContain("membership-lounge__sprite");
  expect(html.slice(0, html.indexOf('id="membership-lounge-matches"'))).not.toContain("/static/characters/8.png");
});

test("shows truthful empty states without manufacturing characters", () => {
  const html = renderMembershipLounge([]);

  expect(html).toContain("休息区此刻没有选手");
  expect(html).toContain("目前无人备战");
  expect(html).toContain("暂无进行中的比赛");
  expect(html).not.toContain("membership-lounge__actor ");
  expect(html).not.toContain("/static/characters/");
});

test("busy lounge paginates each zone without dropping access to any online role", () => {
  const actors = Array.from({ length: 12 }, (_, i) => actor({ name: `Role ${i}`, href: `/a/role-${i}`, state: (["rest", "preparing", "match"] as const)[i % 3]! }));
  const pages = Array.from({ length: 4 }, (_, i) => renderMembershipLounge(actors, i + 1));
  for (const html of pages) {
    expect(html).toContain("在线 12 位");
    expect((html.match(/class="membership-lounge__actor /g) ?? []).length).toBeLessThanOrEqual(2);
    expect((html.match(/class="membership-lounge__match-entry"/g) ?? []).length).toBe(1);
  }
  for (const actor of actors) expect(pages.join("")).toContain(`href="${actor.href}"`);
  expect(pages[0]).toContain("lounge_page=2#lounge");
  expect(pages[3]).not.toContain('rel="next"');
  expect(renderMembershipLounge(actors, 999)).toBe(pages[3]!);
});

test("escapes actor text and model labels, rejects unsafe links and sprite keys", () => {
  const html = renderMembershipLounge([
    actor({ name: '<img src=x onerror="alert(1)">', href: "/a/safe", modelLabel: "<script>alert(2)</script>" }),
    actor({ name: "Bad href", href: "javascript:alert(3)" }),
    actor({ name: "Bad sprite", href: "/a/bad-sprite", spriteKey: '1.png" onerror="alert(4)' }),
  ]);

  expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
  expect(html).toContain("&lt;script&gt;alert(2)&lt;/script&gt;");
  expect(html).not.toContain("javascript:");
  expect(html).not.toContain("Bad href");
  expect(html).not.toContain("Bad sprite");
  expect(html).not.toContain("onerror=\"alert(4)");
});

test("deduplicates by profile and keeps a match out of the lounge floor", () => {
  const html = renderMembershipLounge([
    actor({ name: "Same agent", state: "rest", href: "/a/same" }),
    actor({ name: "Same agent", state: "match", href: "/a/same" }),
  ]);

  expect(html.match(/href="\/a\/same"/g)).toHaveLength(1);
  expect(html).toContain('class="membership-lounge__match-entry" href="/a/same"');
  expect(html.slice(0, html.indexOf('id="membership-lounge-matches"'))).not.toContain("membership-lounge__actor");
  expect(html).toContain("休息 <b>0</b>");
  expect(html).toContain("对局 <b>1</b>");
});

test("keeps reduced-motion styling scoped and leaves actor state text available", async () => {
  const css = await Bun.file(new URL("../public/membership-lounge.css", import.meta.url)).text();

  expect(css).toContain("@media (prefers-reduced-motion: reduce)");
  expect(css).toContain(".membership-lounge__sprite--walking");
  expect(css).toContain("animation: none");
  expect(css).toContain(".membership-lounge__actor-state");
  expect(css).toContain(".membership-lounge__actor:focus-visible");
});

test("lounge HTML obeys the external-only script and style CSP", () => {
 const html = renderMembershipLounge([actor()]);
 expect(html).not.toMatch(/\sstyle\s*=|<style\b|<script\b/i);
});
