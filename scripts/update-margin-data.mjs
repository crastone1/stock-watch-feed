#!/usr/bin/env node
/**
 * 公开数据仓库（stock-watch-feed）专用自动更新脚本：
 *   直接增量更新 margin/daily.json（无损保留所有历史已归档的维保比例）
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const FEED_DIR = path.join(ROOT_DIR, 'margin');
const FEED_PATH = path.join(FEED_DIR, 'daily.json');

const MAX_KEEP_DAYS = 300;
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

function round2(n) {
  return Math.round(n * 100) / 100;
}

async function fetchWithTimeout(url, timeoutMs = 15000, headers = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, ...headers },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} (${url})`);
    return res;
  } finally {
    clearTimeout(timer);
  }
}

function unzipEntries(buf) {
  const entries = new Map();
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65558); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('Invalid ZIP/XLSX: EOCD not found');

  const cdCount = buf.readUInt16LE(eocdOffset + 10);
  let ptr = buf.readUInt32LE(eocdOffset + 16);

  for (let i = 0; i < cdCount; i++) {
    if (buf.readUInt32LE(ptr) !== 0x02014b50) break;
    const method = buf.readUInt16LE(ptr + 10);
    const compSize = buf.readUInt32LE(ptr + 20);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localHeaderOffset = buf.readUInt32LE(ptr + 42);
    const fileName = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    ptr += 46 + nameLen + extraLen + commentLen;

    if (buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;
    const lNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    const compData = buf.subarray(dataStart, dataStart + compSize);

    let raw;
    if (method === 0) raw = compData;
    else if (method === 8) raw = zlib.inflateRawSync(compData);
    else continue;
    entries.set(fileName, raw.toString('utf8'));
  }
  return entries;
}

function decodeXmlEntities(str) {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function parseCsdataXlsx(buf, fallbackDate) {
  const entries = unzipEntries(buf);
  const sharedStrings = [];
  const ssXml = entries.get('xl/sharedStrings.xml');
  if (ssXml) {
    for (const m of ssXml.matchAll(/<si>([\s\S]*?)<\/si>/g)) {
      const texts = [];
      for (const t of m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)) {
        texts.push(decodeXmlEntities(t[1]));
      }
      sharedStrings.push(texts.join(''));
    }
  }

  const sheetKey = [...entries.keys()].find((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k));
  if (!sheetKey) throw new Error('XLSX 中未找到 worksheet');
  const sheetXml = entries.get(sheetKey);

  const rows = [];
  for (const rm of sheetXml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
    const vals = [];
    for (const cm of rm[1].matchAll(/<c([^/>]*)>([\s\S]*?)<\/c>/g)) {
      const attrs = cm[1];
      const vMatch = cm[2].match(/<v>([\s\S]*?)<\/v>/);
      if (!vMatch) continue;
      const isShared = /\bt="s"/.test(attrs);
      const val = isShared ? sharedStrings[Number(vMatch[1])] ?? '' : vMatch[1];
      vals.push(String(val).trim());
    }
    if (vals.length) rows.push(vals);
  }

  const kv = new Map();
  let excelDateSerial = null;
  for (const r of rows) {
    if (r[0] === '统计指标' && r[1] && Number.isFinite(Number(r[1]))) {
      excelDateSerial = Number(r[1]);
    }
    if (r.length >= 2) {
      kv.set(r[r.length - 2], r[r.length - 1]);
    }
  }

  let dateStr = fallbackDate;
  if (!dateStr && excelDateSerial && excelDateSerial > 40000) {
    const ms = Math.round((excelDateSerial - 25569) * 86400 * 1000);
    dateStr = new Date(ms).toISOString().slice(0, 10);
  }

  const num = (key) => {
    const v = Number(kv.get(key));
    return Number.isFinite(v) ? v : null;
  };

  const collateralRaw = num('平均维持担保比例');
  const marginTradeAmount = num('融资融券交易额（亿）');
  const rzBuyAmount = num('融资买入额（亿）');
  const rqSellAmount = num('融券卖出额（亿）');
  const tradeShareRaw = num('两融交易额占A股交易额比重');
  const marginBalance = num('融资融券余额（亿）');
  const debtInvestors = num('有融资融券负债的投资者数量（名）');

  if (!dateStr || collateralRaw === null || marginTradeAmount === null || tradeShareRaw === null) {
    return null;
  }

  const collateralRatio = collateralRaw < 20 ? round2(collateralRaw * 100) : round2(collateralRaw);
  const tradeSharePct = tradeShareRaw < 1 ? round2(tradeShareRaw * 100) : round2(tradeShareRaw);

  return {
    date: dateStr,
    collateralRatio,
    marginTradeAmount: round2(marginTradeAmount),
    rzBuyAmount: rzBuyAmount !== null ? round2(rzBuyAmount) : round2(marginTradeAmount),
    rqSellAmount: rqSellAmount !== null ? round2(rqSellAmount) : null,
    tradeSharePct,
    marginBalance: marginBalance !== null ? round2(marginBalance) : 0,
    debtInvestorsWan: debtInvestors !== null ? round2(debtInvestors / 10000) : null,
    source: 'csdata',
  };
}

async function fetchCsdataLatestRecords() {
  const base = 'https://www.csdata.cn';
  const candidatePages = ['/', '/cmsmc/index/index.html'];
  const xlsxMap = new Map();

  for (const p of candidatePages) {
    try {
      const res = await fetchWithTimeout(base + p, 12000);
      const html = await res.text();
      for (const m of html.matchAll(
        /<a[^>]+href=["']([^"']+\.xlsx?)["'][^>]*>([\s\S]*?)<\/a>/gi
      )) {
        const href = m[1];
        const dm = m[0].match(/融资融券市场每日数据统计\s*(\d{8})/);
        if (!dm) continue;
        const d = `${dm[1].slice(0, 4)}-${dm[1].slice(4, 6)}-${dm[1].slice(6, 8)}`;
        const fullUrl = href.startsWith('http') ? href : base + href;
        if (!xlsxMap.has(d)) xlsxMap.set(d, fullUrl);
      }
    } catch (err) {
      console.warn(`[csdata] 读取 ${p} 失败:`, err.message);
    }
  }

  const results = [];
  for (const [dateStr, url] of xlsxMap.entries()) {
    try {
      const res = await fetchWithTimeout(url, 15000);
      const buf = Buffer.from(await res.arrayBuffer());
      const parsed = parseCsdataXlsx(buf, dateStr);
      if (parsed) {
        results.push(parsed);
        console.log(
          `[csdata] 解析成功 ${parsed.date}: 维保 ${parsed.collateralRatio}% | 两融交易 ${parsed.marginTradeAmount}亿 | 占比 ${parsed.tradeSharePct}%`
        );
      }
    } catch (err) {
      console.warn(`[csdata] 解析 ${dateStr} 失败:`, err.message);
    }
  }
  return results;
}

async function fetchIndexTurnoverMap(limit = 320) {
  const loadQQ = async (qqCode) => {
    const url = `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get?param=${qqCode},day,,,${limit},qfq`;
    const res = await fetchWithTimeout(url, 15000);
    const json = await res.json();
    const rows = json?.data?.[qqCode]?.day || json?.data?.[qqCode]?.qfqday || [];
    const map = new Map();
    for (const r of rows) {
      const amtYuan = Number(r[8]) * 10000;
      if (r[0] && Number.isFinite(amtYuan) && amtYuan > 0) {
        map.set(r[0], amtYuan);
      }
    }
    return map;
  };

  const [shMap, szMap] = await Promise.all([loadQQ('sh000001'), loadQQ('sz399106')]);
  const totalMap = new Map();
  for (const [dt, shAmt] of shMap.entries()) {
    const szAmt = szMap.get(dt);
    if (szAmt) totalMap.set(dt, shAmt + szAmt);
  }
  return totalMap;
}

async function fetchEastmoneyMarginHistory(pageSize = 260) {
  const url = `https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPTA_RZRQ_LSHJ&columns=DIM_DATE,RZMRE,RZRQYE,RZJME&pageNumber=1&pageSize=${pageSize}&sortColumns=DIM_DATE&sortTypes=-1`;
  const res = await fetchWithTimeout(url, 15000);
  const json = await res.json();
  const rows = json?.result?.data || [];
  return rows
    .filter((r) => r.DIM_DATE && Number.isFinite(Number(r.RZMRE)) && Number.isFinite(Number(r.RZRQYE)))
    .map((r) => ({
      date: String(r.DIM_DATE).slice(0, 10),
      rzBuyYuan: Number(r.RZMRE),
      marginBalanceYi: round2(Number(r.RZRQYE) / 1e8),
      rzNetBuyYi: Number.isFinite(Number(r.RZJME)) ? round2(Number(r.RZJME) / 1e8) : null,
    }));
}

async function main() {
  const recordMap = new Map();
  let prevPayload = null;
  if (fs.existsSync(FEED_PATH)) {
    prevPayload = JSON.parse(fs.readFileSync(FEED_PATH, 'utf8'));
    for (const pt of prevPayload.days || []) {
      if (pt?.date) recordMap.set(pt.date, { ...pt });
    }
  }

  const [emRows, turnoverMap, csdataRecords] = await Promise.all([
    fetchEastmoneyMarginHistory(260).catch((e) => {
      console.warn('[eastmoney] 失败:', e.message);
      return [];
    }),
    fetchIndexTurnoverMap(320).catch((e) => {
      console.warn('[qq] 失败:', e.message);
      return new Map();
    }),
    fetchCsdataLatestRecords(),
  ]);

  for (const row of emRows) {
    const totalAmtYuan = turnoverMap.get(row.date);
    const prev = recordMap.get(row.date);
    const rzBuyYi = round2(row.rzBuyYuan / 1e8);
    const calcShare =
      totalAmtYuan && totalAmtYuan > 0 ? round2((row.rzBuyYuan / totalAmtYuan) * 100) : null;

    if (prev && prev.source === 'csdata') {
      recordMap.set(row.date, {
        ...prev,
        rzNetBuy: row.rzNetBuyYi ?? prev.rzNetBuy ?? null,
      });
    } else if (calcShare !== null) {
      recordMap.set(row.date, {
        date: row.date,
        collateralRatio: prev?.collateralRatio ?? null,
        marginTradeAmount: rzBuyYi,
        rzBuyAmount: rzBuyYi,
        rqSellAmount: prev?.rqSellAmount ?? null,
        tradeSharePct: calcShare,
        marginBalance: row.marginBalanceYi,
        rzNetBuy: row.rzNetBuyYi,
        debtInvestorsWan: prev?.debtInvestorsWan ?? null,
        source: prev?.source === 'csdata' ? 'csdata' : 'exchange',
      });
    }
  }

  for (const cs of csdataRecords) {
    const prev = recordMap.get(cs.date);
    recordMap.set(cs.date, {
      ...prev,
      ...cs,
      rzNetBuy: prev?.rzNetBuy ?? null,
    });
  }

  const days = [...recordMap.values()]
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(-MAX_KEEP_DAYS);

  if (!days.length) {
    throw new Error('未能获取到任何有效的两融日频数据');
  }

  // 若数据内容与之前完全一致，不刷新 updatedAt 避免产生无意义 commit
  if (prevPayload && JSON.stringify(prevPayload.days) === JSON.stringify(days)) {
    console.log(`数据与当前最新期 (${prevPayload.latestDate}) 完全一致，跳过写入。`);
    return;
  }

  const latestDay = days[days.length - 1];
  const latestCollateralDay = [...days].reverse().find((d) => d.collateralRatio !== null) || null;
  const payload = {
    version: 1,
    updatedAt: Date.now(),
    latestDate: latestDay.date,
    latestCollateralDate: latestCollateralDay?.date ?? null,
    sourceNote: '中证数据官网(csdata.cn) T+1官方原表自动滚存 + 交易所两融汇总近1年历史',
    days,
  };

  fs.mkdirSync(FEED_DIR, { recursive: true });
  fs.writeFileSync(FEED_PATH, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(
    `已更新 margin/daily.json：共 ${days.length} 日 | 最新 ${latestDay.date} | 维保 ${
      latestCollateralDay ? `${latestCollateralDay.collateralRatio}%` : '--'
    } | 占比 ${latestDay.tradeSharePct}%`
  );
}

main().catch((err) => {
  console.error('更新失败:', err);
  process.exit(1);
});
