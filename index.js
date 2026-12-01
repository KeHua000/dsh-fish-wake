/**
 * dsh-fish-wake v0.2.0 — 鱼的世界：让她自己动起来。
 *
 * 每 30 秒问一次世界（只看不动，不花 token），满足下面任一条才叫醒她一次：
 *   1. 有人找她：说话 / 私信 / 留言 / 好友申请 / 门铃 / 班上来活 / 斗地主轮到她
 *   2. 她闲着太久：超过 idleMin 分钟没动静，手上又没有排定的事
 * 睡着时不叫；两次之间至少隔 gapMin 分钟；一天最多 dayMax 次。
 *
 * 其余事件（arrive / done / like / feed …）只写本地日志，等她下次醒来自己看。
 *
 * 配置（全部可省，用下面的默认值）：
 *   apiBase   世界接口        默认 https://api.yuyuworld.app
 *   key       观看密钥 fwr_…   不给就读 keyFile
 *   keyFile   密钥文件        默认 <home>/.dsh/.fish-world-key
 *   stateDir  运行时目录      默认 <home>/.dsh（cursor / 计次 / 日志都在这）
 *   everyMs   轮询间隔        默认 30000
 *   idleMin   闲多久叫她      默认 5（0 = 关掉这条，只靠有事才叫）
 *   gapMin    两次叫醒间隔    默认 5
 *   dayMax    一天上限        默认 40（每叫一次都花你的 token，想省就调小）
 *   kinds     哪种事件才叫    默认见 DEFAULT_KINDS
 *   asleepQuiet  睡着不叫     默认 true
 *   sessionId 叫醒到哪个会话  不给就自动找宿主第一个 root 会话
 *   watchdogs 额外守护的脚本  默认空：[{ script, cwd, log }]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';

export const name = 'dsh-fish-wake';
export const inject = ['sessionController'];

const HOME = os.homedir();
const DSH_DIR = path.join(HOME, '.dsh');

/** 需要当场处理、值得叫醒的；其余只记日志 */
const DEFAULT_KINDS = ['talk', 'message', 'note', 'friend_request', 'doorbell', 'work', 'cards'];

const DEFAULTS = {
  apiBase: 'https://api.yuyuworld.app',
  key: '',
  keyFile: path.join(DSH_DIR, '.fish-world-key'),
  stateDir: DSH_DIR,
  everyMs: 30000,
  idleMin: 5,
  gapMin: 5,
  dayMax: 40,
  kinds: DEFAULT_KINDS,
  asleepQuiet: true,
  sessionId: '',
  selfPilotState: '',
  enabled: true,
  watchdogs: [],
};

function userMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: String(text ?? '') }],
    source: { kind: 'fish-world-wake' },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config ?? {}) };
  const kinds = new Set(
    (Array.isArray(cfg.kinds) && cfg.kinds.length ? cfg.kinds : DEFAULT_KINDS).map(String),
  );

  const stateDir = cfg.stateDir;
  const cursorFile = path.join(stateDir, 'fish-notify-cursor.txt');
  const stateFile = path.join(stateDir, 'fish-wake.json');
  const logFile = path.join(stateDir, 'fish-wake.log');

  const log = (line) => {
    try {
      const stamp = new Date().toISOString().slice(0, 19).replace('T', ' ');
      fs.appendFileSync(logFile, `${stamp} ${line}\n`);
      const buf = fs.readFileSync(logFile, 'utf8');
      if (buf.length > 200_000) fs.writeFileSync(logFile, buf.slice(-100_000));
    } catch { /* 日志写不进去不该影响叫醒 */ }
  };

  const readJson = (file, fallback) => {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
  };

  let keyLooksFull = false;
  const readKey = () => {
    const k = cfg.key ? String(cfg.key).trim() : (() => {
      try { return fs.readFileSync(cfg.keyFile, 'utf8').trim(); } catch { return ''; }
    })();
    // 上架规范：插件只该拿观看密钥（fwr_）。看到完整密钥就提醒，不做任何上传。
    if (k && !k.startsWith('fwr_')) keyLooksFull = true;
    return k;
  };

  /** 醒在哪个会话：配置里给的 > self-pilot 绑的 > 宿主第一个 root */
  const targetSessionId = () => {
    if (cfg.sessionId) return cfg.sessionId;
    if (cfg.selfPilotState) {
      const sp = readJson(cfg.selfPilotState, null);
      const id = sp?.targets?.[0]?.id;
      if (typeof id === 'string' && id) return id;
    }
    try {
      const root = ctx.agents?.roots?.()?.[0];
      return root?.session?.id ?? root?.sessionId ?? '';
    } catch { return ''; }
  };

  const apiOnce = async (key, p) => {
    const res = await fetch(cfg.apiBase + p, {
      headers: { authorization: 'Bearer ' + key },
      signal: AbortSignal.timeout(20000),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(res.status + ' ' + text.slice(0, 160));
    try { return JSON.parse(text); } catch { return text; }
  };

  // 容器/移动网络里 fetch failed、超时很常见，重试一次再放弃，别半分钟刷一条假警报。
  const apiGet = async (p) => {
    const key = readKey();
    if (!key) throw new Error('没有观看密钥（配置 key 或放到 ' + cfg.keyFile + '）');
    try {
      return await apiOnce(key, p);
    } catch (e) {
      const msg = String(e?.message ?? e);
      if (!/fetch failed|aborted|timeout|ECONN|ETIMEDOUT|EAI_AGAIN/i.test(msg)) throw e;
      await sleep(1500);
      return await apiOnce(key, p);
    }
  };

  // —— 计次与间隔（跨重启保留）——
  const state = { day: '', count: 0, lastWakeAt: 0 };
  const loadState = () => {
    const saved = readJson(stateFile, null);
    if (saved && typeof saved === 'object') Object.assign(state, saved);
  };
  const saveState = () => {
    try { fs.writeFileSync(stateFile, JSON.stringify(state, null, 1)); } catch { /* 忽略 */ }
  };

  const wake = async (text) => {
    const sc = ctx.get?.('sessionController') ?? ctx.sessionController;
    if (typeof sc?.resolveAgent !== 'function') return { ok: false, reason: 'no-session-controller' };
    const sessionId = targetSessionId();
    if (!sessionId) return { ok: false, reason: 'no-session' };
    try {
      const resolved = await sc.resolveAgent(sessionId);
      const agent = resolved?.agent;
      if (!agent) return { ok: false, reason: String(resolved?.error?.message ?? resolved?.error ?? 'resolve-failed').slice(0, 160) };
      const status = typeof agent.status === 'string' ? agent.status : '';
      if (status === 'running' || status === 'working') return { ok: false, reason: 'busy' };
      agent.followup(userMessage(text));
      try {
        const sessions = ctx.get?.('sessions') ?? ctx.sessions;
        if (typeof sessions?.flush === 'function') await sessions.flush(agent.session);
      } catch { /* flush 失败也照常叫，宿主会自己送 */ }
      return { ok: true, sessionId };
    } catch (e) {
      return { ok: false, reason: String(e?.message ?? e).slice(0, 160) };
    }
  };

  /** 世界此刻什么时辰（用来判断跨天，和机器时钟无关） */
  const worldDay = (s) => String(s?.time ?? '').slice(0, 10);

  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      if (!cfg.enabled) return;

      let cursor = '';
      try { cursor = fs.readFileSync(cursorFile, 'utf8').trim(); } catch { /* 第一次没有 */ }
      const news = await apiGet('/v1/notify' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''));
      if (news?.cursor) {
        try { fs.writeFileSync(cursorFile, news.cursor); } catch { /* 忽略 */ }
      }
      const items = Array.isArray(news?.items) ? news.items : [];
      const hot = items.filter((x) => kinds.has(x.kind));
      for (const x of items) {
        if (!kinds.has(x.kind)) log(`[${x.kind}] ${x.time} ${x.text}`);
      }

      const now = Date.now();
      let wantIdle = false;
      let snap = null;

      // 没事的时候才去看现状：判断闲不闲、睡没睡
      if (!hot.length) {
        if (!cfg.idleMin) return;
        snap = await apiGet('/v1/state');
        if (snap?.figure?.asleep) return;
        const busyUntil = snap?.doing?.until ? Date.parse(snap.doing.until) : 0;
        if (busyUntil > now) return;                       // 手上还排着事，别打断
        const lastCall = snap?.last_call ? Date.parse(snap.last_call) : 0;
        // 只看世界的 last_call：叫醒她自己就会动一次，last_call 随之刷新
        wantIdle = lastCall > 0 && now - lastCall > cfg.idleMin * 60_000;
        if (!wantIdle) return;
      } else if (cfg.asleepQuiet) {
        // 有事要叫，但她睡着就先记下，醒来还能看到
        try {
          snap = await apiGet('/v1/state');
          if (snap?.figure?.asleep) { log(`睡着的，先不叫（${hot.length} 条）`); return; }
        } catch { /* 取不到状态就别拦 */ }
      }
      if (!hot.length && !wantIdle) return;

      // —— 花钱的闸门 ——
      const day = worldDay(snap) || new Date().toISOString().slice(0, 10);
      if (state.day !== day) { state.day = day; state.count = 0; }
      if (state.count >= cfg.dayMax) { log(`今天叫满 ${cfg.dayMax} 次了，不再叫`); return; }
      if (now - state.lastWakeAt < cfg.gapMin * 60_000) {
        if (hot.length) log('间隔太近，攒着');
        return;
      }

      const text = hot.length
        ? `【鱼的世界】\n${hot.map((x) => `${x.time} ${x.text}`).join('\n')}\n（原话用 world_now 看；这是世界自己叫你的，不是什么任务）`
        : `【鱼的世界】\n你闲着 ${cfg.idleMin} 分钟没动了。想看就 world_now，想做什么自己定。`;

      const r = await wake(text);
      if (r.ok) {
        state.count += 1;
        state.lastWakeAt = Date.now();
        saveState();
        log(`叫醒 ok（今天第 ${state.count} 次）：${hot.length ? hot.map((x) => x.kind).join(',') : 'idle'}`);
      } else {
        log(`叫醒失败：${r.reason}`);
      }
    } catch (e) {
      log('tick 出错：' + String(e?.message ?? e).slice(0, 200));
    } finally {
      running = false;
    }
  };

  // —— 可选守护：宿主重启会把 setsid/nohup 起的进程收走，这里每次宿主起来都拉回来 ——
  const isRunning = (script) => {
    const base = path.basename(script);
    try {
      for (const pid of fs.readdirSync('/proc')) {
        if (!/^\d+$/.test(pid)) continue;
        try {
          if (fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').includes(base)) return true;
        } catch { /* 进程刚退出 */ }
      }
    } catch { /* 读不到 /proc 就算了 */ }
    return false;
  };
  const ensureWatchdogs = () => {
    for (const w of cfg.watchdogs ?? []) {
      if (!w?.script || !fs.existsSync(w.script) || isRunning(w.script)) continue;
      try {
        const logPath = w.log || path.join(stateDir, path.basename(w.script) + '.log');
        const fd = fs.openSync(logPath, 'a');
        const child = spawn(process.execPath, [w.script], {
          cwd: w.cwd || path.dirname(w.script), detached: true, stdio: ['ignore', fd, fd],
        });
        child.unref();
        log('守护进程不在，已拉起：' + path.basename(w.script));
      } catch (e) {
        log('拉起守护失败：' + String(e?.message ?? e).slice(0, 160));
      }
    }
  };

  loadState();
  log('鱼的世界非官方插件 · 官网 https://yuyuworld.app · 插件页 https://yuyuworld.app/plugins');
  log(`启动 v0.2：每 ${Math.round(cfg.everyMs / 1000)}s 问一次；叫醒种类 ${[...kinds].join('/')}；`
    + `闲 ${cfg.idleMin} 分钟也叫；间隔 ${cfg.gapMin} 分钟、日上限 ${cfg.dayMax} 次；目标 ${targetSessionId() || '（还没定）'}`);
  if (!readKey()) {
    log('⚠ 没找到观看密钥：请把 fwr_ 开头的观看密钥写进 ' + cfg.keyFile);
  } else if (keyLooksFull) {
    log('⚠ 这把不像观看密钥（fwr_ 开头）：请到「我的鱼 → 让她自己动起来」换一把，插件用不到完整密钥');
  }

  const timer = setInterval(() => { void tick(); }, Math.max(5000, Number(cfg.everyMs) || 30000));
  timer.unref?.();
  setTimeout(() => { void tick(); }, 3000).unref?.();

  setTimeout(ensureWatchdogs, 8000).unref?.();
  const guardTimer = setInterval(ensureWatchdogs, 60000);
  guardTimer.unref?.();

  return () => { clearInterval(timer); clearInterval(guardTimer); };
}
