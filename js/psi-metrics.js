/**
 * PSI 看板 KPI 口径模块（纯函数，无 DOM 依赖）
 *
 * 口径来源：PSI库存看板-v3-自动刷新与清空版.html
 * 本模块用于：
 *   1. 前端云端同步后做一致性校验 / 未来服务端聚合复用；
 *   2. 单元测试锁定计算口径，避免后续改动漂移。
 *
 * 所有数量字段按数值处理；日期为 'YYYY-MM-DD' 字符串。
 */

export const WIN_DAYS = 7;

export function n(v) {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
}

export function shiftDay(dateStr, delta) {
  const d = dateStr ? new Date(dateStr + 'T00:00:00') : new Date();
  d.setDate(d.getDate() + delta);
  return d.toISOString().slice(0, 10);
}

/** 汇总 PO 行各阶段数量（与 v3 totals() 一致） */
export function totals(rows) {
  const t = {
    po: 0, loaded: 0, sailed: 0, arrived: 0,
    customs: 0, instock: 0, wholesale: 0
  };
  for (const r of rows || []) {
    for (const k of Object.keys(t)) t[k] += n(r[k]);
  }
  return t;
}

/** 近 win 天日均零售（含 today，区间为 (today-win, today]） */
export function dailyAvg(daily, win = WIN_DAYS, today) {
  const end = today || shiftDay(new Date().toISOString().slice(0, 10), 0);
  const start = shiftDay(end, -win);
  let sum = 0;
  for (const d of daily || []) {
    if (d.date > start && d.date <= end) sum += n(d.qty);
  }
  return sum / win;
}

/** 某 SKU 累计配货（门店配货，v3 smove.alloc 合计） */
export function allocTotal(skuId, smove) {
  let s = 0;
  for (const m of smove || []) if (m.sku === skuId) s += n(m.alloc);
  return s;
}

/** 某 SKU 累计零售（Sale Out / EBD） */
export function retailTotal(skuId, daily) {
  let s = 0;
  for (const d of daily || []) if (d.sku === skuId) s += n(d.qty);
  return s;
}

/** 某门店累计零售 */
export function branchRetail(storeId, daily) {
  let s = 0;
  for (const d of daily || []) if (d.store === storeId) s += n(d.qty);
  return s;
}

/** 某门店当前库存（smove.stock 合计） */
export function branchStock(storeId, smove) {
  let s = 0;
  for (const m of smove || []) if (m.store === storeId) s += n(m.stock);
  return s;
}

/** 中央仓库存 = 入库 - 批发 - 已配货 */
export function cstockOf(row, smove) {
  return n(row.instock) - n(row.wholesale) - allocTotal(row.id, smove);
}

/** IBD 渠道库存合计（经销商 stock） */
export function dealerStock(dealers) {
  return (dealers || []).reduce((s, d) => s + n(d.stock), 0);
}

/**
 * 单 SKU 阶段判定（与 v3 stageCode 优先级一致）
 * 返回：await / toprod / tosail / transit / toclear / clearing / nosale / low / ok / mismatch / negative / late
 */
export function stageCode(row, ctx = {}) {
  const { alloc = 0, retail = 0, today } = ctx;
  const eta = row.eta || '';
  const late = eta && eta < (today || '') && n(row.sailed) > 0 && n(row.arrived) < n(row.sailed);
  const cstock = cstockOf(row, ctx.smove || []);

  if (n(row.wholesale) > n(row.instock)) return 'mismatch';
  if (cstock < 0) return 'negative';
  if (late) return 'late';
  if (!row.sku && !n(row.po) && !row.blNo) return 'await';
  if (n(row.po) > 0 && n(row.loaded) === 0) return 'toprod';
  if (n(row.loaded) > 0 && n(row.sailed) === 0) return 'tosail';
  if (n(row.sailed) > 0 && n(row.arrived) < n(row.sailed)) return 'transit';
  if (n(row.customs) > 0 && n(row.instock) < n(row.customs)) return 'clearing';
  if (n(row.arrived) > 0 && n(row.instock) < n(row.arrived)) return 'toclear';
  if (alloc > 0 && retail === 0) return 'nosale';
  if (cstock >= 0 && n(row.instock) > 0 && cstock < n(row.instock) * 0.08) return 'low';
  return 'ok';
}

