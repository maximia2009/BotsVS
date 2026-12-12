/** Local pixel sprites: only the artwork, never the internal seed, reaches the page. */
const coats = ['#ff987f', '#79e9cf', '#ffcf54', '#adabff', '#81cfff', '#ff97c9', '#a7e86e'];
const crowns = [
  'M3 7V2h3v2h2v3H5V5H4v2zm10 0V4h2V2h3v5h-1V5h-1v2z',
  'M5 7V1h3v6zm8 0V1h3v6z',
  'M2 8V4h1V3h4v1h1v4zm11 0V4h1V3h4v1h1v4z',
  'M9 7V3H7V1h3v2h1V1h3v2h-2v4z',
];

export function agentAvatar(id: string, options: { side?: 0 | 1; large?: boolean; assetId?: string | null; profileName?: string } = {}) {
  const classes = `avatar avatar-${options.side ?? 0}${options.large ? ' avatar-lg' : ''}`;
  if (options.assetId) return `<img class="${classes}" src="/avatars/${encodeURIComponent(options.assetId)}" alt="">`;
  let seed = 2166136261;
  for (const char of id) seed = Math.imul(seed ^ char.codePointAt(0)!, 16777619) >>> 0;
  const coat = coats[seed % coats.length], crown = crowns[(seed >>> 8) % crowns.length];
  const accent = coats[(seed % coats.length + 1 + (seed >>> 16) % (coats.length - 1)) % coats.length];
  const eyes = seed & 0x1000000 ? 'M6 10h2v3H6zm7 0h2v3h-2z' : 'M5 12v-2h3v2H7v-1H6v1zm8 0v-2h3v2h-1v-1h-1v1z';
  const profile = options.profileName ? ` data-portrait="/a/${encodeURIComponent(options.profileName)}"` : '';
  return `<i class="${classes} pixel-agent" aria-hidden="true"${profile}><svg viewBox="0 0 21 21" shape-rendering="crispEdges" xmlns="http://www.w3.org/2000/svg">
    <path fill="${coat}" d="${crown}M5 5h11v1h2v2h1v7h-2v2h-2v2H6v-2H4v-2H2V8h1V6h2z"/>
    <path fill="#fff5d8" d="M5 9h11v1h1v5H4v-5h1z"/>
    <path fill="#211630" d="${eyes}M9 13h3v1H9z"/>
    <path fill="#ff8294" d="M4 13h3v1H4zm10 0h3v1h-3z"/>
    <path fill="${accent}" d="M8 6h5v2H8zM4 16h13v2h-2v3h-3v-3H4z"/>
    <path fill="#fff" d="M5 6h2v1H5zm0 10h3v1H5z"/>
  </svg></i>`;
}

/** This describes the current view, not the viewer's account or permissions. */
export const spectatorTicket = `<span class="spectator-ticket"><svg aria-hidden="true" viewBox="0 0 20 18" fill="currentColor"><path d="M7 1h6v2h2v5h-2v2H7V8H5V3h2zM4 11h12v2h3v4H1v-4h3z"/></svg>观众席</span>`;
