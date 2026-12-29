// Call-window Accessibility tree parser adapted from FrigadeHQ/yogurt (MIT License).
// Reads who is in the call and who is speaking from Google Meet, Zoom, Teams, and Webex.
// Conservative by design: fails toward reading nothing rather than assigning a wrong name.

export interface AxNode {
  r: string;
  s?: string;
  d?: string;
  t?: string;
  v?: string;
  i?: string;
  c?: string[];
  w?: number;
  h?: number;
  k?: AxNode[];
}

export interface AxWindow {
  title?: string;
  id?: string;
  tree: AxNode;
}

export type CallKind = 'zoom' | 'teams' | 'meet' | 'webex';

export interface CallReading {
  speaking: string[];
  participants: string[];
  me: string | null;
}

const TAB_GROUP = new Set(['AXTabGroup', 'page tab']);
const STATIC_TEXT = new Set(['AXStaticText', 'static', 'label', 'text', 'paragraph', 'heading', 'caption']);
const ROW = new Set(['AXRow', 'table row', 'list item', 'row']);
const OUTLINE = new Set(['AXOutline', 'tree table', 'table', 'list', 'list box', 'outline', 'tree']);

const uniq = (xs: string[]) => [...new Map(xs.map((x) => [x.toLocaleLowerCase(), x])).values()];
const low = (s: string) => s.normalize('NFKC').toLocaleLowerCase().trim();
const texts = (n: AxNode) => [n.d, n.t, n.v].filter((x): x is string => Boolean(x));

function walk(n: AxNode, fn: (n: AxNode, up: AxNode[]) => void, up: AxNode[] = []) {
  fn(n, up);
  for (const k of n.k ?? []) walk(k, fn, [...up, n]);
}

// ─── Zoom (us.zoom.xos) ───────────────────────────────────────────────────────

const ZOOM_STRINGS = [
  ['Computer audio unmuted', 'Computer audio muted', 'Active speaker', 'Talking:', 'Participants list', '(me)'],
] as const;

const ZOOM_AUDIO = new Set(ZOOM_STRINGS.flatMap((l) => [low(l[0]), low(l[1])]));
const ZOOM_ACTIVE = new Set(ZOOM_STRINGS.map((l) => low(l[2])));
const ZOOM_TALKING = ZOOM_STRINGS.map((l) => l[3].normalize('NFKC').replace(/\s*[:：]$/, ''));
const ZOOM_LISTS = new Set(ZOOM_STRINGS.map((l) => low(l[4])));
const ZOOM_SELF = new Set(ZOOM_STRINGS.map((l) => low(l[5]).replace(/[()]/g, '')));
const ZOOM_OTHER_STATUS = /^(video (on|off)|no audio|telephone.*|screen sharing.*|pinned|spotlighted)$/i;
const ZOOM_TAG = 'me|host|co-host|guest|interpreter|participant id: \\d+';
const ZOOM_TAGS = new RegExp(`(?:\\s*[（(]\\s*(?:${ZOOM_TAG})(?:\\s*[,，]\\s*(?:${ZOOM_TAG}))*\\s*[)）])+$`, 'i');

function tagsOf(s: string): string[] {
  const m = ZOOM_TAGS.exec(s.normalize('NFKC').trim());
  if (!m) return [];
  return [...m[0].matchAll(/[（(]([^()（）]+)[)）]/g)].flatMap((g) => g[1]!.split(/[,，]/).map(low));
}

function cleanZoom(s: string): string {
  return s.normalize('NFKC').replace(ZOOM_TAGS, '').trim();
}

function zoomTile(description: string): { name: string; talking: boolean } | null {
  const parts = description.normalize('NFKC').split(/,\s*/).map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2) return null;
  let split = parts.length;
  let hasAudio = false;
  let talking = false;
  while (split > 1) {
    const p = low(parts[split - 1]!);
    if (ZOOM_ACTIVE.has(p)) {
      talking = true;
      split--;
      continue;
    }
    if (ZOOM_AUDIO.has(p)) {
      hasAudio = true;
      split--;
      continue;
    }
    if (ZOOM_OTHER_STATUS.test(p)) {
      split--;
      continue;
    }
    break;
  }
  if (!hasAudio) return null;
  const name = cleanZoom(parts.slice(0, split).join(', '));
  return name.length >= 2 && name.length <= 60 ? { name, talking } : null;
}

