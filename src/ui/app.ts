import { victoryLinesFor, coopBossLines, dialogue, firstMeetLine, pick, planPick, setCoopStory, storyFor, type DialogueLine } from '../content/dialogue';
import { playSlides, slidesReady, type Slide } from './slides';
import { actClearSlides, endingSlides, hellTopSceneSlides, prologueSlides, topSceneSlides } from './storyslides';
import { playVideo, type VideoName } from './video';
import { coopArtReady, follow, warmBlessing, warmEncounter, warmEventArt, warmQmarkArt, type Progress } from './preload';
import { MAP_GATE_MS, gateProgress, progressBar, runProgress, warmRun } from './netload';
import { guessNetSpeed } from './netspeed';
import { heroVoice, prefetch } from './voicegate';
import { anyBlessingPending, rollBlessings } from '../engine/blessing';
import { loadEventScreen } from './event-loader';
import { withCoopText } from './coop-text-loader';
import { QMARK_BANNER, ambushEvent, loadQmarkText, playQmarkReveal, qmarkHeroText, qmarkText } from './qmark';
import { potionById } from '../content/potions';
import { relicById } from '../content/relics';
import { resolvePendingAfterFight, runMods, type RunGain } from '../engine/run';
import { encounterById, encounterSkin, enemyById, enemyNameFor, ensureHell, isHellLoaded } from '../content/enemies';
import { difficultyMods } from '../content/difficulty';
import { hasBossDoor } from './screenbg';
import type { CoopSession } from '../net/session';
import { clearRejoin } from '../net/rejoin';
import { nodeById } from '../engine/map';
import { ACTS, beginCombat, chooseNode, currentNode, finishCombat, makeMerchants, makeShops, newRun as engineNewRun } from '../engine/run';
import { clearSave, encountersKnown, loadDefeats, loadRun, recordBest, recordDefeat, saveRun } from '../engine/save';
import type { VictoryCtx } from '../content/victory-echoes';
import type { CombatState, MapNode, RunState } from '../engine/types';
import { type BgmName, setBgm } from './bgm';
import { cardFaceUrls, computeScale, decodeAll, heroSpriteUrls, localHero, monsterPhaseKey, monsterUrl, setLocalHero, setLocalPartnerHero } from './assets';
import { play, setSfxHero } from './audio';
import type { Hero } from '../engine/hero';
import { notice, playDialogue, toast, bubbleOverUnit, heroSpeaker } from './dialogue';
import { speechBubbleAt } from './enemylayout';
import { clear, el, ENTER_MS, keepLoops } from './dom';
import { retireLeavingScreen, swapScreen } from './screenswap';
import { closeScreenModals, closeStoryOverlays, overlayRoot, setOverlayRoot } from './overlay';
import { hideTooltip } from './tooltip';
import { relayout } from './layouthooks';
import { me } from '../engine/runplayer';
import { listJoin, t as i18nT, term } from '../i18n';
import { enemyName, potionName, relicName } from '../i18n/names';
import { noteJoin, speakerDisplay } from '../i18n/speech';

export type ScreenName = 'title' | 'heroselect' | 'map' | 'combat' | 'reward' | 'event' | 'shop' | 'rest' | 'chest' | 'bossdoor' | 'actclear' | 'result' | 'lobby' | 'debug' | 'blessing';

/*
 * 劇情段落（序章、過關、塔頂門外、結局、落敗）退回純對白時**一律照字面播**（2026-09-23 稽核 低-5）。
 * 這幾段是各角色自己的劇本（`storyFor`），說話者寫的就是本人：封封塔頂那段「球球：封封，別傷到師父喵！」是球球在講。
 * 原本傳 `hasCoopScene(…)`，單人時是 false，圖清單沒載到、退回 `playDialogue` 時名牌與頭像換成本機這一位，
 * 變成「封封：封封，別傷到師父！」。要換口氣的只有寫死「球球」的共用關主台詞，那批不走這幾條。
 */
const STORY_LITERAL = true;
/** 走進事件格時，事件畫面那一塊最多等多久（2026-09-23 推前審查 低-1，見 `enterEvent`） */
const EVENT_SCREEN_WAIT_MS = 10_000;
/** 開打前等這場魔物與手牌最多多久（2026-09-30 慢網路修正：1.5 → 3 秒，主角姿勢不再算在裡面，見 `startFight`） */
const ENCOUNTER_WAIT_MS = 3000;
/** 開打前等戰鬥畫面程式最多多久（2026-09-30：原本沒有上限；到了照樣換過去，由「正在準備戰鬥畫面」載入畫面接手） */
const COMBAT_CODE_WAIT_MS = 8000;
type Renderer = (app: App, root: HTMLElement, props: unknown) => void;

const screens = new Map<ScreenName, Renderer>();
export function registerScreen(name: ScreenName, render: Renderer): void { screens.set(name, render); }


/**
 * 開頭影片照角色挑（`public/video/<檔名>.mp4`）；沒列的角色直接進幻燈片。
 * 2026-09-29 使用者裁定：球球、菲菲的開頭動畫影片移除（檔案已刪、對照表清空），四位都直接進序章幻燈片。
 * 結尾影片（球球單人通關）不動。
 */
const OPENING_CLIP: Partial<Record<Hero, VideoName>> = {};

export class App {
  run: RunState | null = null;
  cs: CombatState | null = null;
  /** 外框：固定 1280×720，整個等比縮放去貼合視窗 */
  stage: HTMLElement;
  /** 換畫面時要一起拆掉的東西（例如戰鬥畫面掛在 window 上的鍵盤監聽器） */
  disposers: Array<() => void> = [];
  /**
   * 連線用的會話（單機是 null）。
   *
   * **掛在 app 而不是傳給每個畫面**：整局裡會換好幾次畫面（地圖→戰鬥→獎勵→地圖），
   * 每換一次都重新傳一份很容易漏掉一個，而漏掉的那個畫面就會靜靜變成單機——
   * 自己動了、對面不知道，等到下一次對帳才發現分岔。
   */
  coop: CoopSession | null = null;
  /** 我是第幾位（單機永遠 0） */
  seat = 0;
  /**
   * 現在這一局是除錯模式「跳進畫面」開的**臨時局**（2026-09-14 夜間稽核 高-1）。
   *
   * 跳進貓窩／紙箱／罐頭鋪之後照畫面按「打盹」「繼續」「離開」，那三個畫面收尾都走 `backToMap()`，
   * 而它第一件事是 `save()`——臨時局（種子 `debug`、0F、難度 1）就把玩家真正的續玩存檔蓋掉了。
   * 探針實測：23F 的菲菲存檔讀回來變成 0F 的 debug 局。存檔只有一格，沒有備份。
   *
   * 有這個旗標時：不存檔、`backToMap()` 改成回除錯頁、Esc 也回除錯頁。
   * Esc 監聽掛在 App 上只掛一次、每次看旗標——原本掛在 window 上等按 Esc 才自己拆，
   * 走別的路離開就永遠留著，之後玩真正的一局按 Esc 關圖鑑會被踢回除錯畫面。
   */
  sandbox = false;
  /**
   * 畫面層：畫面渲染函式拿到的 root 就是它。安靜重畫是就地清空；淡入換場會**換成新的一層**，
   * 舊的那層墊在底下淡出後拔掉（M-2，見 screenswap.ts）——要問「某個節點還在不在現在的畫面上」請用
   * `app.screen.contains(node)`，別用 `isConnected`（淡出那 220 毫秒裡舊節點還連在文件上）
   */
  screen: HTMLElement;
  /** 疊層：吐槽、對白、名詞提示、牌組視窗住這裡，換畫面時不會被清掉 */
  overlay: HTMLElement;
  /**
   * 這一次 `show()` 只是同一個畫面因為同伴投票而重畫（`quiet`、畫面名沒變、不是從載入畫面接手）。
   * 畫面拿它決定對白框、戰利品列要不要再播進場動畫（`sceneView` 的 `calm`；畫面抖動稽核 2026-09-24 第 4 項）
   */
  redraw = false;
  /** 這個畫面第一次進場的時間：無限循環的動畫一律從這一刻起算，重畫之後才接得上（見 dom.ts 的 `keepLoops`） */
  loopT0 = 0;
  /** 這個畫面第一次**畫完**的時間（`performance.now()`）：進場沒滿 `ENTER_MS` 的安靜重畫照新畫面算（見 `show`） */
  shownAt = 0;

  constructor(root: HTMLElement) {
    this.screen = el('div', { id: 'screen' });
    this.overlay = el('div', { id: 'overlay' });
    this.stage = el('div', { id: 'stage' }, this.screen, this.overlay);
    root.append(this.stage);
    setOverlayRoot(this.overlay);
    // 手機直立時的提示（舞台是橫的 16:9，直著看只剩一條），放在舞台外面、不隨舞台縮放
    const hint = el('div', { id: 'rotate-hint' }, el('div', { class: 'rotate-card' }, el('div', { class: 'rotate-icon' }, '📱↻'), el('div', {}, i18nT('請把手機橫過來玩')), el('small', {}, i18nT('這款遊戲是橫向畫面'))));
    root.append(hint);
    // 偵測是什麼裝置（粗指標＝觸控）跟現在直的還是橫的，寫在 <html> 上給樣式表用；
    // 縮放一律「等比貼合視窗」，手機用 visualViewport 才算得到扣掉網址列後的真實高度
    const fit = (): void => {
      const vv = window.visualViewport;
      const w = vv?.width ?? window.innerWidth, h = vv?.height ?? window.innerHeight;
      const coarse = window.matchMedia?.('(pointer: coarse)').matches ?? false;
      const shortSide = Math.min(window.screen.width, window.screen.height);
      const device = coarse ? (shortSide < 600 ? 'phone' : 'tablet') : 'desktop';
      const html = document.documentElement;
      const was = `${html.dataset['device']}|${html.dataset['orient']}`;
      html.dataset['device'] = device;
      html.dataset['orient'] = h > w ? 'portrait' : 'landscape';
      this.stage.style.transform = `scale(${computeScale(w, h)})`;
      // 方向或裝置變了（手機直拿轉橫拿）：手機橫拿專用的樣式才剛套上，先前量的退讓要重量（見 layouthooks.ts）
      if (was !== `${device}|${html.dataset['orient']}`) relayout();
    };
    window.addEventListener('resize', fit);
    window.visualViewport?.addEventListener('resize', fit);
    window.addEventListener('orientationchange', () => window.setTimeout(fit, 80));
    fit();
    // 除錯模式的臨時局按 Esc 回除錯頁（見 `sandbox`）。只掛這一次、看旗標，不會殘留到正式的一局
    // 疊層開著（牌組、移除牌、對白）時先讓 Esc 關疊層：直接換畫面的話疊層留在除錯頁上、畫面還被鎖住（夜間審查 低-7）
    window.addEventListener('keydown', (ev) => {
      if (this.sandbox && ev.key === 'Escape' && !this.overlay.querySelector('.modal-overlay, .dialogue-overlay')) this.exitSandbox();
    });
  }