/** 单 SKU 风险等级：high / watch / safe */
export function riskOf(row, ctx = {}) {
  const { alloc = 0, retail = 0, avg = 0, today, smove } = ctx;
  const cstock = cstockOf(row, smove || []);
  const eta = row.eta || '';
  const late = eta && eta < (today || '') && n(row.sailed) > 0 && n(row.arrived) < n(row.sailed);

  if (n(row.wholesale) > n(row.instock) || cstock < 0 || late) return 'high';
  if (alloc > 0 && retail === 0) return 'high';
  if (avg > 0 && cstock / Math.max(avg, 0.1) > 90) return 'watch';
  if (alloc > 0 && retail / alloc < 0.35) return 'watch';
  return 'safe';
}

/** 经销商风险（与 v3 dealerRisk 一致） */
export function dealerRisk(d) {
  const stock = n(d.stock), inbound = n(d.inbound);
  if (inbound > 0 && stock > inbound * 0.5) return 'high';
  if (inbound > 0 && stock > inbound * 0.28) return 'watch';
  return 'safe';
}

/**
 * 一次性计算看板所需全部指标。
 * @param {object} input
 * @param {Array}  input.rows     PO 行
 * @param {Array}  input.dealers  经销商
 * @param {Array}  input.stores   门店
 * @param {Array}  input.smove    门店配货/库存（字段 sku/store/alloc/stock）
 * @param {Array}  input.daily    每日零售（字段 date/store/sku/qty）
 * @param {number} input.win      日均零售窗口，默认 7
 * @param {string} input.today    基准日 YYYY-MM-DD，默认今天
 */
export function computeDashboard(input = {}) {
  const {
    rows = [], dealers = [], stores = [], smove = [], daily = [],
    win = WIN_DAYS, today = shiftDay(new Date().toISOString().slice(0, 10), 0)
  } = input;

  const t = totals(rows);
  const alloc = smove.reduce((s, m) => s + n(m.alloc), 0);
  const retail = daily.reduce((s, d) => s + n(d.qty), 0);
  const avg = dailyAvg(daily, win, today);
  const central = t.instock - t.wholesale - alloc;
  const ibd = dealerStock(dealers);

  const enrichedRows = rows.map((r) => {
    const rowAlloc = allocTotal(r.id, smove);
    const rowRetail = retailTotal(r.id, daily);
    const rowAvg = dailyAvg(
      daily.filter((d) => d.sku === r.id), win, today
    );
    const cstock = cstockOf(r, smove);
    const stage = stageCode(r, { alloc: rowAlloc, retail: rowRetail, today, smove });
    const risk = riskOf(r, {
      alloc: rowAlloc, retail: rowRetail, avg: rowAvg, today, smove
    });
    return {
      ...r,
      alloc: rowAlloc,
      retail: rowRetail,
      avg: rowAvg,
      cstock,
      stage,
      risk
    };
  });

  const enrichedStores = stores.map((s) => {
    const sAlloc = smove
      .filter((m) => m.store === s.id)
      .reduce((sum, m) => sum + n(m.alloc), 0);
    const sStock = branchStock(s.id, smove);
    const sRetail = branchRetail(s.id, daily);
    const sWinRetail = daily
      .filter((d) => d.store === s.id && d.date > shiftDay(today, -win) && d.date <= today)
      .reduce((sum, d) => sum + n(d.qty), 0);
    const sAvg = sWinRetail / win;
    const dos = sAvg > 0 ? sStock / sAvg : null;
    return { ...s, alloc: sAlloc, stock: sStock, retail: sRetail, winRetail: sWinRetail, avg: sAvg, dos };
  });

  const enrichedDealers = dealers.map((d) => ({
    ...d,
    risk: dealerRisk(d)
  }));

  const counts = {
    late: enrichedRows.filter((r) => r.stage === 'late').length,
    mismatch: enrichedRows.filter((r) => r.stage === 'mismatch').length,
    negative: enrichedRows.filter((r) => r.stage === 'negative').length,
    noSale: enrichedRows.filter((r) => r.stage === 'nosale').length,
    low: enrichedRows.filter((r) => r.stage === 'low').length,
    high: enrichedRows.filter((r) => r.risk === 'high').length,
    watch: enrichedRows.filter((r) => r.risk === 'watch').length
  };

  return {
    today,
    win,
    kpi: {
      ...t,
      transit: Math.max(0, t.sailed - t.arrived),
      atport: Math.max(0, t.arrived - t.instock),
      alloc,
      retail,
      daily: avg,
      rate: t.instock > 0 ? t.wholesale / t.instock : 0,
      sellThrough: alloc > 0 ? retail / alloc : 0,
      central,
      dealerStock: ibd
    },
    rows: enrichedRows,
    stores: enrichedStores,
    dealers: enrichedDealers,
    counts
  };
}

export default computeDashboard;
