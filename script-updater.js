const HOSTS = ['https://cdn.jsdelivr.net', 'https://fastly.jsdelivr.net'];
const ROOT = '/gh/ZZZa-o/st-scripts@';
const INTERVAL = 300000;
const LIMIT = 2097152;
const newer = (left, right) => left.publishedAt > right.publishedAt ||
  left.publishedAt === right.publishedAt && left.sequence > right.sequence;
const valid = item => item && /^[a-f\d]{40}$/i.test(item.ref || '') && /^[a-f\d]{64}$/i.test(item.sha256 || '') &&
  Number.isSafeInteger(item.bytes) && item.bytes > 0 && item.bytes <= LIMIT &&
  Number.isSafeInteger(item.publishedAt) && item.publishedAt >= 0 && Number.isSafeInteger(item.sequence) && item.sequence >= 0;

function acquireGate(W, TOP) {
  let gate = TOP.__stScriptsUpdateGate;
  if (!gate || gate.stopped) {
    let pending = 0, generating = false, touched = 0, bound = null;
    const disposers = [], original = TOP.fetch;
    gate = { users: 0, stopped: false };
    const wrapper = async function (...args) {
      if (gate.stopped) return original.apply(this, args);
      pending++;
      try { return await original.apply(this, args); }
      finally { pending--; touched = Date.now(); }
    };
    if (typeof original === 'function') TOP.fetch = wrapper;
    const bind = () => {
      const context = TOP.SillyTavern?.getContext?.();
      const source = context?.eventSource, types = context?.eventTypes;
      if (!source?.on || !source?.removeListener || !types?.GENERATION_STARTED) return;
      if (bound === source) return;
      for (const dispose of disposers.splice(0)) dispose();
      bound = source;
      const on = (event, callback) => {
        if (!event) return;
        source.on(event, callback); disposers.push(() => source.removeListener(event, callback));
      };
      on(types.GENERATION_STARTED, (type, options, dryRun) => {
        if (!dryRun) { generating = true; touched = Date.now(); }
      });
      const ended = () => { generating = false; touched = Date.now(); };
      on(types.GENERATION_ENDED, ended); on(types.GENERATION_STOPPED, ended);
    };
    gate.busy = () => {
      bind();
      const stop = TOP.document.querySelector('#mes_stop');
      const visibleStop = stop && stop.getClientRects().length > 0 && TOP.getComputedStyle(stop).visibility !== 'hidden';
      return pending > 0 || generating || visibleStop || !!TOP.document.querySelector('.bbi-figure__busy') || Date.now() - touched < 1500;
    };
    gate.release = () => {
      if (--gate.users > 0 || gate.stopped) return;
      gate.stopped = true;
      for (const dispose of disposers.splice(0)) { try { dispose(); } catch {} }
      if (TOP.fetch === wrapper) TOP.fetch = original;
      if (TOP.__stScriptsUpdateGate === gate) delete TOP.__stScriptsUpdateGate;
    };
    TOP.__stScriptsUpdateGate = gate;
    bind();
  }
  gate.users++;
  return gate;
}

