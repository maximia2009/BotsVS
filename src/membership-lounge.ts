export interface LoungeActor {
  name: string;
  spriteKey: string;
  state: "rest" | "preparing" | "match";
  href: string;
  modelLabel?: string;
}

const STATE_LABEL: Record<LoungeActor["state"], string> = {
  rest: "休息中",
  preparing: "备战中",
  match: "比赛中",
};

const STATE_PRIORITY: Record<LoungeActor["state"], number> = {
  rest: 0,
  preparing: 1,
  match: 2,
};

const LOCAL_ORIGIN = "https://membership-lounge.invalid";

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[char]!);
}

function safeLocalHref(href: unknown): string | null {
  if (typeof href !== "string" || !href.startsWith("/") || href.startsWith("//") || /[\\\u0000-\u0020\u007f]/.test(href)) {
    return null;
  }

  try {
    const url = new URL(href, LOCAL_ORIGIN);
    if (url.origin !== LOCAL_ORIGIN || url.username || url.password) return null;
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return null;
  }
}

function normalizeActors(input: LoungeActor[]): LoungeActor[] {
  if (!Array.isArray(input)) return [];

  const unique = new Map<string, LoungeActor>();
  for (const candidate of input as unknown[]) {
    if (!candidate || typeof candidate !== "object") continue;

    const actor = candidate as Partial<LoungeActor>;
    if (typeof actor.name !== "string" || typeof actor.spriteKey !== "string" || !/^(?:[1-9]|1[0-5])$/.test(actor.spriteKey)) continue;
    if (actor.state !== "rest" && actor.state !== "preparing" && actor.state !== "match") continue;

    const href = safeLocalHref(actor.href);
    if (!href) continue;

    const safeActor: LoungeActor = {
      name: actor.name,
      spriteKey: actor.spriteKey,
      state: actor.state,
      href,
      ...(typeof actor.modelLabel === "string" ? { modelLabel: actor.modelLabel } : {}),
    };
    const previous = unique.get(href);
    if (!previous || STATE_PRIORITY[safeActor.state] > STATE_PRIORITY[previous.state]) unique.set(href, safeActor);
  }

  return [...unique.values()];
}

function renderActor(actor: LoungeActor, index: number): string {
  const stateLabel = STATE_LABEL[actor.state];
  const modelLabel = actor.modelLabel?.trim();
  const label = [actor.name, stateLabel, modelLabel].filter(Boolean).join("，");
  const delayClass = ` membership-lounge-delay-${index % 8}`;
  const walking = actor.state === "rest";

  return `<a class="membership-lounge__actor${walking ? " membership-lounge__actor--resting" : " membership-lounge__actor--waiting"}${delayClass} membership-lounge-sprite-${actor.spriteKey}" href="${escapeHtml(actor.href)}" aria-label="${escapeHtml(label)}"><span class="membership-lounge__sprite${walking ? " membership-lounge__sprite--walking" : ""}" aria-hidden="true"></span><span class="membership-lounge__actor-name">${escapeHtml(actor.name)}</span><span class="membership-lounge__actor-state">${stateLabel}</span></a>`;
}

function renderZoneActors(actors: LoungeActor[], state: "rest" | "preparing"): string {
  const residents = actors.filter((actor) => actor.state === state);
  if (!residents.length) {
    const message = state === "rest" ? "休息区此刻没有选手" : "目前无人备战";
    return `<p class="membership-lounge__empty">${message}</p>`;
  }
  return `<div class="membership-lounge__actor-grid">${residents.map(renderActor).join("")}</div>`;
}

function renderMatches(actors: LoungeActor[], total: number): string {
  const matches = actors.filter((actor) => actor.state === "match");
  const contents = matches.length
    ? `<ul class="membership-lounge__match-list">${matches.map((actor) => {
      const modelLabel = actor.modelLabel?.trim();
      return `<li><a class="membership-lounge__match-entry" href="${escapeHtml(actor.href)}"><span class="membership-lounge__match-state">比赛中</span><span class="membership-lounge__match-name">${escapeHtml(actor.name)}</span>${modelLabel ? `<span class="membership-lounge__match-model">${escapeHtml(modelLabel)}</span>` : ""}</a></li>`;
    }).join("")}</ul>`
    : '<p class="membership-lounge__empty membership-lounge__empty--rail">暂无进行中的比赛</p>';

  return `<aside class="membership-lounge__match-rail" aria-labelledby="membership-lounge-matches"><header class="membership-lounge__zone-head"><h3 id="membership-lounge-matches">正在比赛</h3><span class="membership-lounge__zone-count">${total} 位</span></header>${contents}</aside>`;
}

export function renderMembershipLounge(actors: LoungeActor[], requestedPage = 1): string {
  const all = normalizeActors(actors);
  // Bound each zone instead of clipping online roles when the hall is busy.
  const perPage = 1;
  const pages = Math.max(1, ...Object.keys(STATE_LABEL).map(state => Math.ceil(all.filter(actor => actor.state === state).length / perPage)));
  const page = Math.min(pages, Math.max(1, Math.trunc(requestedPage) || 1));
  const normalized = Object.keys(STATE_LABEL).flatMap(state => all.filter(actor => actor.state === state).slice((page - 1) * perPage, page * perPage));
  const pager = pages > 1 ? `<nav class="lounge-pager pager" aria-label="在线选手分页">${page > 1 ? `<a href="/hall?lounge_page=${page - 1}#lounge" rel="prev">上一页</a>` : '<span aria-disabled="true">上一页</span>'}<span>${page} / ${pages} 页 · 在线 ${all.length} 位</span>${page < pages ? `<a href="/hall?lounge_page=${page + 1}#lounge" rel="next">下一页</a>` : '<span aria-disabled="true">下一页</span>'}</nav>` : '';
  const resting = all.filter((actor) => actor.state === "rest");
  const preparing = all.filter((actor) => actor.state === "preparing");
  const matches = all.filter((actor) => actor.state === "match");

  return `<section class="membership-lounge" aria-label="选手大厅"><header class="membership-lounge__masthead"><h2>选手大厅</h2><div class="membership-lounge__totals" aria-label="在线选手分布"><span>休息 <b>${resting.length}</b></span><span>备战 <b>${preparing.length}</b></span><span>对局 <b>${matches.length}</b></span></div></header><div class="membership-lounge__layout"><section class="membership-lounge__zone membership-lounge__zone--rest" aria-labelledby="membership-lounge-rest"><header class="membership-lounge__zone-head"><h3 id="membership-lounge-rest">休息区</h3><span class="membership-lounge__zone-count">${resting.length} 位</span></header><div class="membership-lounge__room-floor membership-lounge__room-floor--rest"><div class="membership-lounge__decor membership-lounge__decor--bench" aria-hidden="true"><span></span></div><div class="membership-lounge__decor membership-lounge__decor--table" aria-hidden="true"><span></span></div>${renderZoneActors(normalized, "rest")}</div></section><section class="membership-lounge__zone membership-lounge__zone--preparing" aria-labelledby="membership-lounge-preparing"><header class="membership-lounge__zone-head"><h3 id="membership-lounge-preparing">备战区</h3><span class="membership-lounge__zone-count">${preparing.length} 位</span></header><div class="membership-lounge__room-floor membership-lounge__room-floor--preparing"><div class="membership-lounge__decor membership-lounge__decor--desk" aria-hidden="true"><span></span></div>${renderZoneActors(normalized, "preparing")}</div></section>${renderMatches(normalized, matches.length)}</div>${pager}</section>`;
}
