import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { transformWithOxc } from 'vite';
import { CoopSession } from '../../src/net/session';
import { LoopbackPair } from '../../src/net/transport';
import { beginCombat, newCoopRun, takeRelic } from '../../src/engine/run';
import { runFingerprint } from '../../src/net/hash';
import type { RunState } from '../../src/engine/types';
import EVENT_RAW from '../../src/ui/screens/event.ts?raw';

/*
 * 倒下的人在事件結果頁停一下就自動往下走（使用者 2026-12-30）。
 *
 * 原本要他自己按「繼續」：沒按的話，同伴走進下一格拿了秘寶（開箱、買東西、睡覺也一樣）會先套進他這台，
 * 他晚一步才走進那一格，走格子的對帳對不上、兩台退回上一次的地圖；同伴走兩格的話第二張地圖票還會不見。
 * 現在有兩道：①停到讀得完就自己走 ②同伴先走了（選好下一格、按了「開打」）就當場跟上，中間不留空檔。
 */
const EV = EVENT_RAW.replace(/\r\n/g, '\n');
/** 從 `head` 切到縮排 `indent` 的收尾大括號 */
function cut(head: string, indent = ''): string {
  const i = EV.indexOf(head);
  expect(i, `找不到 ${head}`).toBeGreaterThanOrEqual(0);
  return EV.slice(i, EV.indexOf(`\n${indent}}\n`, i) + indent.length + 2);
}

/** 投票處理的第一件事：要不要跟上同伴 */
const FOLLOW = /coop\.onPick\(\(kind\) => \{\n(?:\s*\/\/[^\n]*\n)+\s*(if \(kind === 'map' && iDown[^\n]+)/.exec(EV)?.[1] ?? '找不到';

/** 把結果頁那幾行原封不動切出來跑 */
async function page(iDown: boolean, fightOf: object | null = null) {
  const calls: string[] = [];
  const src = `${cut('export function resultStayMs(').replace('export ', '')}
    let stayTimer = 0;
    ${cut('  function stayThenGo(', '  ')}
    const follow = (kind: string): void => { ${FOLLOW} };
    return { resultStayMs, stayThenGo, follow };`;
  const js = (await transformWithOxc(src, 'down-result.ts')).code;
  const fns = new Function('iDown', 'fightOf', 'app', 'coop', 'window', js)(
    iDown, fightOf,
    { backToMap: () => { calls.push('回地圖'); } },
    { replay: () => { calls.push('當場補票'); } },
    { setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms) },
  ) as { resultStayMs: (s: string) => number; stayThenGo: (s: string, go: () => void) => void; follow: (k: string) => void };
  return { ...fns, calls };
}

describe('結果頁：倒下的人停一下就自動往下走', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('停多久照字數：一個字 90 毫秒，最短 3 秒、最長 10 秒', async () => {
    const { resultStayMs } = await page(true);
    expect(resultStayMs('')).toBe(3000);
    expect(resultStayMs('喵'.repeat(65))).toBe(5850);
    expect(resultStayMs('喵'.repeat(200))).toBe(10_000);
  });

  it('時間到才走，而且只走一次', async () => {
    const { stayThenGo } = await page(true);
    const go = vi.fn();
    stayThenGo('喵'.repeat(50), go);
    vi.advanceTimersByTime(4499);
    expect(go).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(go).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60_000);
    expect(go).toHaveBeenCalledTimes(1);
  });

  it('站著的人不會被自動帶走', async () => {
    const { stayThenGo, follow, calls } = await page(false);
    const go = vi.fn();
    stayThenGo('喵', go);
    vi.advanceTimersByTime(60_000);
    expect(go).not.toHaveBeenCalled();
    follow('map');   // 同伴先投了地圖票，我還在看結果：票先存著
    expect(calls).toEqual([]);
  });

  it('同伴選好下一格：先回地圖、再當場補票；別種票不動、要開打的不跟', async () => {
    const down = await page(true);
    down.follow('evcard');
    expect(down.calls).toEqual([]);
    down.follow('map');
    expect(down.calls).toEqual(['回地圖', '當場補票']);
    const fight = await page(true, {});
    fight.follow('map');
    expect(fight.calls, '同伴打完那一場才會投地圖票：我還沒進去打，跟著走就整場跳過').toEqual([]);
  });

  it('接線：「繼續」「開打」兩種結果頁都會停一下就走，還在等同伴挑的不算；離開就撤掉', () => {
    const finish = EV.slice(EV.indexOf('  const finish = ('), EV.indexOf('  function takeLearn('));
    expect(finish).toContain('if (!waitingPicks.waiting) stayThenGo(resultText, () => app.backToMap());');
    const fight = EV.slice(EV.indexOf('    const f = outcome.fight;'), EV.indexOf('  function take(index: number): void {'));
    expect(fight).toMatch(/onclick: go \}, t\('開打'\)\)[^\n]*\n\s*stayThenGo\(resultText, go\);\n\s*if \(iDown\) coop\?\.onMateIn\(go\);/);
    expect(EV).toContain("app.disposers.push(() => { left = true; window.clearTimeout(stayTimer); if (resolving) app.stage.classList.remove('fight-pending'); });");
  });
});