  /** 從除錯模式的臨時局回到除錯頁：臨時局整個丟掉，不存、不留 */
  exitSandbox(): void {
    this.sandbox = false;
    this.run = null;
    this.cs = null;
    this.show('debug');
  }

  /**
   * 換畫面。**只清畫面層**：疊層留著，所以戰鬥畫面每動一次就重畫也不會把吐槽掃掉、
   * 播到一半的對白也不會被拔走（拔走的話它的 onDone 永遠不會叫，流程會靜靜卡死）。
   */
  /** 這個畫面配哪首曲子。戰鬥另外處理（要分一般戰／關主戰，見 startFight） */
  private bgmFor(name: ScreenName): BgmName | null {
    const act = this.run?.act ?? 1;
    const actTrack = (['act1', 'act2', 'act3'] as const)[Math.min(3, Math.max(1, act)) - 1]!;
    switch (name) {
      // 結算分輸贏：贏放通關曲、輸放陣亡曲——原本共用休閒曲，剛死掉卻放輕鬆的曲子，調性不對
      case 'result': return this.run?.status === 'won' ? 'ending' : this.run?.status === 'lost' ? 'defeat' : 'leisure';
      case 'title': return 'title';
      case 'map': case 'event': case 'chest': case 'bossdoor': case 'actclear': case 'reward': case 'blessing': return actTrack;
      case 'shop': return 'shop';
      case 'rest': return 'rest';
      default: return null;   // combat 在 startFight 裡自己設
    }
  }

