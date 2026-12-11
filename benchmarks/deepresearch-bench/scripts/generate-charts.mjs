#!/usr/bin/env node
/**
 * Generate publication-grade SVG charts for EvoCrew's DeepResearch Bench evaluation
 * from local JSON/CSV artifacts in `../results/` (those score trails are intentionally
 * NOT shipped in this open-source repository; keep them locally if you regenerate charts).
 *
 * Usage:
 *   node benchmarks/deepresearch-bench/scripts/generate-charts.mjs
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(scriptDir, '..');
const resultsDir = resolve(rootDir, 'results');
const chartsDir = resolve(rootDir, 'charts');

const pairStats = JSON.parse(readFileSync(resolve(resultsDir, 'ablation12-pair-stats.json'), 'utf8'));
const evolutionCsv = readFileSync(resolve(resultsDir, 'all100-evolution.csv'), 'utf8').trim().split('\n').slice(1);

const FONT_SANS = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, Helvetica, Arial, sans-serif";
const FONT_MONO = "'SF Mono', ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function fmtSigned(n) {
  return `${n > 0 ? '+' : ''}${n.toFixed(2)}`;
}

// ============================================================================
// Chart 1: Paired Ablation Forest Plot (N=12, Bootstrap 95% CI)
// ============================================================================
function buildAblationForestSvg() {
  const W = 1120;
  const H = 430;
  const panels = [
    { key: 'warm-pi', title: 'Total Architecture Gain', sub: 'fanout-warm − pi-single' },
    { key: 'cold-pi', title: 'Static Multi-Agent Fan-out', sub: 'fanout-cold − pi-single' },
    { key: 'warm-cold', title: 'Self-Evolution & Dream', sub: 'fanout-warm − fanout-cold' },
  ];
  const dims = [
    { key: 'overall_score', label: 'Overall RACE', bold: true },
    { key: 'comprehensiveness', label: 'Comprehensiveness', bold: false },
    { key: 'insight', label: 'Insight', bold: false },
    { key: 'instruction_following', label: 'Instruction Follow.', bold: false },
    { key: 'readability', label: 'Readability', bold: false },
  ];

  const leftLabelW = 165;
  const panelGap = 24;
  const rightPad = 24;
  const panelW = (W - leftLabelW - rightPad - panelGap * 2) / 3;
  const topHeader = 96;
  const rowH = 52;
  const plotLeftPad = 14;
  const plotRightPad = 94;
  const plotW = panelW - plotLeftPad - plotRightPad;

  const minV = -3.2;
  const maxV = 3.2;
  const xFor = (v, px) => px + plotLeftPad + ((v - minV) / (maxV - minV)) * plotW;

  const out = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="EvoCrew DeepResearch Bench 12-Task Paired Ablation with Bootstrap 95% CI">`);
  out.push(`  <defs>`);
  out.push(`    <style>`);
  out.push(`      text { font-family: ${FONT_SANS}; }`);
  out.push(`      .mono { font-family: ${FONT_MONO}; }`);
  out.push(`    </style>`);
  out.push(`  </defs>`);
  out.push(`  <rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="14" fill="#FFFFFF" stroke="#E2E8F0"/>`);

  // Header
  out.push(`  <text x="28" y="36" font-size="18" font-weight="700" fill="#0F172A">DeepResearch Bench Paired Ablation (N = 12 Stratified Anchors)</text>`);
  out.push(`  <text x="28" y="58" font-size="12.5" fill="#475569">Paired delta in percentage points (pp) with 95% bootstrap confidence intervals · Same base model (deepseek-v4.1-flash), search tool &amp; prompt contract · Official GPT-5.5 RACE judge</text>`);

  // Legend
  const ly = 36;
  out.push(`  <circle cx="${W - 395}" cy="${ly - 4}" r="4.5" fill="#059669"/>`);
  out.push(`  <text x="${W - 384}" y="${ly}" font-size="11.5" fill="#334155">CI &gt; 0 (Gain)</text>`);
  out.push(`  <circle cx="${W - 278}" cy="${ly - 4}" r="4.5" fill="#4F46E5"/>`);
  out.push(`  <text x="${W - 267}" y="${ly}" font-size="11.5" fill="#334155">CI spans 0</text>`);
  out.push(`  <circle cx="${W - 178}" cy="${ly - 4}" r="4.5" fill="#DC2626"/>`);
  out.push(`  <text x="${W - 167}" y="${ly}" font-size="11.5" fill="#334155">CI &lt; 0 (Trade-off)</text>`);

  // Row zebra & labels
  dims.forEach((d, rIdx) => {
    const ry = topHeader + rIdx * rowH;
    if (rIdx % 2 === 0) {
      out.push(`  <rect x="20" y="${ry + 6}" width="${W - 40}" height="${rowH - 8}" rx="8" fill="#F8FAFC"/>`);
    }
    out.push(`  <text x="32" y="${ry + 33}" font-size="13" font-weight="${d.bold ? '700' : '500'}" fill="${d.bold ? '#0F172A' : '#334155'}">${esc(d.label)}</text>`);
  });

  // Panels
  panels.forEach((p, pIdx) => {
    const px = leftLabelW + pIdx * (panelW + panelGap);
    const data = pairStats.pairs[p.key];

    // Panel header
    out.push(`  <text x="${px + plotLeftPad}" y="80" font-size="13.5" font-weight="700" fill="#0F172A">${esc(p.title)}</text>`);
    out.push(`  <text x="${px + plotLeftPad}" y="95" font-size="11" class="mono" fill="#64748B">${esc(p.sub)}</text>`);

    // Vertical grid lines
    const ticks = [-3, -2, -1, 0, 1, 2, 3];
    const plotTop = topHeader + 8;
    const plotBottom = topHeader + dims.length * rowH - 2;
    ticks.forEach((t) => {
      const gx = xFor(t, px);
      const isZero = t === 0;
      out.push(`  <line x1="${gx.toFixed(1)}" y1="${plotTop}" x2="${gx.toFixed(1)}" y2="${plotBottom}" stroke="${isZero ? '#94A3B8' : '#E2E8F0'}" stroke-width="${isZero ? '1.4' : '1'}" ${isZero ? 'stroke-dasharray="4 3"' : ''}/>`);
      out.push(`  <text x="${gx.toFixed(1)}" y="${plotBottom + 18}" text-anchor="middle" font-size="10.5" class="mono" fill="${isZero ? '#334155' : '#94A3B8'}">${t > 0 ? `+${t}` : t}</text>`);
    });

    // Data points
    dims.forEach((d, rIdx) => {
      const item = data[d.key];
      const cy = topHeader + rIdx * rowH + 28;
      const [lo, hi] = item.ci;
      const delta = item.delta;
      const [w, l, t] = item.wlt;

      let color = '#4F46E5';
      if (lo > 0) color = '#059669';
      else if (hi < 0) color = '#DC2626';

      const xLo = xFor(lo, px);
      const xHi = xFor(hi, px);
      const xMid = xFor(delta, px);

      // CI bar
      out.push(`  <line x1="${xLo.toFixed(1)}" y1="${cy}" x2="${xHi.toFixed(1)}" y2="${cy}" stroke="${color}" stroke-width="2.5" stroke-linecap="round" opacity="0.88"/>`);
      out.push(`  <line x1="${xLo.toFixed(1)}" y1="${cy - 4.5}" x2="${xLo.toFixed(1)}" y2="${cy + 4.5}" stroke="${color}" stroke-width="1.8"/>`);
      out.push(`  <line x1="${xHi.toFixed(1)}" y1="${cy - 4.5}" x2="${xHi.toFixed(1)}" y2="${cy + 4.5}" stroke="${color}" stroke-width="1.8"/>`);
      out.push(`  <circle cx="${xMid.toFixed(1)}" cy="${cy}" r="${d.bold ? '5.5' : '4.6'}" fill="${color}" stroke="#FFFFFF" stroke-width="1.5"/>`);

      // Value & W/L/T label
      const tx = px + plotLeftPad + plotW + 10;
      out.push(`  <text x="${tx.toFixed(1)}" y="${cy - 1}" font-size="12" font-weight="700" class="mono" fill="${color}">${esc(fmtSigned(delta))}pp</text>`);
      out.push(`  <text x="${tx.toFixed(1)}" y="${cy + 13}" font-size="10.2" class="mono" fill="#64748B">${w}W/${l}L/${t}T</text>`);
    });
  });

  // Footer note
  out.push(`  <text x="28" y="${H - 18}" font-size="11" fill="#64748B">Win/Loss/Tie (W/L/T) threshold: ±0.05pp. Positive gain concentrates in Insight (+2.30pp) &amp; Comprehensiveness (+1.91pp); Readability (−1.62pp) reflects length/density trade-off.</text>`);
  out.push(`</svg>`);
  return out.join('\n') + '\n';
}

// ============================================================================
// Chart 2: Quality × Speed × Evidence Breadth Comparison (3 Arms, N=12)
// ============================================================================
function buildEfficiencyVsQualitySvg() {
  const W = 1120;
  const H = 360;
  const arms = [
    { id: 'warm', label: 'EvoCrew (Warm)', sub: 'Skills + Dream', color: '#4F46E5', bg: '#EEF2FF' },
    { id: 'cold', label: 'EvoCrew (Cold)', sub: 'No Memory', color: '#D97706', bg: '#FEF3C7' },
    { id: 'pi', label: 'Single Pi', sub: '1-Session Base', color: '#64748B', bg: '#F1F5F9' },
  ];

  const panels = [
    {
      title: 'RACE Insight & Overall (%)',
      subtitle: 'Higher is better · Official GPT-5.5 judge',
      maxVal: 60,
      minVal: 48,
      unit: '%',
      badge: '+1.79pp Insight',
      badgeColor: '#059669',
      badgeBg: '#ECFDF5',
      values: [
        { primary: pairStats.pairs['warm-pi'].insight.mean_a, secondary: pairStats.pairs['warm-pi'].overall_score.mean_a, text: '57.27% ins · 55.69% ov' },
        { primary: pairStats.pairs['cold-pi'].insight.mean_a, secondary: pairStats.pairs['cold-pi'].overall_score.mean_a, text: '56.43% ins · 55.19% ov' },
        { primary: pairStats.pairs['warm-pi'].insight.mean_b, secondary: pairStats.pairs['warm-pi'].overall_score.mean_b, text: '55.47% ins · 54.77% ov' },
      ],
    },
    {
      title: 'Mean Wall-Clock Time (min / task)',
      subtitle: 'Lower is faster · Same concurrency budget',
      maxVal: 55,
      minVal: 0,
      unit: 'm',
      badge: '1.78× faster than Cold',
      badgeColor: '#4F46E5',
      badgeBg: '#EEF2FF',
      values: [
        { primary: pairStats.eff.warm.wall_mean, text: `${pairStats.eff.warm.wall_mean.toFixed(1)} min` },
        { primary: pairStats.eff.cold.wall_mean, text: `${pairStats.eff.cold.wall_mean.toFixed(1)} min` },
        { primary: pairStats.eff.pi.wall_mean, text: `${pairStats.eff.pi.wall_mean.toFixed(1)} min` },
      ],
    },
    {
      title: 'Evidence Breadth (Unique URLs / report)',
      subtitle: 'Higher = wider verifiable sourcing',
      maxVal: 108,
      minVal: 0,
      unit: '',
      badge: '2.51× sources vs Single',
      badgeColor: '#059669',
      badgeBg: '#ECFDF5',
      values: [
        { primary: pairStats.cite.warm.uniq_mean, text: `${pairStats.cite.warm.uniq_mean.toFixed(1)} URLs (${pairStats.cite.warm.inline_mean.toFixed(0)} links)` },
        { primary: pairStats.cite.cold.uniq_mean, text: `${pairStats.cite.cold.uniq_mean.toFixed(1)} URLs (${pairStats.cite.cold.inline_mean.toFixed(0)} links)` },
        { primary: pairStats.cite.pi.uniq_mean, text: `${pairStats.cite.pi.uniq_mean.toFixed(1)} URLs (${pairStats.cite.pi.inline_mean.toFixed(0)} links)` },
      ],
    },
  ];

  const padX = 28;
  const gap = 22;
  const cardW = (W - padX * 2 - gap * 2) / 3;
  const cardY = 84;
  const cardH = 236;

  const out = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Quality, Speed, and Evidence Breadth across EvoCrew Warm, EvoCrew Cold, and Single Pi">`);
  out.push(`  <defs><style>text { font-family: ${FONT_SANS}; } .mono { font-family: ${FONT_MONO}; }</style></defs>`);
  out.push(`  <rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="14" fill="#FFFFFF" stroke="#E2E8F0"/>`);

  out.push(`  <text x="28" y="36" font-size="18" font-weight="700" fill="#0F172A">Quality, Execution Efficiency &amp; Sourcing Breadth (N = 12 Ablation)</text>`);
  out.push(`  <text x="28" y="58" font-size="12.5" fill="#475569">Cross-project memory compounds primarily into execution speed (46.2 → 26.0 min) and deeper verifiable sourcing while lifting Insight</text>`);

  panels.forEach((p, idx) => {
    const cx = padX + idx * (cardW + gap);
    out.push(`  <rect x="${cx.toFixed(1)}" y="${cardY}" width="${cardW.toFixed(1)}" height="${cardH}" rx="12" fill="#F8FAFC" stroke="#E2E8F0"/>`);
    out.push(`  <text x="${(cx + 18).toFixed(1)}" y="${cardY + 28}" font-size="13.5" font-weight="700" fill="#0F172A">${esc(p.title)}</text>`);
    out.push(`  <text x="${(cx + 18).toFixed(1)}" y="${cardY + 46}" font-size="11" fill="#64748B">${esc(p.subtitle)}</text>`);

    // Highlight pill
    const pillW = p.badge.length * 6.9 + 18;
    out.push(`  <rect x="${(cx + 18).toFixed(1)}" y="${cardY + 56}" width="${pillW.toFixed(1)}" height="22" rx="11" fill="${p.badgeBg}"/>`);
    out.push(`  <text x="${(cx + 27).toFixed(1)}" y="${cardY + 71}" font-size="11" font-weight="600" fill="${p.badgeColor}">${esc(p.badge)}</text>`);

    const barAreaX = cx + 18;
    const barMaxW = cardW - 36;
    arms.forEach((arm, aIdx) => {
      const yBase = cardY + 104 + aIdx * 44;
      const val = p.values[aIdx];
      const ratio = Math.max(0.06, Math.min(1, (val.primary - p.minVal) / (p.maxVal - p.minVal)));
      const bw = ratio * barMaxW;

      out.push(`  <text x="${barAreaX.toFixed(1)}" y="${yBase}" font-size="11.5" font-weight="600" fill="#1E293B">${esc(arm.label)}</text>`);
      out.push(`  <text x="${(barAreaX + barMaxW).toFixed(1)}" y="${yBase}" text-anchor="end" font-size="11" font-weight="600" class="mono" fill="${arm.color}">${esc(val.text)}</text>`);
      out.push(`  <rect x="${barAreaX.toFixed(1)}" y="${yBase + 7}" width="${barMaxW.toFixed(1)}" height="12" rx="6" fill="#E2E8F0"/>`);
      out.push(`  <rect x="${barAreaX.toFixed(1)}" y="${yBase + 7}" width="${bw.toFixed(1)}" height="12" rx="6" fill="${arm.color}"/>`);
      if (val.secondary !== undefined) {
        const secRatio = Math.max(0.04, Math.min(1, (val.secondary - p.minVal) / (p.maxVal - p.minVal)));
        const sx = barAreaX + secRatio * barMaxW;
        out.push(`  <line x1="${sx.toFixed(1)}" y1="${yBase + 5}" x2="${sx.toFixed(1)}" y2="${yBase + 21}" stroke="#0F172A" stroke-width="2" stroke-linecap="round"/>`);
      }
    });
  });

  out.push(`  <text x="28" y="${H - 16}" font-size="11" fill="#64748B">Note: Bar width in Panel 1 encodes Insight score; vertical marker denotes Overall RACE score. Untuned zero-start v0.1 baseline (deepseek-v4.1-flash); full 100-task mean: 56.08%.</text>`);
  out.push(`</svg>`);
  return out.join('\n') + '\n';
}

// ============================================================================
// Chart 3: 100-Task Longitudinal Self-Evolution & Bounded Playbook Convergence
// ============================================================================
function buildEvolutionSvg() {
  const W = 1120;
  const H = 410;
  const rows = evolutionCsv.map((line) => {
    const parts = line.split(',');
    return {
      seq: Number(parts[0]),
      id: Number(parts[1]),
      specialists: Number(parts[3]),
      skills: Number(parts[5]),
      playbook: Number(parts[6]),
      reworks: Number(parts[11]),
    };
  }).sort((a, b) => a.seq - b.seq);

  const left = 72;
  const right = 82;
  const top = 114;
  const bottom = 74;
  const plotW = W - left - right;
  const plotH = H - top - bottom;

  const maxSkills = 620;
  const maxPlaybook = 2100;
  const xFor = (seq) => left + ((seq - 1) / 99) * plotW;
  const ySkills = (s) => top + plotH - (s / maxSkills) * plotH;
  const yPlaybook = (c) => top + plotH - (c / maxPlaybook) * plotH;

  const skillPts = rows.map((r) => `${xFor(r.seq).toFixed(1)},${ySkills(r.skills).toFixed(1)}`).join(' ');
  const skillArea = `${xFor(rows[0].seq).toFixed(1)},${(top + plotH).toFixed(1)} ${skillPts} ${xFor(rows[rows.length - 1].seq).toFixed(1)},${(top + plotH).toFixed(1)}`;
  const pbPts = rows.map((r) => `${xFor(r.seq).toFixed(1)},${yPlaybook(r.playbook).toFixed(1)}`).join(' ');

  const out = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="100-Task Longitudinal Evolution: Skills Growth vs Bounded Team Playbook">`);
  out.push(`  <defs>`);
  out.push(`    <style>text { font-family: ${FONT_SANS}; } .mono { font-family: ${FONT_MONO}; }</style>`);
  out.push(`    <linearGradient id="skillGrad" x1="0" y1="0" x2="0" y2="1">`);
  out.push(`      <stop offset="0%" stop-color="#4F46E5" stop-opacity="0.22"/>`);
  out.push(`      <stop offset="100%" stop-color="#4F46E5" stop-opacity="0.02"/>`);
  out.push(`    </linearGradient>`);
  out.push(`  </defs>`);
  out.push(`  <rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="14" fill="#FFFFFF" stroke="#E2E8F0"/>`);

  // Header
  out.push(`  <text x="28" y="36" font-size="18" font-weight="700" fill="#0F172A">100-Task Evolution: Bounded Playbook Worked — Skill Governance Still Open</text>`);
  out.push(`  <text x="28" y="57" font-size="12.5" fill="#475569">Zero-start untuned v0.1 run: Team Playbook stayed bounded (~600–980 chars), while unpruned personal skills grew linearly (3 → 584)</text>`);

  // Legend row cleanly placed below subtitle
  out.push(`  <line x1="28" y1="80" x2="50" y2="80" stroke="#4F46E5" stroke-width="3"/>`);
  out.push(`  <text x="58" y="84" font-size="11.5" font-weight="500" fill="#334155">Personal Skills (3 → 584, unpruned in v0.1)</text>`);
  out.push(`  <line x1="322" y1="80" x2="344" y2="80" stroke="#059669" stroke-width="2.5"/>`);
  out.push(`  <text x="352" y="84" font-size="11.5" font-weight="500" fill="#334155">Team Playbook Chars</text>`);
  out.push(`  <line x1="502" y1="80" x2="524" y2="80" stroke="#DC2626" stroke-width="1.8" stroke-dasharray="5 3"/>`);
  out.push(`  <text x="532" y="84" font-size="11.5" font-weight="500" fill="#334155">2,000-char Hard Cap</text>`);

  // Horizontal grid lines (left axis: 0, 150, 300, 450, 600)
  for (const s of [0, 150, 300, 450, 600]) {
    const gy = ySkills(s);
    out.push(`  <line x1="${left}" y1="${gy.toFixed(1)}" x2="${W - right}" y2="${gy.toFixed(1)}" stroke="#E2E8F0" stroke-width="1"/>`);
    out.push(`  <text x="${left - 10}" y="${(gy + 4).toFixed(1)}" text-anchor="end" font-size="11" class="mono" fill="#4F46E5">${s}</text>`);
  }
  out.push(`  <text x="20" y="${top + plotH / 2}" transform="rotate(-90 20 ${top + plotH / 2})" text-anchor="middle" font-size="11.5" font-weight="600" fill="#4F46E5">Accumulated Skills</text>`);

  // Right axis ticks (0, 500, 1000, 1500, 2000)
  for (const c of [0, 500, 1000, 1500, 2000]) {
    const gy = yPlaybook(c);
    out.push(`  <text x="${W - right + 10}" y="${(gy + 4).toFixed(1)}" text-anchor="start" font-size="11" class="mono" fill="#059669">${c}</text>`);
  }
  out.push(`  <text x="${W - 18}" y="${top + plotH / 2}" transform="rotate(90 ${W - 18} ${top + plotH / 2})" text-anchor="middle" font-size="11.5" font-weight="600" fill="#059669">Playbook Size (chars)</text>`);

  // X axis ticks
  for (const x of [1, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100]) {
    const gx = xFor(x);
    out.push(`  <line x1="${gx.toFixed(1)}" y1="${top + plotH}" x2="${gx.toFixed(1)}" y2="${top + plotH + 5}" stroke="#94A3B8"/>`);
    out.push(`  <text x="${gx.toFixed(1)}" y="${top + plotH + 20}" text-anchor="middle" font-size="11" class="mono" fill="#64748B">#${x}</text>`);
  }
  out.push(`  <text x="${left + plotW / 2}" y="${H - 32}" text-anchor="middle" font-size="11.5" font-weight="600" fill="#475569">Sequential Task Order (#1–#50 Chinese · #51–#100 English)</text>`);

  // 2000-char Playbook hard cap line
  const yCap = yPlaybook(2000);
  out.push(`  <line x1="${left}" y1="${yCap.toFixed(1)}" x2="${W - right}" y2="${yCap.toFixed(1)}" stroke="#DC2626" stroke-width="1.6" stroke-dasharray="6 4"/>`);
  out.push(`  <text x="${left + 8}" y="${(yCap - 7).toFixed(1)}" font-size="10.5" font-weight="600" fill="#DC2626">Hard Playbook Ceiling: 2,000 chars (enforced by nightly Team Dream consolidation)</text>`);

  // ZH / EN split divider at #50.5 (labels safely below cap line)
  const xSplit = xFor(50.5);
  out.push(`  <line x1="${xSplit.toFixed(1)}" y1="${top}" x2="${xSplit.toFixed(1)}" y2="${top + plotH}" stroke="#CBD5E1" stroke-width="1.3" stroke-dasharray="4 4"/>`);
  out.push(`  <text x="${(xSplit - 10).toFixed(1)}" y="${(yCap + 20).toFixed(1)}" text-anchor="end" font-size="10.5" font-weight="600" fill="#64748B">← ZH-50 (56.92%)</text>`);
  out.push(`  <text x="${(xSplit + 10).toFixed(1)}" y="${(yCap + 20).toFixed(1)}" text-anchor="start" font-size="10.5" font-weight="600" fill="#64748B">EN-50 (55.24%) →</text>`);

  // Skill area & line
  out.push(`  <polygon points="${skillArea}" fill="url(#skillGrad)"/>`);
  out.push(`  <polyline points="${skillPts}" fill="none" stroke="#4F46E5" stroke-width="2.6" stroke-linejoin="round" stroke-linecap="round"/>`);

  // Playbook line
  out.push(`  <polyline points="${pbPts}" fill="none" stroke="#059669" stroke-width="2.3" stroke-linejoin="round" stroke-linecap="round"/>`);

  // Key annotations
  const r14 = rows.find((r) => r.seq === 14);
  if (r14) {
    const ax = xFor(r14.seq);
    const ay = ySkills(r14.skills);
    out.push(`  <circle cx="${ax.toFixed(1)}" cy="${ay.toFixed(1)}" r="4" fill="#4F46E5" stroke="#FFFFFF" stroke-width="1.5"/>`);
    out.push(`  <text x="${(ax + 12).toFixed(1)}" y="${(ay + 18).toFixed(1)}" font-size="10.5" font-weight="600" fill="#312E81">Roster matures: 8 specialists</text>`);
  }
  const r96 = rows.find((r) => r.seq === 96);
  if (r96) {
    const ax = xFor(r96.seq);
    const ay = ySkills(r96.skills);
    out.push(`  <circle cx="${ax.toFixed(1)}" cy="${ay.toFixed(1)}" r="4.2" fill="#4F46E5" stroke="#FFFFFF" stroke-width="1.5"/>`);
    out.push(`  <text x="${(ax - 12).toFixed(1)}" y="${(ay + 18).toFixed(1)}" text-anchor="end" font-size="10.5" font-weight="600" fill="#312E81">584 skills (no pruning/dedup yet)</text>`);
  }
  // Mark #76 where REM dialect cleanup dropped to 0
  const r76 = rows.find((r) => r.seq === 76);
  if (r76) {
    const ax = xFor(r76.seq);
    const ay = ySkills(r76.skills);
    out.push(`  <circle cx="${ax.toFixed(1)}" cy="${ay.toFixed(1)}" r="4" fill="#D97706" stroke="#FFFFFF" stroke-width="1.5"/>`);
    out.push(`  <text x="${(ax - 10).toFixed(1)}" y="${(ay - 10).toFixed(1)}" text-anchor="end" font-size="10.3" font-weight="600" fill="#B45309">#76+: REM cleanup flatlined at 0</text>`);
  }
  const r70 = rows.find((r) => r.seq === 70);
  if (r70) {
    const ax = xFor(r70.seq);
    const ay = yPlaybook(r70.playbook);
    out.push(`  <circle cx="${ax.toFixed(1)}" cy="${ay.toFixed(1)}" r="4" fill="#059669" stroke="#FFFFFF" stroke-width="1.5"/>`);
    out.push(`  <text x="${ax.toFixed(1)}" y="${(ay + 22).toFixed(1)}" text-anchor="middle" font-size="10.5" font-weight="600" fill="#065F46">Playbook stays bounded (~600–800 chars)</text>`);
  }

  out.push(`  <text x="28" y="${H - 10}" font-size="10.8" fill="#64748B">Open v0.1 gap: Playbook bounding worked, but personal SKILL.md accumulation lacks pruning, merge &amp; retrieval—leaving clear headroom for future gains.</text>`);
  out.push(`</svg>`);
  return out.join('\n') + '\n';
}

writeFileSync(resolve(chartsDir, 'ablation-delta-ci.svg'), buildAblationForestSvg());
writeFileSync(resolve(chartsDir, 'efficiency-vs-quality.svg'), buildEfficiencyVsQualitySvg());
writeFileSync(resolve(chartsDir, 'longitudinal-evolution-100.svg'), buildEvolutionSvg());

console.log('Generated 3 SVG charts in', chartsDir);