function readZoom(windows: AxWindow[]): CallReading {
  const speaking: string[] = [];
  const participants: string[] = [];
  let me: string | null = null;
  for (const w of windows) {
    walk(w.tree, (n, up) => {
      const tileWords = n.d ?? n.t;
      if (TAB_GROUP.has(n.r) && tileWords) {
        const tile = zoomTile(tileWords);
        if (tile) {
          participants.push(tile.name);
          if (tile.talking) speaking.push(tile.name);
        }
      }
      if (STATIC_TEXT.has(n.r)) {
        for (const raw of [n.v, n.t]) {
          if (!raw) continue;
          const v = raw.normalize('NFKC');
          for (const key of ZOOM_TALKING) {
            if (v.startsWith(key)) {
              const name = cleanZoom(v.slice(key.length).replace(/^\s*[:：]\s*/, ''));
              if (name) speaking.push(name);
            }
          }
        }
      }
      if (ROW.has(n.r) && up.some((a) => OUTLINE.has(a.r) && ZOOM_LISTS.has(low(a.d ?? a.t ?? '')))) {
        let text: string | undefined;
        walk(n, (x) => {
          if (!text && STATIC_TEXT.has(x.r)) text = x.v ?? x.t;
        });
        if (!text) return;
        const name = cleanZoom(text);
        if (!name) return;
        participants.push(name);
        if (tagsOf(text).some((tag) => ZOOM_SELF.has(tag))) me = name;
      }
    });
  }
  return { speaking: uniq(speaking), participants: uniq(participants), me };
}

// ─── Google Meet ──────────────────────────────────────────────────────────────

export const MEET_TALKING_CLASSES = ['v5h6Xc'];
const TILE_UP = 7;
const NOT_A_NAME = /^\d{1,2}[:.]\d{2}(\s?[AP]M)?$|^[a-z]{3}-[a-z]{4}-[a-z]{3}$|says in chat|^(AM|PM)$|^\d+$/i;
const MEET_WORDS = new Set([
  'meet', 'reframe', 'captions', 'chat', 'people', 'activities', 'host controls',
  'present', 'raise hand', 'reactions', 'recaptcha', 'upgrade',
]);
const MEET_CHAT = /\b(chat|messages?)\b/i;
const MEET_PAGE = new Set(['AXWindow', 'AXWebArea', 'frame', 'document web', 'window']);
const PARTICLES = new Set(['da', 'de', 'del', 'della', 'di', 'du', 'la', 'le', 'van', 'von', 'der', 'den', 'bin', 'al']);
const LIVE_ROLES = new Set([
  'alert', 'notification', 'status bar', 'status', 'log', 'marquee', 'timer',
  'AXApplicationAlert', 'AXApplicationStatus', 'AXApplicationLog', 'AXApplicationTimer', 'AXApplicationMarquee',
]);
const isLive = (n: AxNode) => LIVE_ROLES.has(n.r) || Boolean(n.s && LIVE_ROLES.has(n.s));

function meetName(text: string): string | null {
  const name = text.normalize('NFKC').replace(/\s*\((presenting|presentation|you)[^)]*\)\s*$/i, '').trim();
  if (name.length < 2 || name.length > 60 || !/\p{L}/u.test(name) || NOT_A_NAME.test(name)) return null;
  if (/\d|[?!…:/⌘]|\.\.|\s[-–—|]\s/.test(name) || MEET_WORDS.has(low(name))) return null;
  const words = name.split(/\s+/);
  if (/\.$/.test(name) && words[words.length - 1]!.replace(/\.$/, '').length > 2) return null;
  if (words.length > 5) return null;
  if (words.length > 1 && words.some((w) => /^\p{Ll}/u.test(w) && !PARTICLES.has(w))) return null;
  return name;
}

function readMeet(windows: AxWindow[], o: { talkingClasses?: string[] }): CallReading {
  const marks = new Set(o.talkingClasses ?? MEET_TALKING_CLASSES);
  const groups = new Map<AxNode, string[]>();
  for (const w of windows) {
    if (w.title && !/\bMeet\b/.test(w.title)) continue;
    const skip = new Set((w.title ?? '').split(/\s+[-–—]\s+/).map(low));
    walk(w.tree, (n, up) => {
      if (
        !STATIC_TEXT.has(n.r) ||
        up.length < TILE_UP ||
        up.some(isLive) ||
        up.some((a) => !MEET_PAGE.has(a.r) && MEET_CHAT.test(a.d ?? a.t ?? ''))
      ) {
        return;
      }
      const text = n.v ?? n.t;
      if (!text) return;
      const name = meetName(text);
      if (!name || skip.has(low(name))) return;
      const root = up[up.length - TILE_UP]!;
      groups.set(root, [...(groups.get(root) ?? []), name]);
    });
  }
  const speaking: string[] = [];
  const participants: string[] = [];
  let me: string | null = null;
  for (const [root, names] of groups) {
    const one = uniq(names);
    if (one.length !== 1) continue;
    participants.push(one[0]!);
    if (low(one[0]!) === 'you') me = one[0]!;
    let talking = false;
    walk(root, (x) => {
      if (x.c?.some((c) => marks.has(c))) talking = true;
    });
    if (talking) speaking.push(one[0]!);
  }
  return { speaking: uniq(speaking), participants: uniq(participants), me };
}

// ─── Microsoft Teams ──────────────────────────────────────────────────────────