  show(name: ScreenName, props: unknown = {}, opts: { quiet?: boolean } = {}): void {
    const r = screens.get(name);
    if (!r) throw new Error(`畫面尚未登記：${name}`);
    // 只算換到**別的**畫面：連線大廳會因同伴進出安靜重畫自己，那不算玩家離開
    if (this.stage.dataset['screen'] !== name) this.navSeq++;
    const track = this.bgmFor(name);
    if (track) setBgm(track);
    hideTooltip();   // 提示框的錨點就要被清掉了，不先關掉會變成孤兒黏在畫面上
    // 換到**別的**畫面就把牌組、挑牌、秘寶清單那幾個視窗收掉（連線時同伴一推進，視窗會留在新畫面上、底下被鎖住）；
    // 同一個畫面只是重畫就不收（戰利品頁那個不能取消的升級視窗要留著，見 overlay.ts 的 `closeWithScreen`）
    if (this.stage.dataset['screen'] !== name) closeScreenModals();
    // 連線的畫面級回呼也要一起斷：不斷的話新畫面會叫到上一格留下來的處理函式
    //（見 `CoopSession.clearScreenHooks`）。新畫面自己會在下面的 `r(...)` 裡重新掛
    this.coop?.clearScreenHooks(name);
    for (const d of this.disposers.splice(0)) d();
    // 同一個畫面的安靜重畫：循環動畫沿用第一次進場的起點、進場動畫不再播（見 `redraw`、`loopT0`）。
    // 從「正在準備畫面……」接手的那一次（lazy-screen.ts 也走 quiet）是第一次畫出真正的內容，照新畫面算
    // 剛進場 300 毫秒內的安靜重畫也照新畫面算：連線時晚一步進來的人，第一次畫完下一拍就被同伴那票的重畫蓋掉，
    // 不然他的對白框、戰利品列一次都沒滑進來過（程式碼稽核 2026-09-24 低-1）。從上一次畫完算，不含畫的時間（推前稽核 低-3）
    this.redraw = !!opts.quiet && this.stage.dataset['screen'] === name && !this.screen.querySelector('.screen-loading, .screen-load-error')
      && performance.now() - this.shownAt > ENTER_MS;
    const fresh = !this.redraw;   // 畫的途中可能又叫一次 show（沒有局面就回標題），`this.redraw` 會被改掉，先記下來
    if (fresh) this.loopT0 = Number(document.timeline?.currentTime ?? 0);
    // 要淡入、而且上一個畫面還在：舊畫面層墊到底下、換一個新的畫面層（M-2，見 screenswap.ts）；
    // 安靜重畫（同一頁只因同伴投票而重畫）照舊就地清掉。
    // 整片不透明的劇情層（幻燈片、過場影片、過關走路）蓋著時，玩家看的是那一層、不是底下的舊畫面：
    // 不淡入也不墊，新畫面直接畫好，由那一層自己淡出（不然那一層一收，先露出早就不在的舊畫面）
    const covered = !!this.stage.querySelector('.slide-overlay, .cine-overlay, .actwalk-overlay:not(.out), .net-gate');
    const fade = !opts.quiet && !covered && typeof this.screen.animate === 'function';
    const leaving = fade && this.screen.firstChild ? this.screen : null;
    if (leaving) this.screen = swapScreen(this.stage, leaving);
    else clear(this.screen);
    this.stage.dataset['screen'] = name;
    // 也標上關數：同一個畫面在不同關換底圖時（貓窩的蒲團位置各關不同），樣式表用它換版面
    this.stage.dataset['act'] = String(this.run?.act ?? 1);
    /*
     * 再標上**這一局玩的是誰**（2026-09-14）。
     *
     * 貓窩畫面裡角色坐哪是按關數寫死的 CSS，而**兩隻的立繪大小不一樣**：
     * 球球的蜷縮是小小一團，菲菲整個大一圈。同一個座標，他剛好坐進籃子、
     * 她會滿出來坐到地板上（使用者 2026-09-14 實機看到「她位置完全不對」）。
     * 有了這個屬性，樣式表就能只調她那一條，不動到本來就對的球球。
     */
    this.stage.dataset['hero'] = this.run ? (me(this.run, this.seat).hero ?? 'ninja') : 'ninja';
    const partner = ['title', 'heroselect', 'lobby', 'debug'].includes(name)
      ? undefined : this.run?.players.find((_, i) => i !== this.seat);
    setLocalPartnerHero(partner ? (partner.hero ?? 'ninja') : undefined);
    const screen = this.screen;
    r(this, screen, props);
    if (this.screen === screen) {
      keepLoops(screen, this.loopT0);
      if (fresh) this.shownAt = performance.now();
    }
    // 換畫面淡一下。用 animate() 不用 CSS 類別：元素本身永遠是最終樣子，
    // 動畫被節流或中斷也不會卡在半透明。戰鬥中的重畫不走這裡（那是直接改 screen 的內容），
    // 所以出一張牌不會整個畫面閃一次。
    // `quiet`：同一頁只因為同伴投了一票而重畫（連線版的獎勵、事件、地圖），不再淡入一次——
    // 不然每投一票整頁閃一下（使用者 2026-09-15：「每次選完牌另一個玩家畫面都會閃一下」）
    // 畫面渲染途中自己又換了畫面（例如沒有局面就回標題）：那一次已經接手淡入與退場層，這裡不再動
    if (fade && this.screen === screen) {
      if (leaving) {
        const anim = screen.animate([{ opacity: 0, transform: 'scale(.988)' }, { opacity: 1, transform: 'none' }],
          { duration: 220, easing: 'ease-out' });
        retireLeavingScreen(leaving, anim);
      } else {
        // 底下沒有舊畫面（開頁第一個畫面）：整個舞台從頁面的深色底淡入。只淡畫面層的話，
        // 透出來的是舞台的米白底色——開頁那一下同樣閃白（M-2 同型）。只動不透明度：舞台的縮放寫在行內 transform
        this.stage.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 220, easing: 'ease-out' });
      }
    }
  }

  /**
   * 接手一局、坐這個座位：「本機這一位是誰」那四件事一起設（2026-09-23 health H-3）。
   *
   * - 立繪：對白、過關轉場那些單人畫面靠它知道要畫誰（`assets.ts` 的 `setLocalHero`）
   * - 貓叫：受傷、勝利那類照角色換檔（`audio.ts` 的 `setSfxHero`）
   * - 劇情情境：混搭時個人主線要換幾句（`syncStory`）
   * - 補圖：這一局角色專屬的圖開場沒載，現在補（總稽核 F 中-1；連線時同伴的立繪戰鬥裡也看得到）
   *
   * 新的一局、續玩、連線開局三個入口原本各抄一份，連線那份就漏過聲音（推前審查 高-1：只設了圖沒設聲）。
   * 以後加入口（觀戰、重新連線）一律叫這一支。
   */
  adoptRun(run: RunState, seat: number): void {
    this.run = run;
    this.seat = seat;
    const hero = me(run, seat).hero;
    setLocalHero(hero);
    setSfxHero(hero);
    this.syncStory(run);
    // 先插隊要「最低可玩完成度」（地圖圖、音效、戰鬥與配音程式），再接原本那批（`preloadHeroArt`：這一位的圖、這一關其餘的魔物與底圖；
    // 2026-09-29 開場分批收成這一處）。見 netload.ts（2026-09-30 慢網路修正）
    warmRun(run, seat);
  }

  /**
   * 第一次進大地圖前的條件式門檻（2026-09-30 慢網路修正，量測報告 4.2、6.1）：
   * 急著點過序章的人，地圖出來時底圖與節點圖示還在路上（0.8 Mbps 一片黑 3～4 秒、圖示缺 6 秒以上）。
   * 開局那一刻要的 A 層（`netload.ts`／`netload-run.ts`）還沒齊才擋，最多等 8 秒，到了照樣進去（背景繼續抓）、公告一次「會陸續補上」。
   * **只有慢網路才擋**：量到快的當場放行；還在量（封面才出來幾秒就按續玩）就照到目前收到的速度估（`guessNetSpeed`），
   * 估得出是快的、或剛開始量還估不出來，都當快網路放行——續玩那一下不能比以前慢
   *（2026-10-01 第二輪：原本還在量就等量完，快網路清快取續玩要停 0.8 秒、沒有任何提示）。
   * 進度條只在「過了 250 毫秒還沒齊」才出現（快網路一閃都不要）。
   * `coverNow`（序章播完那條路）：地圖色的蓋層**當下**就放——幻燈片是先叫回呼、再自己淡出（slides.ts），晚放就先露出底下的選角畫面。
   * 續玩那條路沒有幻燈片，蓋層跟進度條一起出現（審查 2026-10-01 中-2：原本續玩也當下就蓋，快網路也會閃一下）。
   * 等的期間舞台點不動（`fight-pending`，同開打前）；連線斷了回標題（`leaveCoop`）或重新同步（`dropPendingFlows`）會拆掉蓋層、解鎖，這一段就不接了。
   */
  private gateMap(run: RunState, go: () => void, coverNow = false): void {
    const w = runProgress(run);
    if (!w || w.over || guessNetSpeed() !== 'slow') { go(); return; }
    let cover: HTMLElement | null = null;
    const put = (): HTMLElement => {
      if (!cover) { cover = el('div', { class: 'net-gate' }); this.stage.insertBefore(cover, this.overlay); }
      return cover;
    };
    if (coverNow) put();
    this.fightPending = true;
    this.stage.classList.add('fight-pending');
    void gateProgress(w.ready, () => progressBar(put(), i18nT('正在準備地圖與音效……'), w.pr), MAP_GATE_MS).then(() => {
      const c = cover as HTMLElement | null;
      if ((c && !c.isConnected) || this.run !== run) { c?.remove(); return; }
      this.fightPending = false;
      this.stage.classList.remove('fight-pending');
      go();
      if (!w.over) notice(i18nT('網路較慢，聲音與圖片會陸續補上'));
      if (!c) return;
      const out = typeof c.animate === 'function' ? c.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 220, fill: 'forwards' }).finished : Promise.resolve();
      void out.finally(() => c.remove());
    });
  }

  /**
   * 戰鬥畫面把主角姿勢解好之後（最多 8 秒）叫（`combat.ts`，2026-10-01 審查 中-1）：這一場打完接下去走得到的戰鬥格先抓。
   * 等姿勢解好才送就不跟暖姿勢搶；送的時候照樣插隊——不插隊的版本量過，0.8 Mbps 下 8 秒後排到最後、第二場點下去還沒到（多等 2.2～2.5 秒）。
   * 開局先抓的那幾張主角姿勢交給戰鬥畫面自己留，開局那份放掉（審查 低-5）。
   * 走 App 而不是讓戰鬥那一塊直接引用：按需載入的那幾塊一引用首載的模組，打包就會把它拆成另一個檔，首載程式反而變大。
   */
  warmNextFights(): void {
    const run = this.run;
    void import('./netload-run').then((m) => { m.dropFirstPoses(); if (run) void m.preloadNextFights(run); }, () => undefined);
  }

  /**
   * 地獄包的載入／失敗提示條：放在標題畫面右上那排按鈕底下（`.notice` 在正上方，會壓到圖鑑按鈕）。
   * 載入失敗時瀏覽器會記住這次失敗的動態載入，同一頁再試也不會重新抓，所以失敗提示附「重新整理」按鈕（標題畫面重整不掉存檔）。
   */
  private hellBar(text: string, reload = false): HTMLElement | null {
    const layer = overlayRoot();
    if (!layer) return null;
    const bar = el('div', { class: 'notice hell-bar' }, el('span', {}, text));
    if (reload) {
      bar.classList.add('hell-bar-fail');
      bar.append(el('button', { class: 'btn', onclick: () => location.reload() }, i18nT('重新整理')));
      window.setTimeout(() => bar.remove(), 15000);
    } else window.setTimeout(() => bar.remove(), 20000);
    layer.append(bar);
    return bar;
  }

  /** 這一級是地獄、而地獄包（`content/enemies.ts` 的 `ensureHell`）還沒載好 */
  hellPending(difficulty: number): boolean { return difficultyMods(difficulty).hellMode && !isHellLoaded(); }

  private hellLoading = false;
  /** 換畫面的次數（`show` 換到別的畫面就加一）。地獄包載好時玩家若已走到別的畫面，回呼就不能再開局或拉回標題 */
  private navSeq = 0;
  private hellWaiters: { seq: number; go: () => void; fail: () => void; keep?: boolean }[] = [];
  /**
   * 難度 6 的魔物與遭遇資料另包：開新局、續玩、連線開局與接回都要先等它載好才往下（`go`），產生地圖與抽遭遇才拿得到地獄資料。
   * 載不到（斷網）：跳提示、呼叫 `fail`（呼叫端回上一個畫面），**不開局**，下一次再按會重試。
   * 載的期間再來的呼叫掛進清單、載完依序處理；載好時畫面已經換過（`navSeq` 變了）的那一筆就不叫 `go`／`fail`。
   */
  whenHellReady(difficulty: number, go: () => void, fail: () => void, keep = false): void {
    if (!this.hellPending(difficulty)) { go(); return; }
    this.hellWaiters.push({ seq: this.navSeq, go, fail, keep });
    if (this.hellLoading) return;
    this.hellLoading = true;
    const bar = this.hellBar(i18nT('地獄資料載入中…'));
    // 網路沒斷但一直卡著：20 秒（載入中提示條消失那一刻）當失敗，不然旗標一直留著、之後再按只排進清單、畫面沒提示（審查 2026-10-30 第 5 條）
    let done = false;
    const timer = setTimeout(() => settle(false), 20000);
    const settle = (ok: boolean): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      this.hellLoading = false;
      bar?.remove();
      if (!ok) this.hellBar(i18nT('地獄資料載入失敗，請重新整理頁面再試一次。'), true);
      // 只算最後一次：等的期間連按「出發」、換角色再按，每按一次就掛一筆，全部照跑會疊出好幾份序章（審查 2026-10-25 中-3）。
      // 同一個畫面上掛著的幾筆都是互相取代的開局動作，最後按的那一次才是玩家要的
      // keep＝連線接回：不跟開局動作互相取代、換過畫面也照叫（呼叫端自己確認連線還在），不然被丟掉時兩邊都卡住（推前審查 2026-10-30）
      const all = this.hellWaiters.splice(0);
      const last = all.filter((w) => !w.keep && w.seq === this.navSeq).pop();
      for (const w of all) if (w.keep) (ok ? w.go : w.fail)();
      if (last) (ok ? last.go : last.fail)();
    };
    ensureHell().then(() => settle(true), () => settle(false));
  }

  /** `hero`＝選角畫面挑的那一位（2026-09-12）。沒填就是球球，舊的呼叫端不用改 */
  newRun(seed?: string, difficulty = 1, hero: Hero = 'ninja'): void {
    if (this.hellPending(difficulty)) { this.whenHellReady(difficulty, () => this.newRun(seed, difficulty, hero), () => this.show('title')); return; }
    // 「新的一局」一定是單機，**先把上一場連線的殘留清掉**（見 `leaveCoop`）
    this.leaveCoop();
    this.sandbox = false;
    const run = engineNewRun(seed && seed.trim() ? seed.trim() : `${Date.now()}`, difficulty, hero);
    rollBlessings(run);   // 開局祝福的包袱（2026-09-23 第三批）：開局就摸好，序章播放時在背景抓畫面與圖
    this.adoptRun(run, 0);
    warmBlessing(run, 0);
    this.cs = null;
    // 序章播完存一次：此時 currentNode 還是 null，存的是乾淨的開局狀態，「續玩」從一開局就能用
    /*
     * 序章幻燈片：四張劇情圖配台詞；圖還沒裝（舊快取）就退回純文字對白。
     *
     * **每個角色各有一整套**（2026-09-12）：同一座塔，另一隻貓的理由——
     * 球球是「我要把師父帶回家」，菲菲是「師父跟師兄都沒回來」。
     * 圖也各生一套（`feifei_still_*`），只有這四張非換不可：其餘場景（塔、魔物、忍具）共用。
     */
    this.playPrologue(hero, () => this.afterPrologue());
  }

  /**
   * 序章播完（新的一局、連線開局都走這裡）：還有人沒選開局祝福就先去選（2026-09-23 第三批 新A），不然直接進地圖。
   * 先存一次：包袱摸到的四樣跟著存檔走，選到一半重新整理，續玩回來看到的是同四張（設計稿 2-1）。連線不存（見 `save`）
   */
  afterPrologue(): void {
    const run = this.run;
    if (!run) return;
    this.save();
    this.gateMap(run, () => this.show(anyBlessingPending(run) ? 'blessing' : 'map'), true);
  }

  /**
   * 序章：開頭影片（只有單人播）＋四張幻燈片，圖沒到就退回純對白。
   *
   * **抽成一支是為了讓連線也演得到**（2026-09-17 使用者：「連線的序章從頭到尾不會播」）。
   * 大廳的 `begin()` 本來直接 `show('map')`，那兩段新寫的連線序章等於躺著。
   *
   * 連線刻意**不播開頭影片**（`video: false`）：那支三十秒，一個人在看、另一個人乾等，
   * 而且兩個人的影片還不一樣。幻燈片可以自己點過去，影片不行。
   *
   * 這段純粹是演出，不動任何玩法狀態，兩台各演各的不會讓鎖步分岔
   *（局面完全由種子決定，`newCoopRun` 兩邊算出來一樣）。
   */
  playPrologue(hero: Hero, after: () => void, opts: { video?: boolean } = {}): void {
    const run = this.run;
    if (!run || run.flags['prologue']) { after(); return; }
    run.flags['prologue'] = true;   // 旗標規矩同 playOnce：不在這裡存檔
    // 地獄（難度 6）不播開頭影片與序章幻燈片，選完角色直接進祝福（使用者 2026-10-26：「地獄模式開頭還用那個好怪」「開頭就不要那些說明了」）。
    // 影片收尾原本會順手切第一關曲，跳過要自己切（同下面沒片子的角色）
    if (runMods(run).hellMode) { setBgm('act1'); after(); return; }
    const pro = storyFor(hero).prologue;
    const proSlides = prologueSlides(hero);   // 圖配哪幾句見 storyslides.ts（除錯頁也叫同一支）
    // 播完時這一局還是同一局才接下去（2026-09-23 稽核 高-1）：連線斷了、回標題之後 `leaveCoop` 已經把這一局丟了，
    // 這時再 `show('map')` 就是以單機模式開起兩人局。疊層本身由 `leaveCoop` 收掉，這一道是保險
    const done = (): void => { if (this.run === run) after(); };
    const play = (): void => {
      if (slidesReady(proSlides)) playSlides(proSlides, done);
      else playDialogue(pro, done, undefined, STORY_LITERAL);
    };
    /*
     * 每個角色只能看自己的片子（2026-09-12 實測到）：球球那支從頭到尾是他，
     * 換成菲菲卻照播，等於一開場就先看別人的故事，後面四張幻燈片再講她的，接不起來。
     * 沒片子的角色直接進幻燈片——寧可少一段，不要放錯的那一段。
     *
     * 沒片子的要自己切曲（稽核 中-1）：換成第一關曲原本是影片收尾（`video.ts` 的 `end()`）
     * 順手做的，跳過影片就沒人切，序章整段會配著標題畫面的輕鬆曲。
     */
    const clip = opts.video === false ? undefined : OPENING_CLIP[hero];
    if (clip) playVideo(clip, play);
    else { setBgm('act1'); play(); }
  }

  /**
   * 這一局的敘事情境（使用者 2026-09-16 裁定「做」）：同伴是誰、鏡子走廊那隻照誰（座位 0）。
   * 個人主線有幾句是「同伴不在身邊」才成立的（她的結局說師兄連個消息都沒有），混搭時要換掉。
   * 單機與同角色雙人設了也等於沒設（`setCoopStory` 裡比對過）。開局、續玩、連線大廳三個入口都要叫。
   */
  syncStory(run: RunState = this.run as RunState): void {
    if (!run) { setCoopStory(null); return; }
    const mineHero = me(run, this.seat).hero ?? 'ninja';
    // 球球那位的 `hero` 欄位刻意不寫（`undefined`＝球球），找到人之後要自己補回 'ninja'——
    // 直接取 `?.hero` 的話同伴是球球時 partner 永遠是空的，另一位整局播單人劇情（2026-09-22 連線盤點 問題 1；上面 `show()` 那行早就有補）
    const mate = run.players.find((p, i) => i !== this.seat && (p.hero ?? 'ninja') !== mineHero);
    const partner = mate ? (mate.hero ?? 'ninja') : undefined;
    setCoopStory({ ...(partner ? { partner } : {}), mirror: run.players[0]?.hero ?? 'ninja' });
  }

  /** `from` 給了就用它接著打（貼進來的局面碼走這條），沒給就讀瀏覽器裡的存檔 */
  continueRun(from?: RunState): boolean {
    this.leaveCoop();   // 續玩讀的是單機存檔，同理（見 `leaveCoop`）
    this.sandbox = false;
    const run = from ?? loadRun();
    if (!run) return false;
    // 地獄局：地獄包載好才接著打（存檔、局面碼的遭遇在 `checkRun` 先略過，載好之後在這裡補驗）；載不到回標題，存檔留著下次再試
    if (this.hellPending(run.difficulty ?? 1)) {
      this.whenHellReady(run.difficulty ?? 1, () => {
        if (encountersKnown(run)) { this.continueRun(run); return; }
        notice(i18nT('✗ 這個局面載不起來。'));
        this.show('title');
      }, () => this.show('title'));
      return true;
    }
    this.adoptRun(run, 0);   // 讀檔續玩也要換回那一局的角色；單機存檔一律坐 0 號（上面 `leaveCoop` 已經歸零）
    this.cs = null;
    // 讀檔續玩在二三關的那一關（稽核 2026-09-04 中 4）：`adoptRun` 已經照 `run.act` 抓了（2026-09-29 收進那裡），這裡不再叫第二次
    // 舊存檔的殘局：人站在塔主節點、旗標已標最終戰——地圖上沒有下一格可點，直接開最終戰（審查 #3）。
    // 這個旗標原本由難度 5 的影球球前哨戰設定，2026-09-07 已拿掉；留著這條是為了讓當時存的檔還能接回師父戰
    const node = currentNode(run);
    if (node?.type === '塔主' && node.encounterId && run.flags['final_boss'] && run.status === 'playing') {
      // 這條**刻意不補關主門**（稽核 2026-09-10 低-2）：`final_boss` 這個旗標全專案只有這裡讀、
      // 沒有任何地方寫（2026-09-07 拿掉了），只有那之前存的檔才走得到。為一條走不到的舊路加過場沒有意義，
      // 而且那是「重整後接回殘局」的情境，玩家已經看過門了，再演一次反而怪
      this.startFight(node.encounterId, true);
      return true;
    }
    // 選祝福選到一半重新整理的（2026-09-23 第三批）：回到同四張；舊存檔沒有包袱，照舊進地圖（慢網路先過 `gateMap`）
    this.gateMap(run, () => this.show(anyBlessingPending(run) ? 'blessing' : 'map'));
    return true;
  }

  /**
   * 存檔時機鐵則：**只有一個節點結算完才可以呼叫**——實際上就是 backToMap()（戰鬥的獎勵挑完、
   * 事件／罐頭鋪／貓窩／紙箱收尾都走它），再加上開局那一次（見 newRun）。
   * 規格 §3：「每離開一個節點就自動存檔」「戰鬥中途關掉，下次從該場戰鬥開頭重打」。
   *
   * 進節點時、戰鬥進行中、播對白時**一律不要存**。進節點就存的話，chooseNode() 已經把
   * currentNode 推到新節點、但那個節點的內容還沒消化，重整回來就會整個跳過它（白吃一場戰鬥
   * 或一個紙箱）。不存反而自洽：run.rng 沒被推進，重進去的罐頭鋪存貨、紙箱秘寶都一模一樣。
   */
  /*
   * **連線局一個字都不寫進存檔**（2026-09-12 稽核 高-2）。
   *
   * 存檔鍵是按建置分的（見 `save.ts`），但**同一份建置裡單機與連線共用同一把鑰匙**。
   * 原本 `save()` 不看 `coop`，於是連線的每一格結算都把兩人局寫進單機那一格：
   * 你單機打到 30F 存著、跟朋友連一場，回來按「續玩」載到的是兩人局——
   * 驗證還過得了（`checkRun` 只要求至少一位），魔物血量照兩人放大 1.5 倍，
   * 第二位站在場上不會動還會被打。收尾時又會把成績記進單機的最佳成績、
   * 並且 `clearSave()` 把單機存檔直接刪掉。
   *
   * 連線本來就沒有「續玩」（斷線就重開），所以直接不存最乾淨。
   */
  save(): void {
    if (this.coop || this.sandbox) return;   // 除錯的臨時局也一個字都不寫（見 `sandbox`）
    /*
     * 再看**局面本身**是不是兩人局（2026-09-23 稽核 高-1）：只看 `coop` 擋不住「連線已經離開、局面還留著」——
     * 序章播到一半同伴斷線、按橫幅回標題，幻燈片點完就以單機模式進了兩人局的地圖，走完第一格這裡就把單機存檔蓋掉。
     * 兩人局不管 `coop` 還在不在，一律不寫。
     */
    if (this.run && this.run.players.length > 1) return;
    if (this.run && this.run.status === 'playing') saveRun(this.run);
  }

  /**
   * 離開連線：把 `coop` 與 `seat` 清回單機的樣子（2026-09-12 稽核 高-1）。
   *
   * 全專案每個畫面都拿 `app.coop` 當「現在是不是連線」的唯一判準，而原本
   * **沒有任何一行把它設回 null**。連線打完一局→回標題→新的一局（單機），
   * `app.coop` 還指著那個已經斷掉的會話：地圖上點任何一格走的是 `coop.pick()`，
   * 而那支第一行就 `if (this.dead) return false`——畫面一動也不動，只能重新整理。
   * 當過座位 1 的更慘，`me(run, 1)` 會丟「這一局沒有第 1 個座位」。
   */
  leaveCoop(): void {
    const coopRun = this.coop !== null || (this.run?.players.length ?? 0) > 1;
    this.coop?.leave();   // 跟中繼說一聲、關掉線路，對方立刻看到「對方離開了」；不關的話舊線還在跑心跳、對方永遠等不到（審查 2026-09-15 中-1）
    this.coop = null; this.seat = 0;
    setCoopStory(null);   // 敘事情境是模組層級的，離開連線就清掉（推前審查 低-2）
    // 連線出問題時大廳壓在頁面最上緣的紅色橫幅（`lobby.ts` 的 `troubleBanner`）沒有人會拿掉，
    // 回標題開單機它還在（總稽核 B 中-1）。離開連線就撕掉。
    // 進地圖前的門檻蓋層（`gateMap`，2026-09-30）也一起拆：那一段看到蓋層不在就不接
    document.querySelectorAll('.net-trouble, .net-link, .net-gate').forEach((n) => n.remove());
    /*
     * **那一局也一起丟掉**（2026-09-23 稽核 高-1）。原本只清 `coop`／`seat`，`run` 還是那個兩人局：
     * 序章幻燈片（或關主開場、過關過場）蓋在標題上，點完 onDone 就 `show('map')`，
     * 地圖以單機模式開起兩人局，走完一格 `save()` 就把單機存檔蓋掉（橫幅上還寫著「存檔不會壞」）。
     * 清掉 `run`／`cs` 之後，還沒收掉的計時器（開打前暖機、戰鬥收場）看 `app.cs !== cs` 自己退場；
     * 還在演的劇情疊層也收掉、不叫 onDone（見 overlay.ts 的 `closeWithStory`）。
     */
    if (coopRun) { this.run = null; this.cs = null; closeStoryOverlays(); }
    // 開打前正在等牌面、暖立繪時斷線回標題：舞台的「點不動」要一起解開，不然標題畫面要等暖機跑完才點得動
    //（2026-09-23 推前審查二 中-1）。那一場的 `proceed` 看 `this.cs !== cs` 自己退場
    this.fightPending = false;
    this.stage.classList.remove('fight-pending');
    clearRejoin();   // 自己離開連線局：重新整理之後不要再接回去
  }

  /**
   * 重新同步換掉整局之前（`lobby.ts` 的 `resyncTo`，推前稽核 2026-09-25 高-2、中-1）：
   * - 還在演的劇情疊層收掉：拆節點、**解開畫面鎖**、不叫 onDone（演完接的是舊那一局的流程）。
   *   只把節點拔掉的話鎖還在，地圖整片點不動、投不了票，另一台就一直等；
   * - 「開打前等素材」的鎖放開：等完的那一段看 `this.run !== run` 退場，可是不會替它放鎖，舞台會一直點不到、之後也開不了戰鬥。
   */
  dropPendingFlows(): void {
    closeStoryOverlays();
    this.fightPending = false;
    this.stage.classList.remove('fight-pending');
    document.querySelectorAll('.net-gate').forEach((n) => n.remove());   // 進地圖前的門檻蓋層（`gateMap`）
  }

  /**
   * 節點結算完的收尾：存檔再回地圖。事件、罐頭鋪、貓窩、紙箱、戰鬥的獎勵挑完牌都走這裡，
   * 也是遊戲進行中唯一的存檔點。只播一次的劇情旗標寫在 run.flags 裡、不自己存檔，
   * 就是靠這一次存檔帶走。
   */
  backToMap(): void {
    if (this.sandbox) { this.exitSandbox(); return; }   // 除錯臨時局收尾回除錯頁，不存檔（見 `sandbox`）
    this.save(); this.show('map');
  }

  /**
   * 只播一次的劇情：旗標寫在 run.flags 裡，但**不在這裡存檔**——旗標由下一次節點結算的存檔帶走。
   * 中途重整最多重播一句初見台詞，無害。之後的 firstElite、secretScroll 也走這個。
   */
  playOnce(flag: string, lines: DialogueLine[], onDone: () => void, literal = false, slides: Slide[] = []): void {
    const run = this.run;
    if (!run || run.flags[flag]) { onDone(); return; }
    run.flags[flag] = true;
    // 同 playPrologue（2026-09-23 稽核 高-1）：塔頂段落播完接關主開場與開打、黑貓頭目那段播完接戰利品，這一局已經丟了就不接
    const done = (): void => { if (this.run === run) onDone(); };
    if (slidesReady(slides)) playSlides(slides, done);
    else playDialogue(lines, done, undefined, literal);
  }

  enterNode(nodeId: string): void {
    const run = this.run;
    if (!run) return;
    // 走進這一格時秘寶做了什麼（平安繩回血、集章卡蓋章，2026-09-23 第三批）：寫給本機這一位的，換畫面後用公告講
    const entryNotes: string[] = [];
    const node = chooseNode(run, nodeId, entryNotes, this.seat);
    if (entryNotes.length) window.setTimeout(() => notice(noteJoin(entryNotes)), 300);
    /*
     * 走進一格的當下對一次整局的帳（連線版 2026-09-11）。
     *
     * 戰鬥外本來完全沒有對帳點，所以地圖、商店、事件裡的分岔會拖到下一場戰鬥才炸開，
     * 而那時的錯誤訊息指著戰鬥，真正的病根在好幾十秒之前的另一個畫面。
     * 實測撞到的就是這種：兩個人投完票各自走進不一樣的節點，兩邊畫面都很正常。
     *
     * 擺在 `chooseNode` **之後**：那一支會把 `currentNode` 推到新的一格，
     * 對的就是「我們是不是真的走到同一格」——這正是要盯的那件事。
     */
    this.coop?.syncRun(run, nodeId);
    // 這裡不存檔（見 save() 的註解）：節點結算完才存，重整就回到上一個結算過的節點重選。
    // 曾經在這裡插過一秒的走路過場（參考《Take Me To The Dungeon!!》），
    // 實際玩起來每一場都要等、很卡節奏，拆掉了；換場的感覺交給畫面淡入就好
    // 問號格變了（2026-09-23 內容擴充第三批）：伏擊、行腳商、路邊紙箱各走各的畫面，見 `enterQmark`
    if (node.variant) { this.enterQmark(node); return; }
    switch (node.type) {
      case '戰鬥': case '大魔物': case '塔主':
        if (!node.encounterId) break;
        // 關主戰前先擋一扇門（使用者 2026-09-10：「讓玩家有種必須得打開門、打過這隻 BOSS 才能往上」）。
        // 門還沒生好就跳過，直接開打——不要為了一張圖把關主戰卡住
        if (node.type === '塔主' && hasBossDoor(run.act)) this.show('bossdoor', { encounterId: node.encounterId });
        else this.startFight(node.encounterId, node.type === '塔主');
        break;
      case '事件': this.enterEvent(node.eventId); break;
      case '罐頭鋪': {
        // 各逛各的（使用者 2026-09-15）：貨架在走進來的當下就抽好、先掛到會話上，再開畫面。
        // 同伴比我早一步進店買東西，那一則到的時候貨架已經在了（審查 2026-09-15 投票 低-3）
        const shops = makeShops(run);
        this.coop?.attachShop(shops);
        this.show('shop', { shops });
        break;
      }
      case '貓窩': this.show('rest'); break;
      case '紙箱': this.show('chest'); break;
    }
  }

  /** 開打前暖機那一小段時間的重入鎖：擋住連點「開打」或再點地圖（稽核 2026-09-04 中 7）。走進事件格等畫面時也用這一把（`enterEvent`） */
  private fightPending = false;

  /**
   * 走進事件格：**事件畫面與這一格的主圖都到了才換畫面**（2026-09-23 內容擴充第〇批 0-1、0-2）。
   *
   * 事件畫面連同三份角色事件文案改成按需載入、主圖改成照地圖現抓之後，第一次走進事件格時兩樣都可能還在路上。
   * 直接 `show('event')` 的話會先掛「正在準備事件……」那個載入畫面、主圖也是空的一格，載好才跳出來。
   * 照開打的作法（`startFight` 等魔物立繪與戰鬥畫面）：停在地圖上、舞台先點不動，兩樣都好了才換，
   * 換過去第一格就是完整的畫面（淡入時墊在底下的是地圖，見 screenswap.ts）。平常地圖一出來就在背景抓好了，這裡不用等。
   * 主圖與事件畫面的底圖最多等 6 秒（`warmEventArt`；底圖沒到的話整片露出米白底，慢網路實測過），
   * 畫面模組最多等 10 秒（2026-09-23 推前審查 低-1：原本不設時限，下載卡住就永遠停在地圖上點不動）。
   * 模組失敗會換網址參數自己重試（`event-loader.ts`）；10 秒到了還沒好就照樣換過去，交給載入畫面接著等，
   * 真的抓不到它會說明原因、給「再試一次」（`lazy-screen.ts`）。連線時兩台的狀態都停在「進了這一格」，
   * 沒有誰先套了什麼，所以一台卡著只是另一台等，不會分岔。
   * 等超過 0.4 秒就把地圖下方那行提示換成「正在準備事件……」，讓人知道不是當掉。
   *
   * **連線：先把地圖的投票處理拆掉**（`clearScreenHooks`）。同伴那台早一步進了事件畫面，
   * 他的事件票、甚至（我倒下時他一個人決定、按完「繼續」回到地圖）下一格的地圖票，都可能在我等的這段時間到。
   * 地圖那支還掛著的話，那一張地圖票會讓我在還沒跑事件結果之前就走進下一格——兩台當場分岔。
   * 拆掉之後票照樣存在會話上（`picks()`），事件畫面掛上時補跑一次（`onPick` 的晚到補跑），不會卡、也不會漏。
   */
  private enterEvent(eventId: string | undefined): void {
    const run = this.run;
    if (!run || !eventId) { this.show('event', { eventId }); return; }
    this.coop?.clearScreenHooks('event');
    this.fightPending = true;
    this.stage.classList.add('fight-pending');
    const slow = window.setTimeout(() => {
      const hint = this.screen.querySelector('.map-hint');
      if (hint) hint.textContent = i18nT('正在準備事件……');
    }, 400);
    const screenReady = Promise.race([loadEventScreen(), new Promise<void>((r) => window.setTimeout(r, EVENT_SCREEN_WAIT_MS))]);
    void Promise.allSettled([screenReady, this.artOrMate(warmEventArt(run, eventId))]).then(() => {
      window.clearTimeout(slow);
      if (this.run !== run) return;   // 等的時候這一局已經丟了（連線斷了回標題，`leaveCoop` 已經解開鎖）
      this.fightPending = false;
      this.stage.classList.remove('fight-pending');
      this.show('event', { eventId });
    });
  }

  /**
   * 走進問號格要等的圖。**我倒下時，同伴在這一格一動就不等了**（2026-12-30）：他一個人就能做完這一格往前走，
   * 我這台圖載得慢、還停在地圖上的話，他在下一個事件投的票會被當成重複丟掉（`record`），我就永遠停在那一格。
   */
  private artOrMate(art: Promise<void>): Promise<void> {
    return this.coop && this.run && me(this.run, this.seat).down ? Promise.race([art, this.coop.mateMoved()]) : art;
  }

  /**
   * 走進變了的問號格（2026-09-23 內容擴充第三批，設計稿 3-3）：伏擊走事件畫面、行腳商走罐頭鋪畫面、路邊紙箱走紙箱畫面，
   * 換過去那一拍中央的問號翻成那一種的圖示、上方一行橫幅（`qmark.ts` 的 `playQmarkReveal`：0.4 秒、不擋點擊）。
   *
   * 跟 `enterEvent` 同一套：先停在地圖上（舞台點不動）等四隻的文字（延後模組）與這一種的揭曉圖，
   * 伏擊還要等事件畫面那一塊；最多 10 秒，到了照樣換（文字沒到就退回橫幅那一句），好了才換，換過去第一格就是完整的畫面。
   * 連線時先把地圖的投票處理拆掉（理由同 `enterEvent`）。
   * **行腳商的攤子在這裡當場抽**，跟罐頭鋪一樣走進格子那一刻就抽好、先掛到會話上：等的時候同伴的買賣到了也接得住。
   */
  private enterQmark(node: MapNode): void {
    const run = this.run;
    const variant = node.variant;
    if (!run || !variant) return;
    const shops = variant === '行腳商' ? makeMerchants(run) : undefined;
    if (shops) this.coop?.attachShop(shops);
    const target: ScreenName = variant === '伏擊' ? 'event' : variant === '行腳商' ? 'shop' : 'chest';
    this.coop?.clearScreenHooks(target);
    this.fightPending = true;
    this.stage.classList.add('fight-pending');
    const slow = window.setTimeout(() => {
      const hint = this.screen.querySelector('.map-hint');
      if (hint) hint.textContent = i18nT('正在準備……');
    }, 400);
    const needs: Promise<unknown>[] = [loadQmarkText(), ...(variant === '伏擊' ? [loadEventScreen()] : [])];
    const ready = Promise.race([Promise.allSettled(needs), new Promise<void>((r) => window.setTimeout(r, EVENT_SCREEN_WAIT_MS))]);
    void Promise.allSettled([ready, this.artOrMate(warmQmarkArt(run, variant))]).then(() => {
      window.clearTimeout(slow);
      if (this.run !== run) return;   // 等的時候這一局已經丟了（連線斷了回標題）
      this.fightPending = false;
      this.stage.classList.remove('fight-pending');
      const hero = me(run, this.seat).hero;
      const t = qmarkHeroText(hero);
      if (variant === '伏擊') this.show('event', { eventId: node.eventId, qmark: ambushEvent(node, hero) });
      else if (variant === '行腳商') this.show('shop', { shops, merchant: { opening: t?.merchant ?? QMARK_BANNER[variant], lines: qmarkText()?.MERCHANT_LINES } });
      else this.show('chest', { roadbox: { opening: t?.roadbox ?? QMARK_BANNER[variant] } });
      // 音效沿用現成的：伏擊用戰鬥開始那一聲、行腳商用買東西那一聲、紙箱用翻紙那一聲
      play(variant === '伏擊' ? 'turn_start' : variant === '行腳商' ? 'buy' : 'draw');
      playQmarkReveal(this.overlay, variant);
    });
  }

  startFight(encounterId: string, isBoss = false, bonusFish = 0, bonusUpgrades = 0): void {
    const run = this.run;
    if (!run || this.fightPending) return;
    // 戰鬥畫面已拆成按需區塊；和遭遇圖片一起暖機，避免進場後才多停一個載入畫面。
    const combatScreenReady = import('./screens/combat');
    // 戰鬥配樂分四級：影球球鏡像戰＞最終戰（第三關關主）＞一般關主＞精英，其餘出征曲
    const pool = encounterById[encounterId]?.pool;
    const actIdx = Math.min(3, Math.max(1, run.act)) - 1;
    const battleTrack = (['battle', 'battle2', 'battle3'] as const)[actIdx]!;
    // 2026-10-11：第二關關主、第二／三關大魔物換各自的曲子（第三關關主照舊是 finalboss）
    const eliteTrack = (['elite', 'elite2', 'elite3'] as const)[actIdx]!;
    // 影子鏈那一場（`shadow_duel`，2026-09-23 內容擴充第二批）也是鏡像戰
    setBgm(encounterId.startsWith('shadow_cat') || encounterId.startsWith('mirror_duel') || encounterId.startsWith('shadow_duel') ? 'shadow'
      : isBoss ? (run.act >= ACTS ? 'finalboss' : run.act === 2 ? 'boss2' : 'boss')
        : pool === '大魔物' ? eliteTrack : battleTrack);
    const go = (): void => {
      if (this.run !== run) return;   // 關主開場播完時這一局已經丟了（連線斷了回標題，2026-09-23 稽核 高-1）：不開打
      this.cs = beginCombat(run, encounterId);
      const cs = this.cs;
      /*
       * 換了名牌與開場白的遭遇（影子鏈那一場，2026-09-23 內容擴充第二批）不跳初見吐槽：那張表是照魔物排的，
       * 鏡中對手那句是「鏡子裡的我，怎麼自己跑出來了」，屋頂上、練功房裡都沒有鏡子。也不記「看過」，
       * 之後在鏡子走廊第一次遇到鏡中對手時照樣跳那句。
       */
      const firstNew = encounterById[encounterId]?.skin ? undefined
        : (encounterById[encounterId]?.enemies ?? []).find((id) => !run.flags[`seen:${id}`]);
      // 開打前先把這場魔物（含召喚物）與手牌的圖解碼好，最多等 3 秒（戰鬥畫面程式另有 8 秒上限）；沒等到也照開（使用者 2026-09-04：「戰鬥中圖要直接到位，不然會有灰影」）
      this.fightPending = true;
      this.stage.classList.add('fight-pending');
      // 超過 0.4 秒還沒好就在地圖提示一行（比照 `enterEvent`；2026-09-25 流暢度盤點 中：舞台鎖住又沒提示）。
      // 已經在跑進度條（2026-09-30，250 毫秒起）就不再改那行字，兩個提示不重複（審查 低-8）
      const slow = window.setTimeout(() => {
        const hint = this.screen.querySelector('.map-hint');
        if (hint && !this.screen.querySelector('.net-progress')) hint.textContent = i18nT('正在準備戰鬥……');
      }, 400);
      const proceed = (): void => {
      window.clearTimeout(slow);
      this.fightPending = false;
      this.stage.classList.remove('fight-pending');
      if (this.cs !== cs) return;
      this.show('combat', { bonusFish, bonusUpgrades });
      // 魔物的開場台詞從頭上冒泡泡（一隻接一隻），左上角的紀錄照舊保留當備查
      window.setTimeout(() => {
        if (this.cs !== cs) return;
        cs.enemies.filter((e) => !e.dead && enemyById[e.enemyId]?.line).forEach((e, i) => {
          window.setTimeout(() => {
            if (this.cs !== cs) return;
            // 舞台的框在**要用的那一刻**才量：泡泡最晚會在 1.8 秒後才冒出來，
            // 中途改視窗大小的話，開頭量好的倍率就對不上了（跟指引箭頭同一個坑，稽核 2026-09-10 中-3）。
            // 量法與「避開頭上的意圖牌」在 dialogue.ts 的 bubbleOverUnit（2026-09-22 晚：高大魔物的泡泡壓住攻擊預告）
            bubbleOverUnit(this.stage, this.screen.querySelector(`.unit.enemy[data-uid="${e.uid}"]`),
              e.line ?? enemyById[e.enemyId]?.line ?? '', e.name);
          }, i * 420);
        });
      }, 500);
      const mine = me(run, this.seat);
      // 開場這句從自己那一格冒出來（連線時可能是座位 1，2026-09-22 晚）
      const at = speechBubbleAt(this.seat, cs.players.length);
      if (firstNew) {
        run.flags[`seen:${firstNew}`] = true;   // 不存檔：戰鬥中不存，旗標由獎勵挑完那次存檔帶走
        toast(firstMeetLine(mine.hero, firstNew), heroSpeaker(), at);
      } else {
        toast(pick(storyFor(mine.hero).battleStart), heroSpeaker(), at);
      }
      };
      // 開打前等的進度（地圖上的條件式進度條數這個）：這場魔物與手牌一張一格、戰鬥畫面程式一格
      const pr: Progress = { done: 0, total: 0 };
      const ready = Promise.allSettled([
        /*
         * 這一手的牌面也一起暖（2026-09-29 開場分批）：牌面改成選好角色才抓，慢網路下第一場開打時可能還在路上，
         * 手牌就先空著一排再冒出來。排在魔物後面（手牌一開打就攤在眼前）。
         * 2026-09-30 慢網路修正：主角三十張姿勢**不再一起等**（約 1 MB，慢網路冷快取第一場 100% 撞滿上限），改在下面背景暖；
         * 上限 1.5 → 3 秒（只剩魔物與手牌，平常地圖上已先抓好下一步的魔物，不用等）
         */
        warmEncounter(encounterId, ENCOUNTER_WAIT_MS, cardFaceUrls((cs.players[this.seat]?.hand ?? []).map((c) => c.cardId)), run.players[0]?.hero, pr),
        // 戰鬥畫面程式也設上限（2026-09-30）：原本沒有，HTTP/2 慢網路模擬下被背景下載壓住、停在地圖上 6～11 秒。到了照樣換過去，由載入畫面接著等
        follow([Promise.race([combatScreenReady, new Promise<void>((r) => window.setTimeout(r, COMBAT_CODE_WAIT_MS))])], pr),
        /*
         * 連線局：這一組搭檔的連線牌面要先抓完（2026-09-23 批次 coopload）。
         * 手牌第一次畫到連線牌時圖要已經在，不能先空一格再冒出來。平常序章還沒點完就抓好了，這裡通常不用等；
         * 6 秒是保險：網路整個卡住時不讓整局停在地圖上（圖晚一點出現，總比開不了打好）。
         * 原本 20 秒，等的時候舞台點不動又沒有提示，玩家會以為當機（2026-09-23 推前審查二 中-1）。
         */
        ...(this.coop ? [Promise.race([coopArtReady(), new Promise<void>((res) => window.setTimeout(res, 6000))])] : []),
      ]);
      /*
       * 這場主角可能講的吐槽先抽好、先抓配音（2026-09-30 慢網路修正）：原本每句講的當下才下載，0.8 Mbps 下近半超過 1.5 秒被放棄。
       * 只抓這一場的四句（開戰、打贏、肚子餓、血少；初見那句本來就沒配音不抓），講的時候 `pick` 照抽好的這句（dialogue.ts 的 `planPick`）
       */
      const st = storyFor(me(run, this.seat).hero);
      prefetch([...(firstNew ? [] : [st.battleStart]), st.battleWin, st.hungry, st.lowHp].map((xs) => ({ group: heroVoice(heroSpeaker()), text: planPick(xs) })));
      // 主角姿勢照舊先暖（戰鬥畫面掛上時 `warmHeroes` 會再暖一次並留參照），只是不等、不插隊。
      // 開局 B 層先抓的那六張記在同一份「解過了」（`warmed`），這裡自動跳過、不重抓（審查 低-7）
      void decodeAll(heroSpriteUrls(run.players.map((p) => p.hero)), 3, false);
      // 250 毫秒內齊了就不出現；沒齊才在地圖上顯示「正在準備戰鬥」進度條。齊了（或各段上限到了）**先收進度條、再換戰鬥畫面**
      void gateProgress(ready, () => progressBar(this.screen, i18nT('正在準備戰鬥……'), pr)).then(proceed);
    };
    if (isBoss) {
      // 關主開場依「這隻關主是誰」挑：師父的戲只在第三關的 tower_master 身上。
      // 波斯大小姐那場的第一隻是執事貓，所以要挑「塔主池」的那隻當本人。
      const ids = encounterById[encounterId]?.enemies ?? [];
      const bossId = ids.find((id) => enemyById[id]?.pool === '塔主') ?? ids[0] ?? '';
      const bd = enemyById[bossId];
      const cast = bd && bossId !== 'tower_master'
        ? { 塔主: { name: bd.name, portrait: monsterUrl(bd.art, 'idle'), id: bossId } }
        : undefined;   // 師父維持「塔主」木牌與大俠貓立繪
      /*
       * 搭檔專屬的整組接話（2026-09-17）：兩位互相接話，所以**照字面播**。
       * `playDialogue` 的入口會把說話者是「球球」的句子過一次 `lineFor`——
       * 那是為了「劇本寫球球、實際是誰在玩」而做的，但這裡的球球就是球球本人。
       * 所以先把說話者換成旁白以外都不動的形式：這一組本來就已經是最終文字。
       */
      const heroes = run.players.map((p) => p.hero);
      const playBoss = (): void => {
        const coop = coopBossLines(bossId, 'intro', localHero());
        const solo = dialogue.bossIntroById[bossId] ?? dialogue.bossIntroGeneric;
        if (coop || !this.coop) { playDialogue(coop ?? solo, go, cast, coop !== null); return; }
        // 貓又婆婆、老住持、狸大人的同伴接話（2026-09-25）：兩人版照整局的兩位角色挑（兩台一樣）、照字面播；
        // 文字在延後載入的那一塊（地圖畫面早就抓了），載不到就照舊單人版
        withCoopText((m) => {
          if (this.run !== run) return;
          const pair = m?.coopBossPair(bossId, 'intro', heroes) ?? null;
          playDialogue(pair ?? solo, go, cast, pair !== null);
        });
      };
      // 塔頂門外段落只在第三關最終頭目前播放一次；前兩關的關主不應提前消耗這段劇情。
      // 地獄（難度 6）的尾王是魔源、不是大俠貓：原本那段演的是師父在門後，跟魔源開場「你把師父怎麼了」矛盾，
      // 改播地獄版（`hellTopScene`：師父倒在裂縫邊；兩位不同角色合演時 `storyFor` 已換成只有旁白的連線版）。
      // 原版的圖畫的是大俠貓站著出手，地獄版配自己的圖（10-25 補：師父倒在裂縫邊、繭浮上來，見 `hellTopSceneSlides`）
      const hell = runMods(run).hellMode;
      const topStory = run.act >= ACTS ? storyFor(localHero()) : undefined;
      const top = topStory ? (hell ? topStory.hellTopScene : topStory.topScene) : [];
      const topSlides = hell ? hellTopSceneSlides(localHero()) : topSceneSlides(localHero());
      if (top.length) this.playOnce(`topScene:${run.act}`, top, playBoss, STORY_LITERAL, topSlides);
      else playBoss();
    } else go();
  }

  /**
   * 一場戰鬥收尾。**只有戰鬥已經分出勝負才可以叫**（`finishCombat` 對還在打的戰鬥會丟例外）。
   * **這裡不存檔**：finishCombat 已經把小魚乾、秘寶、忍具寫進 run，但三選一的牌還沒挑，
   * 這時候存下去、玩家在獎勵畫面重整，那張牌就無聲無息地不見了。規格 §3 說離開節點才存，
   * 而戰鬥節點要等獎勵拿完才算離開，所以存檔交給獎勵畫面收尾的 backToMap()。
   * 輸掉與打贏塔主不經過獎勵畫面，那兩條路改成當場清存檔（見下面那行的說明）。
   */
  afterCombat(bonusFish = 0, bonusUpgrades = 0): void {
    const run = this.run;
    const cs = this.cs;
    if (!run || !cs) { this.show('title'); return; }
    const rewards = finishCombat(run, cs, bonusFish);
    this.cs = null;
    // 事件「要打一場」附帶的獎勵：打贏才發、輸了清掉（使用者 2026-09-04：秘寶不該還沒打就到手）
    const afterNotes: string[] = []; const afterGains: RunGain[] = [];
    resolvePendingAfterFight(run, cs.phase === 'won', afterNotes, afterGains, this.seat);
    const afterToasts = [
      ...afterGains.map((g) => { const r = relicById[g.id]; const po = potionById[g.id]; return g.kind === '秘寶' ? i18nT('打贏了，拿到秘寶「{name}」', { name: r ? relicName(r) : g.id }) : g.missed ? i18nT('打贏了，可是忍具帶滿了，「{name}」收不下', { name: po ? potionName(po) : g.id }) : i18nT('打贏了，拿到忍具「{name}」', { name: po ? potionName(po) : g.id }); }),
      ...afterNotes.map((n) => i18nT('打贏了，{note}', { note: n })),
    ];
    // 整局結束（陣亡或通關）就**當場定案**，不等結算畫面。
    // 從這裡到結算畫面之間隔著 1300 毫秒的交棒，陣亡還要多播一段玩家自己點過去的對白；
    // 要是等結算畫面才清，玩家在這段空窗關掉分頁再按「續玩」，就會退回這場戰鬥之前重打
    // ＝免費復活。打贏塔主同理，可以退回去重打塔主刷更好的牌組。死了就是死了，當場清掉。
    // 成績也在**同一個時間點**記下來。原本只有結算畫面會記，但存檔是在這裡清的，
    // 中間隔著交棒動畫、陣亡還要玩家自己點完一段對白；玩家在那段空窗關掉分頁，
    // 存檔沒了、成績也沒記＝這一局徹底蒸發。清存檔跟記成績本來就該綁在一起。
    // 結算畫面那兩行留著（它要拿回傳值排版），變成無害的第二次呼叫：
    // 同一局算出同一筆，recordBest 比較後保留舊的；clearSave 只是 removeItem。
    // 其餘存檔時機一律不動：進行中的一局仍然只有 backToMap() 會寫。
    // **連線局不記成績、也不准刪單機的存檔**（2026-09-12 稽核 高-2）：
    // 兩人局的成績寫進單機的最佳成績本來就不對，而 `clearSave()` 會把你單機打到一半的那局刪掉
    // 局面是兩人局也不准（2026-09-23 稽核 高-1）：跟 `save()` 同一道，連線已經離開、局面還留著時只看 `coop` 擋不住
    if (run.status !== 'playing' && !this.coop && run.players.length === 1) { recordBest(run); clearSave(); }
    // 倒下次數（2026-09-25）：只給結局那句「背你回村的人」挑旁白，不影響玩法；連線局也算本機這一位（`afterCombat` 一場只叫一次）
    if (run.status === 'lost') recordDefeat(me(run, this.seat).hero ?? 'ninja');
    // 連線局打完了：重新整理不再接回（不然會回到最後一戰之前＝悔棋），離開頁面也當場通知對方（推前稽核 2026-09-25 中-2）
    if (run.status !== 'playing' && this.coop) { clearRejoin(); this.coop.runOver(); }
    /*
     * 落敗這一段**沒有幻燈片版本**，是直接走 `playDialogue`，所以預設會過
     * `lineFor`／`heroSpeaker`——連線時那一段是兩個人共用的場景，裡面「球球：……喵」
     * 是球球本人在講，被改口就會變成「噹噹：師父回來了沒有？」然後下一句噹噹又在對球球說話
     *（稽核 2026-09-17 高-2）。有整段場景的時候照字面播；2026-09-23 起單人也照字面播（見檔頭 `STORY_LITERAL`）。
     */
    if (!rewards) {
      const mine = me(this.run!, this.seat).hero;
      playDialogue(storyFor(mine).defeat, () => this.show('result'), undefined, STORY_LITERAL);
      return;
    }
    if (rewards.kind === '塔主') {
      // 第三關的關主倒下才是通關；前兩關的關主打完走過場對白 → 過關畫面（回滿血、挑秘寶、進下一關）。
      // 過關那條路 status 還是 playing，存檔規矩跟一般獎勵一樣：等過關畫面收尾的 backToMap() 才寫。
      if (run.status === 'won') {
        // 通關結局幻燈片：相擁、回家路；圖沒到就退回對白
        // 師父醒來的第一句依這一路的打法換（爪力／隱身或毒／蜷縮流，第二派看角色），難度 4 以上多一句旁白（使用者 2026-09-04）
        // 伏筆旁白要的這一局狀況（2026-09-25，`victory-echoes.ts`）：身上的秘寶、旗標、包袱拿過沒、這隻貓以前倒下過幾次
        const mineP = me(run, this.seat);
        const endCtx: VictoryCtx = { relics: mineP.relics, flags: run.flags, blessTook: mineP.bless?.took, defeatsBefore: loadDefeats(mineP.hero ?? 'ninja') };
        const vic = victoryLinesFor(mineP.deck.map((c) => c.cardId), run.difficulty ?? 1, mineP.hero, endCtx);
        // 圖依角色、切點看 `slideBreak`：理由都寫在 storyslides.ts（除錯頁也叫同一支）
        const endSlides = endingSlides(mineP.hero, mineP.deck.map((c) => c.cardId), run.difficulty ?? 1, endCtx);
        /*
         * 使用者自製的結尾影片先播（沒檔就直接略過），再接結局幻燈片。
         *
         * **只有球球有片子**（2026-09-14 使用者：「菲菲打完師傅後還是出現球球的動畫，
         * 菲菲過關的話動畫得先移除，等以後做好再補上」）。
         * 那支片子從頭到尾是他的故事，玩菲菲打完師父卻放他的過場，比沒有過場更糟。
         * 跟開場影片同一個判斷（見上面的 `intro`）——那邊早就擋了，這邊漏掉。
         * 以後生了她的片子，把這條改成照角色挑檔名就好。
         */
        // 沒片子時自己切到結局曲（稽核 中-1）：原本靠影片收尾切，9/14 拿掉她的影片之後，
        // 整段結局幻燈片一直配著最終戰的戰鬥曲，點完進結算畫面才換
        // 連線局也不播（2026-09-23 美術盤點）：比照開場的 `video: false`——那支是球球單人的故事（只有他跟師父），
        // 混搭局接著演的是兩人合演的結局，而且一台在看片、另一台乾等
        // 地獄局也不播（使用者 2026-10-24）：原版結尾影片演的是一般結局，跟地獄收場對不上
        const endVideo = (go: () => void): void => (!this.coop && !runMods(run).hellMode && (me(run, this.seat).hero ?? 'ninja') === 'ninja' ? playVideo('ending', go) : (setBgm('ending'), go()));
        const playEnding = (): void => endVideo(() => {
          if (slidesReady(endSlides)) playSlides(endSlides, () => this.show('result'));
          else playDialogue(vic, () => this.show('result'), undefined, STORY_LITERAL);
        });
        // 打倒的是有專屬收場的最終關主（地獄的魔源）就先演牠的收場再接結局；師父沒有收場對白，走原路
        const finalIds = encounterById[cs.encounterId]?.enemies ?? [];
        const finalBossId = finalIds.find((id) => enemyById[id]?.pool === '塔主') ?? '';
        const finalOutro = dialogue.bossDefeatById[finalBossId];
        const finalDef = enemyById[finalBossId];
        if (finalOutro && finalDef) {
          const finalUnit = cs.enemies.find((e) => e.enemyId === finalBossId);
          const finalCast = { 塔主: { name: finalUnit?.name ?? finalDef.name, portrait: monsterUrl(monsterPhaseKey(finalDef.art, finalUnit?.phase ?? 0), 'idle'), id: finalBossId } };
          playDialogue(finalOutro, playEnding, finalCast);
        } else playEnding();
        return;
      }
      // 過關過場也走插圖幻燈片（使用者 2026-09-02：「開頭跟結尾的投影片過場很棒，希望每個關卡關主都有」）：
      // 三句台詞配三張圖——樓梯露出來、小魚乾只找回一半、爬上塔中／魔物化煙、師父的聲音、月光下的最後一段樓梯。
      // 圖還沒生好（舊快取）就退回純文字對白，跟序章同一套規矩。
      const story = storyFor(me(run, this.seat).hero);
      const lines = run.act === 1 ? story.actClear1 : story.actClear2;
      // 圖依角色（2026-09-12）：球球在這六張裡都是主角，而她的過關台詞講的是別的事，配他的圖整個對不起來
      const actSlides = actClearSlides(me(run, this.seat).hero, run.act);
      // 關主留下的信物（塔主令牌）帶進過關畫面先亮一次（使用者 2026-09-03：獲得令牌一直沒看到呈現）
      const bossRelic = rewards.relic;
      const toSlides = (): void => {
        if (slidesReady(actSlides)) playSlides(actSlides, () => this.show('actclear', { bossRelic }));
        else playDialogue(lines, () => this.show('actclear', { bossRelic }), undefined, STORY_LITERAL);
      };
      // 關主倒下後先演牠的收場（被控制的清醒道謝、自願的嘴硬、路過的讓路），再接過關幻燈片（使用者 2026-09-04）
      const ids = encounterById[cs.encounterId]?.enemies ?? [];
      const bossId = ids.find((id) => enemyById[id]?.pool === '塔主') ?? '';
      const outro = dialogue.bossDefeatById[bossId];
      const bd = enemyById[bossId];
      const bossUnit = cs.enemies.find((e) => e.enemyId === bossId);
      // 頭像要跟戰場上最後那個樣子一致：變身過（橘皮大王整顆站起來、全身是刺）就用那一階段的圖，不要退回變身前（2026-09-22 畫面盤點 問題 6）
      const outroArt = monsterPhaseKey(bd?.art ?? '', bossUnit?.phase ?? 0);
      const outroCast = bd ? { 塔主: { name: bossUnit?.name ?? bd.name, portrait: monsterUrl(outroArt, 'idle'), id: bossId } } : undefined;   // 名牌用戰場上的名字（含「暴怒的」前綴，稽核 2026-09-04 中 9）
      const soloOutro = (): void => { if (outro && bd) playDialogue(outro, toSlides, outroCast); else toSlides(); };
      if (!this.coop || !bd) { soloOutro(); return; }
      // 連線：貓又婆婆、老住持、狸大人倒下時兩位同伴各接一句（2026-09-25），照整局的兩位角色挑、照字面播；其餘照舊
      const heroes = run.players.map((p) => p.hero);
      withCoopText((m) => {
        if (this.run !== run) return;
        const pair = m?.coopBossPair(bossId, 'defeat', heroes, outro) ?? null;
        if (pair) playDialogue(pair, toSlides, outroCast, true); else soloOutro();
      });
      return;
    }
    // 事件獎金已經加進 run.fish，但戰利品與獎金要分兩行顯示，所以一起帶給獎勵畫面
    const open = (): void => { this.show('reward', { ...rewards, bonusFish, bonusUpgrades }); afterToasts.forEach((t, i) => window.setTimeout(() => toast(t, heroSpeaker()), 400 + i * 1400)); };
    /*
     * 三選一的牌面先抓好再開（最多等 2 秒，2026-09-29 分批載入審查 中）：牌面改成「出發後」才在背景排隊抓，
     * 慢網路下第一場打得快，剛好抽到的那三張可能還排在整套戰鬥姿勢後面，一開獎勵畫面就是空牌背。
     * 已經抓過的不會再抓（`decodeAll` 記得），平常這一步幾乎不花時間。
     */
    const go = (): void => {
      if (typeof Image === 'undefined') { open(); return; }   // 沒有瀏覽器（單元測試）：沒有圖可等
      const mine = rewards.cardsPerSeat?.[this.seat] ?? rewards.cards;
      let opened = false;
      const once = (): void => { if (opened || this.run !== run) return; opened = true; open(); };
      void decodeAll(cardFaceUrls(mine.map((c) => c.id)), 3, false, undefined, 'high').then(once, once);
      window.setTimeout(once, 2000);
    };
    // 「上面那位不是你認識的那隻貓了」是黑貓忍者頭目的台詞，只在打倒他之後演；
    // 其他精英（掃地機器人王、三花貓武僧……）打完不該冒出黑貓頭目的臉講話（使用者 2026-09-02 回報）
    const beatNinjaBoss = (encounterById[cs.encounterId]?.enemies ?? []).includes('ninja_boss');
    if (rewards.kind === '大魔物' && beatNinjaBoss) this.playOnce('firstElite', dialogue.afterFirstElite, go);
    else go();
  }

  nodeTitle(nodeId: string): string {
    const run = this.run;
    if (!run) return '';
    const n = nodeById(run.map, nodeId);
    /*
     * 名字照戰鬥裡的名牌走（2026-09-26 推前審查 低-3）：第三關菁英改成「你自己的影子」之後，
     * 魔物表上的名字是「鏡中球球」，進場名牌卻是「菲菲的影子」。變裝照鏡子照的那一位（座位 0），跟戰鬥同一個判準
     */
    const enc = n.encounterId ? encounterById[n.encounterId] : undefined;
    const hero = run.players[0]?.hero;
    if (n.encounterId) return listJoin((enc?.enemies ?? []).map((id) => { const sk = encounterSkin(enc, id, hero)?.name; return sk ? speakerDisplay(sk) : enemyName(id, hero); }));
    return term(n.type);
  }
}