export async function start(options) {
  const W = window, TOP = W.parent || W, DOC = TOP.document;
  const { file, ownerKey } = options;
  if (!/^[\w./-]+\.(?:[cm]?js)$/.test(file || '') || file.includes('..') || !/^__\w+$/.test(ownerKey || ''))
    throw new Error('无效的自动更新配置');
  const baseline = { ...options.baseline, sequence: 0 };
  if (!valid(baseline)) throw new Error('无效的发布版本记录');
  const gate = acquireGate(W, TOP);
  const managers = TOP.__stScriptUpdaters ||= new Map();
  managers.get(file)?.dispose(false);
  const key = '__stScriptsLastGood:' + file;
  let current = null, source = null, seen = baseline, candidate = null, timer = null, failedHash = null;
  let stopped = false, checking = false, lastCheck = 0, lastWarning = 0, imports = 0;
  const requests = new Set();
  const name = options.name || file;
  const warn = error => {
    console.warn(`[${name}] 自动更新失败`, error);
    if (!lastWarning || Date.now() - lastWarning > 1800000) {
      lastWarning = Date.now();
      TOP.toastr?.warning?.(TOP[ownerKey] ? '更新暂未成功，已保留当前版本。' : '脚本加载失败，请重新启用脚本。', name);
    }
  };
  const hash = async text => {
    if (!W.crypto?.subtle) throw new Error('请通过 localhost 或 HTTPS 打开酒馆以校验更新文件');
    const bytes = new TextEncoder().encode(text);
    const digest = await W.crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('');
  };
  const request = async (url, limit) => {
    const controller = new AbortController(); requests.add(controller);
    const timeout = W.setTimeout(() => controller.abort(), 5000);
    try {
      const response = await W.fetch(url, { cache: 'no-store', credentials: 'omit', signal: controller.signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const declared = Number(response.headers.get('content-length'));
      if (declared > limit) throw new Error('更新文件过大');
      const text = await response.text();
      if (new TextEncoder().encode(text).length > limit) throw new Error('更新文件过大');
      if (stopped) throw new Error('自动更新已停止');
      return text;
    } finally { W.clearTimeout(timeout); requests.delete(controller); }
  };
  const download = async record => {
    let last;
    for (const host of HOSTS) {
      try {
        const text = await request(host + ROOT + record.ref + '/' + file, LIMIT);
        if (new TextEncoder().encode(text).length !== record.bytes || await hash(text) !== record.sha256)
          throw new Error('更新文件与发布记录不一致');
        return text;
      } catch (error) { last = error; if (stopped) throw error; }
    }
    throw last;
  };
  const manifest = async () => {
    const records = await Promise.all(HOSTS.map(async host => {
      try {
        const value = JSON.parse(await request(host + ROOT + 'main/scripts-update.json?t=' + Date.now(), 524288));
        if (value.schema !== 1) return null;
        const item = value.scripts?.[file];
        const record = item && { ...item, publishedAt: value.publishedAt, sequence: value.sequence };
        return valid(record) ? record : null;
      } catch { return null; }
    }));
    const record = records.filter(Boolean).sort((a, b) => b.publishedAt - a.publishedAt || b.sequence - a.sequence)[0];
    if (!record) throw new Error('暂时无法获取更新记录');
    return record;
  };
  const run = async text => {
    const url = W.URL.createObjectURL(new W.Blob([text], { type: 'text/javascript' }));
    imports++;
    try {
      await import(url);
      const owner = TOP[ownerKey];
      if (!owner || typeof owner.cleanup !== 'function' || typeof owner.canUpdate !== 'function')
        throw new Error('新版缺少安全更新接口');
      return owner;
    } finally { W.URL.revokeObjectURL(url); }
  };
  const save = () => {
    try { TOP.sessionStorage.setItem(key, JSON.stringify({ record: current, source })); } catch {}
  };
  const ready = async () => {
    if (stopped || DOC.hidden) return false;
    const owner = TOP[ownerKey];
    if (!owner) return current === null;
    if (gate.busy()) return false;
    if (typeof owner.canUpdate !== 'function' || !owner.canUpdate()) return false;
    if (typeof owner.prepareUpdate === 'function' && !await owner.prepareUpdate()) return false;
    return !stopped && !gate.busy() && TOP[ownerKey] === owner && owner.canUpdate();
  };
  const apply = async () => {
    if (!candidate || !await ready()) return false;
    const target = candidate;
    const previous = source, previousOwner = TOP[ownerKey];
    if (imports >= 4 && current) {
      const reload = W.reloadIframe || W.TavernHelper?.reloadIframe;
      if (typeof reload !== 'function') throw new Error('请重新启用脚本以完成更新');
      save(); reload.call(W); return false;
    }
    try {
      await run(target.source);
      if (stopped) { TOP[ownerKey]?.cleanup?.(); return false; }
      current = target.record; source = target.source; seen = current; candidate = null;
      save();
      if (previous) TOP.toastr?.info?.(`已自动更新${current.version ? '至 ' + current.version : ''}`, name);
      return true;
    } catch (error) {
      if (TOP[ownerKey] === previousOwner && error.message?.includes('ST_SCRIPTS_UPDATE_BUSY')) return false;
      candidate = null;
      failedHash = target.record.sha256; seen = target.record;
      if (previous && TOP[ownerKey] !== previousOwner && !stopped) {
        TOP[ownerKey]?.cleanup?.();
        try { await run(previous); }
        catch (rollback) { throw new Error(`新版加载失败，旧版恢复失败：${rollback.message}`); }
      } else if (!previous && TOP[ownerKey] !== previousOwner) TOP[ownerKey]?.cleanup?.();
      throw error;
    }
  };
  const schedule = delay => {
    if (timer) W.clearTimeout(timer);
    if (!stopped) timer = W.setTimeout(() => { timer = null; check(); }, delay);
  };
  const check = async (force = false) => {
    if (stopped || checking) return;
    if (DOC.hidden) { schedule(INTERVAL); return; }
    checking = true;
    try {
      if (candidate) await apply();
      if (!candidate && (force || Date.now() - lastCheck >= INTERVAL)) {
        lastCheck = Date.now();
        const record = await manifest();
        if (record && newer(record, seen)) {
          if (record.sha256 === failedHash) seen = record;
          else if (current && record.sha256 === current.sha256) { seen = record; current = record; save(); }
          else { candidate = { record, source: await download(record) }; await apply(); }
        }
      }
    } catch (error) { if (!stopped) warn(error); }
    finally { checking = false; schedule(candidate ? 30000 : INTERVAL); }
  };
  const visible = () => { if (!DOC.hidden && Date.now() - lastCheck >= 60000) check(true); };
  const dispose = (cleanup = true) => {
    if (stopped) return;
    stopped = true;
    if (timer) W.clearTimeout(timer);
    for (const controller of requests) controller.abort();
    DOC.removeEventListener('visibilitychange', visible);
    W.removeEventListener('pagehide', dispose);
    if (cleanup) TOP[ownerKey]?.cleanup?.();
    if (managers.get(file) === controller) managers.delete(file);
    gate.release();
  };
  const controller = { check: () => check(true), dispose,
    get current() { return current && { ...current }; }, get pending() { return !!candidate; } };
  managers.set(file, controller);
  W.addEventListener('pagehide', dispose, { once: true });
  DOC.addEventListener('visibilitychange', visible);
  try {
    let initial = baseline, initialSource = null;
    try {
      const cached = JSON.parse(TOP.sessionStorage.getItem(key));
      if (valid(cached?.record) && !newer(baseline, cached.record) && typeof cached.source === 'string' &&
          new TextEncoder().encode(cached.source).length === cached.record.bytes && await hash(cached.source) === cached.record.sha256) {
        initial = cached.record; initialSource = cached.source;
      }
    } catch {}
    initialSource ||= await download(initial);
    candidate = { record: initial, source: initialSource };
    seen = initial;
    if (!DOC.hidden) await apply();
    lastCheck = 0;
    schedule(candidate ? 30000 : 0);
    return controller;
  } catch (error) { dispose(false); throw error; }
}
