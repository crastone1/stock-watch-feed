#!/usr/bin/env node
/**
 * GitHub Actions 云端 0 积分自动更新脚本：
 * 从腾讯免费行情接口 qt.gtimg.cn 拉取 24 只核心代理宽基 ETF 最新份额(idx 72)与净值(idx 81)，
 * 自动增量追加或更新 etf-flow/weekly.json。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FEED_PATH = path.resolve(__dirname, '..', 'etf-flow', 'weekly.json');
const GROUPS = ['沪深300', '上证50', '中证500', '中证1000', '创业板', '科创50', '其他'];

function getIsoWeekKey(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const day = dt.getUTCDay() || 7;
  dt.setUTCDate(dt.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(dt.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((dt - yearStart) / 86400000 + 1) / 7);
  return `${dt.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

function parseTradeDate(rawTs) {
  const digits = String(rawTs || '').replace(/\D/g, '');
  if (digits.length >= 8) {
    return `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`;
  }
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

const round1 = (n) => Math.round(n * 10) / 10;
const round2 = (n) => Math.round(n * 100) / 100;

async function main() {
  const current = JSON.parse(fs.readFileSync(FEED_PATH, 'utf8'));
  const qqCodes = current.etfs.map((e) => e.qqCode).join(',');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);

  let text = '';
  try {
    const res = await fetch(`https://qt.gtimg.cn/q=${qqCodes}`, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    text = new TextDecoder('gb18030').decode(await res.arrayBuffer());
  } finally {
    clearTimeout(timer);
  }

  const map = new Map();
  let sampleDate = '';
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/v_([a-z]{2}\d{6})="([^"]+)"/);
    if (!m) continue;
    const parts = m[2].split('~');
    const shares = Number(parts[72]);
    const nav = Number(parts[81]);
    if (!sampleDate && parts[30]) sampleDate = parseTradeDate(parts[30]);
    if (Number.isFinite(shares) && shares > 0 && Number.isFinite(nav) && nav > 0) {
      map.set(m[1], { shares, nav });
    }
  }

  if (map.size < current.etfs.length) {
    throw new Error(`部分 ETF 数据缺失 (${map.size}/${current.etfs.length})`);
  }

  const isIdentical = current.etfs.every((e) => {
    const snap = map.get(e.qqCode);
    return snap.shares === e.shares && Math.abs(snap.nav - e.nav) < 1e-6;
  });

  if (isIdentical) {
    console.log(`与最新期 (${current.latestDate}) 一致，跳过写入。`);
    return;
  }

  const newDate = sampleDate || current.latestDate;
  const lastWeek = current.weeks[current.weeks.length - 1];
  const sameIsoWeek = getIsoWeekKey(newDate) === getIsoWeekKey(lastWeek.date);

  const nextEtfs = current.etfs.map((e) => {
    const snap = map.get(e.qqCode);
    const baseShares = sameIsoWeek ? e.prevShares : e.shares;
    const baseNav = sameIsoWeek ? e.prevNav : e.nav;
    const aum = round2((snap.shares * snap.nav) / 1e8);
    const weekFlow = round2(((snap.shares - baseShares) * ((snap.nav + baseNav) / 2)) / 1e8);
    const weekShareChange = round2((snap.shares - baseShares) / 1e8);
    return {
      ...e,
      shares: snap.shares,
      nav: snap.nav,
      aum,
      prevShares: baseShares,
      prevNav: baseNav,
      weekFlow,
      weekShareChange,
    };
  });

  const grpAum = {};
  const grpFlow = {};
  for (const g of GROUPS) {
    const list = nextEtfs.filter((e) => e.group === g);
    grpAum[g] = round1(list.reduce((acc, x) => acc + x.aum, 0));
    grpFlow[g] = round1(list.reduce((acc, x) => acc + x.weekFlow, 0));
  }
  const totalAum = round1(nextEtfs.reduce((acc, x) => acc + x.aum, 0));
  const netFlow = round1(Object.values(grpFlow).reduce((acc, x) => acc + x, 0));

  const nextPoint = { date: newDate, totalAum, netFlow, grpAum, grpFlow };
  const nextWeeks = [...current.weeks];
  if (sameIsoWeek) {
    nextWeeks[nextWeeks.length - 1] = nextPoint;
  } else {
    nextWeeks.push(nextPoint);
  }

  const nextPayload = {
    ...current,
    updatedAt: Date.now(),
    latestDate: newDate,
    weeks: nextWeeks,
    etfs: nextEtfs,
  };

  fs.writeFileSync(FEED_PATH, `${JSON.stringify(nextPayload, null, 2)}\n`, 'utf8');
  console.log(`[${sameIsoWeek ? '更新本周' : '新增周度'}] ${newDate} | 总规模 ${totalAum}亿 | 周净流 ${netFlow >= 0 ? '+' : ''}${netFlow}亿`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