/** 兩台真的會話：主機倒下、停在事件結果頁；同伴一個人往前走 */
function twoSeats(follow: '當場' | '下一拍' | '不跟') {
  const a = newCoopRun('down-result', 1, 'ninja', 'feifei');
  const b = newCoopRun('down-result', 1, 'ninja', 'feifei');
  for (const r of [a, b]) { r.players[0]!.down = true; r.players[0]!.hp = 0; }
  const link = new LoopbackPair();
  const bad: string[] = [];
  const host = new CoopSession(link.a, { isHost: true, seat: 0, onDesync: (w) => bad.push(w) });
  const guest = new CoopSession(link.b, { isHost: false, seat: 1, onDesync: (w) => bad.push(w) });
  host.useRun(a); guest.useRun(b);
  /** 走進一格：跟 `enterNode` 一樣先換到那一格再對帳 */
  const walk = (s: CoopSession, run: RunState, to: string): void => { run.trail.push(to); s.syncRun(run, to); };
  const map = (s: CoopSession, run: RunState) => (kind: string): void => {
    if (kind !== 'map') return;
    const to = s.picks('map', 2)[1]!;
    s.clearPicks('map');
    walk(s, run, to);
  };
  host.clearScreenHooks('event');
  host.onPick((kind) => {                       // 結果頁
    if (kind !== 'map' || follow === '不跟') return;
    host.clearScreenHooks('map');
    host.onPick(map(host, a));                  // 回到地圖
    if (follow === '當場') host.replay();
  });
  const partner = (to: string): void => { guest.clearScreenHooks('map'); guest.onPick(map(guest, b)); guest.pick('map', to); };
  const press = (): void => { host.clearScreenHooks('map'); host.onPick(map(host, a)); };   // 倒下的人自己按「繼續」
  return { a, b, host, guest, bad, partner, press };
}
const RELIC = 'tuna_can';

describe('兩台：倒下的人還在看結果，同伴已經走進下一格拿東西', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('當場跟上：同伴拿的東西套在同一格，兩台一樣，走兩格也跟得上', () => {
    const { a, b, guest, bad, partner } = twoSeats('當場');
    partner('n1');
    expect(guest.submitRun({ t: 'relic', seat: 1, id: RELIC })).toBe(true);
    vi.runAllTimers();
    expect(bad).toEqual([]);
    expect(runFingerprint(a)).toBe(runFingerprint(b));
    expect(a.trail).toEqual(b.trail);
  });

  it('反例：等下一拍才跟，同伴的東西先到，走進那一格就對不上', () => {
    const { guest, bad, partner } = twoSeats('下一拍');
    partner('n1');
    guest.submitRun({ t: 'relic', seat: 1, id: RELIC });
    vi.runAllTimers();
    expect(bad.length).toBeGreaterThan(0);
  });

  it('反例：原本的做法（不跟、等他自己按「繼續」）也對不上；同伴走兩格，第二張票不見了', () => {
    const one = twoSeats('不跟');
    one.partner('n1');
    one.guest.submitRun({ t: 'relic', seat: 1, id: RELIC });
    one.press();
    vi.runAllTimers();
    expect(one.bad.length).toBeGreaterThan(0);

    const two = twoSeats('不跟');
    two.partner('n1');
    two.partner('n2');
    two.press();
    vi.runAllTimers();
    expect(two.b.trail).toEqual(['n1', 'n2']);
    expect(two.a.trail, '倒下的那台只走得到第一格').toEqual(['n1']);
  });

  it('要開打的那一頁：同伴一進場就叫我（先掛先等、晚掛當場叫），我進去了、換頁了就不再叫', () => {
    const { a, b, guest, host } = twoSeats('不跟');
    const go = vi.fn();
    host.onMateIn(go);
    expect(go).not.toHaveBeenCalled();
    guest.attach(beginCombat(b, 'rats2'));      // 同伴按了「開打」
    expect(go).toHaveBeenCalledTimes(1);
    host.onMateIn(go);                          // 結果圖慢到，晚一步才掛
    expect(go).toHaveBeenCalledTimes(2);
    host.attach(beginCombat(a, 'rats2'));       // 我也進去了
    host.onMateIn(go);
    expect(go).toHaveBeenCalledTimes(2);
    host.clearScreenHooks('map');
    guest.attach(null);
    guest.attach(beginCombat(b, 'rats2'));
    expect(go, '換頁就拆掉了').toHaveBeenCalledTimes(2);
  });

  it('布置沒寫錯：那件秘寶真的拿得到', () => {
    expect(takeRelic(newCoopRun('down-result', 1, 'ninja', 'feifei'), RELIC, 1)).toBe(true);
  });
});