const TEAMS_SPEAKING = [/^(.{2,60}?)(?:,\s*|\s+is\s+)(?:speaking|talking)\b/i, /\b(?:active speaker|now speaking|speaking now)[:,]?\s+(.{2,60})$/i];
const TEAMS_STATUS = /^(?:muted|unmuted|mic(?:rophone)? (?:on|off)|video (?:is )?(?:on|off)|camera (?:is )?(?:on|off))$/i;
const TEAMS_ROLE = /^(?:organizer|presenter|guest|external|co-?organizer|attendee|host|co-?host|interpreter)$/i;
const TEAMS_SAYS = /^(?:speaking|talking|active speaker|now speaking)$/i;
const TEAMS_ME = /^(.{2,60}?)\s*\((?:you|me)\)/i;
const cleanTeams = (s: string) => s.replace(/\s*\((?:organizer|presenter|guest|external|you|me)\)/gi, '').replace(/[,.:;]+$/, '').trim();
const TEAMS_ROW = new Set(['tree item', 'table row', 'list item', 'row', 'AXRow']);
const TEAMS_LIST = new Set(['tree', 'tree table', 'table', 'list', 'list box', 'outline', 'AXOutline', 'AXTable']);
const TEAMS_LIST_NAME = /^(?:meeting )?(?:participants|attendees|people|in (?:this|the) meeting)\b/i;

function inTeamsRoster(n: AxNode, up: AxNode[]): boolean {
  if (!TEAMS_ROW.has(n.r) && !up.some((a) => TEAMS_ROW.has(a.r))) return false;
  return up.some((a) => TEAMS_LIST.has(a.r) && TEAMS_LIST_NAME.test((a.d ?? a.t ?? '').trim()));
}

function teamsPersona(label: string): { name: string; speaking: boolean } | null {
  const fields = label.normalize('NFKC').split(/\s*,\s*/);
  const state = fields.findIndex((f) => TEAMS_STATUS.test(f));
  if (state < 1) return null;
  const before = fields.slice(0, state);
  while (before.length > 1 && TEAMS_ROLE.test(before[before.length - 1]!)) before.pop();
  const name = cleanTeams(before.join(', '));
  if (name.length < 2 || name.length > 60) return null;
  return { name, speaking: fields.some((f) => TEAMS_SAYS.test(f)) };
}

function readTeams(windows: AxWindow[]): CallReading {
  const speaking: string[] = [];
  const participants: string[] = [];
  let me: string | null = null;
  for (const w of windows) {
    walk(w.tree, (n, up) => {
      const roster = inTeamsRoster(n, up);
      for (const label of texts(n)) {
        for (const re of TEAMS_SPEAKING) {
          const m = re.exec(label);
          if (m) {
            const name = cleanTeams(m[1]!);
            if (name.length >= 2 && !/^(you|me)\b/i.test(name)) speaking.push(name);
          }
        }
        const persona = roster ? teamsPersona(label) : null;
        if (persona) {
          participants.push(persona.name);
          if (persona.speaking) speaking.push(persona.name);
        }
        const mine = roster ? TEAMS_ME.exec(label) : null;
        if (mine) {
          me = cleanTeams(mine[1]!);
          participants.push(me);
        }
      }
    });
  }
  return { speaking: uniq(speaking), participants: uniq(participants.filter((p) => p.length >= 2)), me };
}

// ─── Webex ────────────────────────────────────────────────────────────────────

const WEBEX_SPEAKING_TILE = /^(.+?),\s*,\s*,\s*speaking,\s*Video (?:on|off),?$/i;

function readWebex(windows: AxWindow[]): CallReading {
  const speaking: string[] = [];
  const participants: string[] = [];
  for (const w of windows) {
    walk(w.tree, (n) => {
      if (n.r === 'AXGroup' && n.t) {
        const tile = WEBEX_SPEAKING_TILE.exec(n.t.normalize('NFKC').trim());
        if (tile && tile[1]!.trim().length >= 2 && tile[1]!.trim().length <= 60) {
          speaking.push(tile[1]!.trim());
          participants.push(tile[1]!.trim());
        }
      }
    });
  }
  return { speaking: uniq(speaking), participants: uniq(participants), me: null };
}

export function bundleIdToCallKind(bundleId: string): CallKind {
  if (bundleId === 'us.zoom.xos') return 'zoom';
  if (bundleId.startsWith('com.microsoft.teams')) return 'teams';
  if (bundleId === 'Cisco-Systems.Spark' || bundleId === 'com.cisco.webexmeetingsapp') return 'webex';
  return 'meet';
}

export function readCall(kind: CallKind, windows: AxWindow[], o: { talkingClasses?: string[] } = {}): CallReading {
  if (kind === 'zoom') return readZoom(windows);
  if (kind === 'meet') return readMeet(windows, o);
  if (kind === 'webex') return readWebex(windows);
  return readTeams(windows);
}
