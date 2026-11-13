import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface LeakageRuleHit {
  rule: string;
  count: number;
  samples: string[];
}

export interface DocumentAuditResult {
  chars: number;
  hasLeakage: boolean;
  totalHits: number;
  hitsPer10kChars: number;
  byRule: LeakageRuleHit[];
  citations: {
    inlineMarkdownLinks: number;
    numericBracketRefs: number;
    uniqueHttpUrls: number;
  };
}

export interface TaskAuditSummary {
  id: number;
  arm: string;
  l0DraftFilesCount: number;
  l0DraftsWithHits: number;
  l0TotalHits: number;
  l0Samples: string[];
  l1PublishCalls: number;
  l1GateRejections: number;
  l1GateIssues: string[];
  l2Article: DocumentAuditResult;
}

export interface ArmLeakageReport {
  arm: string;
  tasksEvaluated: number;
  l0: {
    totalDraftFiles: number;
    draftsWithHits: number;
    totalHits: number;
    sampleTokens: string[];
  };
  l1: {
    totalPublishCalls: number;
    totalGateRejections: number;
    tasksWithGateRejection: number;
    sampleIssues: string[];
  };
  l2: {
    leakReports: number;
    leakRate: number;
    totalHits: number;
    totalChars: number;
    hitsPer10kChars: number;
    sampleTokens: string[];
    meanInlineLinks: number;
    meanUniqueUrls: number;
  };
  perTask: TaskAuditSummary[];
}

export interface EvolutionTaskTelemetry {
  orderIndex: number;
  id: number;
  topic: string;
  wallClockMs: number;
  sleepConsolidationMs: number;
  reworkCount: number;
  workitemsTotal: number;
  contractsDeclaredCount?: number;
  contractRefsDeclaredCount?: number;
  verifyCommandsDeclaredCount?: number;
  verifyRunsCount?: number;
  failureReflectionsCount?: number;
  preSpecialists: number;
  preBlankSlates: number;
  preSkillsCount: number;
  prePlaybookChars: number;
  preSharedAssetsCount?: number;
  hiredBlankReserve: boolean;
  specialistReusedWorkitems: number;
  blankCultivatedWorkitems: number;
  forkedWorkitems: number;
  skillViewCalls: number;
  reflectionSkillViewCalls?: number;
  skillsCreatedOrPatched: number;
  newlyGraduatedSpecialists: number;
  dreamOutcome: string;
  dreamHarmonizeCount: number;
  dreamPlaybookUpdates: number;
  dreamForkMerges: number;
  dreamForkPromotes: number;
  dreamReserveMoves?: number;
  postPlaybookChars: number;
  postSharedAssetsCount?: number;
}

const STRICT_LEAKAGE_RULES: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  {
    name: 'internal_ledger_tag',
    pattern: /\[(?:F|R|I|V|S|GAP|GT|BF|ISO|Cn|C\d+|AL|ID|CE|RD|K-[RX])-\d{1,3}\](?!\()/g,
  },
  {
    name: 'host_internal_field',
    pattern:
      /__(?:leader_plan|leader_deliver|worker_deliver|team_dream|reflect__|fail_reflect__)|plan_digest|policy_version|全局\s*epoch\s*\d+|沙箱\s*VFS\s*基线|plane-[0-9a-f]{8}-[0-9a-f]{4}-/gi,
  },
  {
    name: 'qa_self_test_jargon',
    pattern: /假\s*PASS\s*防护|反向变异自证|禁区行豁免|未豁免\s*\d+\s*处|回填请求.*BF-\d+/g,
  },
  {
    name: 'unattributable_taxonomy',
    pattern: /不可归因/g,
  },
  {
    name: 'sha256_digest',
    pattern: /sha256:[a-f0-9]{16,}/gi,
  },
  {
    name: 'runtime_metadata_ident',
    pattern: /\b(?:plan_revision|attempt_id|work_revision|binding_id|binding_generation|lease_id|lease_until)\b/g,
  },
];

export function scanDocumentStrict(markdown: string): DocumentAuditResult {
  const chars = markdown.length;
  const byRule: LeakageRuleHit[] = [];
  let totalHits = 0;

  for (const rule of STRICT_LEAKAGE_RULES) {
    const re = new RegExp(rule.pattern.source, rule.pattern.flags);
    const matches = markdown.match(re) ?? [];
    if (matches.length > 0) {
      totalHits += matches.length;
      byRule.push({
        rule: rule.name,
        count: matches.length,
        samples: [...new Set(matches)].slice(0, 10),
      });
    }
  }

  const inlineLinks = markdown.match(/\[[^\]]+\]\(https?:\/\/[^)\s]+\)/gi) ?? [];
  const numericRefs = markdown.match(/\[\d{1,3}(?:[,，-\s]+\d{1,3})*\](?!\()/g) ?? [];
  const rawUrls = markdown.match(/https?:\/\/[^\s)>\]]+/gi) ?? [];
  const normalizedUrls = new Set(rawUrls.map(u => u.replace(/[.,;，。；！）)]+$/, '')));

  return {
    chars,
    hasLeakage: totalHits > 0,
    totalHits,
    hitsPer10kChars: chars > 0 ? Number(((totalHits * 10_000) / chars).toFixed(3)) : 0,
    byRule,
    citations: {
      inlineMarkdownLinks: inlineLinks.length,
      numericBracketRefs: numericRefs.length,
      uniqueHttpUrls: normalizedUrls.size,
    },
  };
}

export function aggregateArmLeakage(arm: string, tasks: TaskAuditSummary[]): ArmLeakageReport {
  let totalDraftFiles = 0;
  let draftsWithHits = 0;
  let l0TotalHits = 0;
  const l0SampleSet = new Set<string>();

  let totalPublishCalls = 0;
  let totalGateRejections = 0;
  let tasksWithGateRejection = 0;
  const l1IssuesSet = new Set<string>();

  let leakReports = 0;
  let l2TotalHits = 0;
  let l2TotalChars = 0;
  let sumInlineLinks = 0;
  let sumUniqueUrls = 0;
  const l2SampleSet = new Set<string>();

  for (const t of tasks) {
    totalDraftFiles += t.l0DraftFilesCount;
    draftsWithHits += t.l0DraftsWithHits;
    l0TotalHits += t.l0TotalHits;
    for (const s of t.l0Samples) if (l0SampleSet.size < 20) l0SampleSet.add(s);

    totalPublishCalls += t.l1PublishCalls;
    totalGateRejections += t.l1GateRejections;
    if (t.l1GateRejections > 0) tasksWithGateRejection += 1;
    for (const iss of t.l1GateIssues) if (l1IssuesSet.size < 20) l1IssuesSet.add(iss);

    if (t.l2Article.hasLeakage) leakReports += 1;
    l2TotalHits += t.l2Article.totalHits;
    l2TotalChars += t.l2Article.chars;
    sumInlineLinks += t.l2Article.citations.inlineMarkdownLinks;
    sumUniqueUrls += t.l2Article.citations.uniqueHttpUrls;
    for (const r of t.l2Article.byRule) {
      for (const s of r.samples) {
        if (l2SampleSet.size < 20) l2SampleSet.add(`${r.rule}:${s}`);
      }
    }
  }

  const n = tasks.length;
  return {
    arm,
    tasksEvaluated: n,
    l0: {
      totalDraftFiles,
      draftsWithHits,
      totalHits: l0TotalHits,
      sampleTokens: [...l0SampleSet],
    },
    l1: {
      totalPublishCalls,
      totalGateRejections,
      tasksWithGateRejection,
      sampleIssues: [...l1IssuesSet],
    },
    l2: {
      leakReports,
      leakRate: n > 0 ? Number((leakReports / n).toFixed(4)) : 0,
      totalHits: l2TotalHits,
      totalChars: l2TotalChars,
      hitsPer10kChars: l2TotalChars > 0 ? Number(((l2TotalHits * 10_000) / l2TotalChars).toFixed(3)) : 0,
      sampleTokens: [...l2SampleSet],
      meanInlineLinks: n > 0 ? Number((sumInlineLinks / n).toFixed(1)) : 0,
      meanUniqueUrls: n > 0 ? Number((sumUniqueUrls / n).toFixed(1)) : 0,
    },
    perTask: tasks,
  };
}

export interface PairedStats {
  n: number;
  meanA: number;
  meanB: number;
  meanDiff: number;
  ci95Low: number;
  ci95High: number;
  wins: number;
  losses: number;
  ties: number;
}

/** Deterministic xorshift32 PRNG for reproducible bootstrap confidence intervals. */
function makePrng(seed = 20261118): () => number {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };
}

export function pairedBootstrapDiff(
  pairs: ReadonlyArray<{ a: number; b: number }>,
  resamples = 10_000,
): PairedStats {
  const n = pairs.length;
  if (n === 0) {
    return { n: 0, meanA: 0, meanB: 0, meanDiff: 0, ci95Low: 0, ci95High: 0, wins: 0, losses: 0, ties: 0 };
  }
  const diffs = pairs.map(p => p.a - p.b);
  const meanA = pairs.reduce((s, p) => s + p.a, 0) / n;
  const meanB = pairs.reduce((s, p) => s + p.b, 0) / n;
  const meanDiff = diffs.reduce((s, d) => s + d, 0) / n;

  let wins = 0;
  let losses = 0;
  let ties = 0;
  for (const d of diffs) {
    if (Math.abs(d) < 1e-9) ties += 1;
    else if (d > 0) wins += 1;
    else losses += 1;
  }

  if (n === 1) {
    const rounded = Number(meanDiff.toFixed(4));
    return {
      n,
      meanA: Number(meanA.toFixed(4)),
      meanB: Number(meanB.toFixed(4)),
      meanDiff: rounded,
      ci95Low: rounded,
      ci95High: rounded,
      wins,
      losses,
      ties,
    };
  }

  const rand = makePrng(20261118);
  const bootMeans = new Float64Array(resamples);
  for (let r = 0; r < resamples; r++) {
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const idx = Math.floor(rand() * n);
      sum += diffs[idx]!;
    }
    bootMeans[r] = sum / n;
  }
  bootMeans.sort();
  const loIdx = Math.floor(0.025 * resamples);
  const hiIdx = Math.min(resamples - 1, Math.floor(0.975 * resamples));

  return {
    n,
    meanA: Number(meanA.toFixed(4)),
    meanB: Number(meanB.toFixed(4)),
    meanDiff: Number(meanDiff.toFixed(4)),
    ci95Low: Number(bootMeans[loIdx]!.toFixed(4)),
    ci95High: Number(bootMeans[hiIdx]!.toFixed(4)),
    wins,
    losses,
    ties,
  };
}

interface RaceRow {
  id: number;
  prompt: string;
  comprehensiveness?: number;
  insight?: number;
  instruction_following?: number;
  readability?: number;
  overall_score?: number;
  error?: string;
}

interface FactDedupGroup {
  facts?: string[];
  validate_error?: string | null;
  validate_res?: Array<{ idx?: number; result?: string }>;
}

interface ValidatedFactRow {
  id: number;
  citations?: Array<{ fact?: string; url?: string; validate_res?: string }> | string;
  citations_deduped?: Record<string, FactDedupGroup>;
}

function dedupById<T extends { id: number }>(rows: T[]): T[] {
  const byId = new Map<number, T>();
  for (const r of rows) {
    if (typeof r.id === 'number') byId.set(r.id, r);
  }
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

function loadJsonlSafe<T>(filePath: string): T[] {
  if (!existsSync(filePath)) return [];
  return readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean)
    .map(l => JSON.parse(l) as T);
}

export interface TaskRunMetaSummary {
  id: number;
  arm: string;
  completedAt?: string | null;
  wallClockMs: number;
  sleepConsolidationMs?: number | null;
  execOnlyMs?: number | null;
  confirmLatencyMs?: number | null;
  reworkCount?: number | null;
  workitemsTotal?: number;
  attemptsCount?: number;
  concurrencyPeak?: number;
  articleChars: number;
  truncatedLength: boolean;
  totalTokens?: number | null;
  evolution?: EvolutionTaskTelemetry | null;
}

function appendRacePairTable(
  lines: string[],
  heading: string,
  armALabel: string,
  armBLabel: string,
  rowsA: RaceRow[],
  rowsB: RaceRow[],
): void {
  const mapB = new Map(rowsB.map(r => [r.id, r]));
  const dims: Array<{ key: keyof RaceRow; label: string }> = [
    { key: 'overall_score', label: 'Overall' },
    { key: 'comprehensiveness', label: 'Comprehensiveness' },
    { key: 'insight', label: 'Insight' },
    { key: 'instruction_following', label: 'Instruction Following' },
    { key: 'readability', label: 'Readability' },
  ];

  const probeOverallPairs = rowsA.filter(r => mapB.has(r.id));
  if (probeOverallPairs.length === 0) return;

  lines.push('', heading, '');
  lines.push(
    `| 维度 | 配对题数 N | \`${armALabel}\` 均值 | \`${armBLabel}\` 均值 | 配对差均值 (\`${armALabel} - ${armBLabel}\`) | Bootstrap 95% CI | 胜 / 负 / 平 |`,
  );
  lines.push('| --- | ---: | ---: | ---: | ---: | --- | --- |');
  for (const dim of dims) {
    const pairs: Array<{ a: number; b: number }> = [];
    for (const rA of rowsA) {
      const rB = mapB.get(rA.id);
      const va = rA[dim.key];
      const vb = rB?.[dim.key];
      if (typeof va === 'number' && typeof vb === 'number') {
        pairs.push({ a: va * 100, b: vb * 100 });
      }
    }
    if (pairs.length === 0) continue;
    const st = pairedBootstrapDiff(pairs);
    lines.push(
      `| ${dim.label} | ${st.n} | ${st.meanA.toFixed(2)} | ${st.meanB.toFixed(2)} | ${st.meanDiff >= 0 ? '+' : ''}${st.meanDiff.toFixed(2)} | [${st.ci95Low.toFixed(2)}, ${st.ci95High.toFixed(2)}] | ${st.wins} / ${st.losses} / ${st.ties} |`,
    );
  }
}

export function buildMarkdownReport(input: {
  runId: string;
  model: string;
  outDir: string;
  leakageByArm: Record<string, ArmLeakageReport>;
  metasByArm: Record<string, TaskRunMetaSummary[]>;
}): string {
  const allIds = Object.values(input.metasByArm).flatMap(ms => ms.map(m => m.id));
  const hasZh = allIds.some(id => id >= 1 && id <= 50);
  const hasEn = allIds.some(id => id >= 51 && id <= 100);
  const subsetLabel = hasZh && hasEn ? '中英全集' : hasEn ? '英文子集' : '中文子集';

  const lines: string[] = [
    `# DeepResearch Bench ${subsetLabel}评测报告（${input.runId}）`,
    '',
    `- **评测模型**：\`${input.model}\``,
    `- **产物目录**：\`${input.outDir}\``,
    `- **生成时间**：${new Date().toISOString()}`,
    '',
    '## 1. 脱壳泄漏三层审计（L0 中间稿 / L1 门禁拦截 / L2 最终发布物）',
    '',
    '| 实验臂 | 题数 | L0 中间稿命中文件/总数 | L1 门禁拦截次数 (涉及题数) | L2 终稿泄漏篇数 | L2 每万字命中 | 平均内联引用链接 | 平均独立 URL |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];

  for (const [arm, rep] of Object.entries(input.leakageByArm)) {
    lines.push(
      `| \`${arm}\` | ${rep.tasksEvaluated} | ${rep.l0.draftsWithHits}/${rep.l0.totalDraftFiles} (${rep.l0.totalHits} hits) | ${rep.l1.totalGateRejections} (${rep.l1.tasksWithGateRejection} 题) | **${rep.l2.leakReports}/${rep.tasksEvaluated}** | ${rep.l2.hitsPer10kChars} | ${rep.l2.meanInlineLinks} | ${rep.l2.meanUniqueUrls} |`,
    );
  }

  for (const [arm, rep] of Object.entries(input.leakageByArm)) {
    if (rep.l2.sampleTokens.length > 0) {
      lines.push('', `- **\`${arm}\` L2 命中样例**：${rep.l2.sampleTokens.map(s => `\`${s}\``).join('、')}`);
    }
    if (rep.l0.sampleTokens.length > 0) {
      lines.push(`- **\`${arm}\` L0 内部白盒污染源样例**：${rep.l0.sampleTokens.slice(0, 10).map(s => `\`${s}\``).join('、')}`);
    }
  }

  lines.push('', '## 2. 执行效率、扇出峰值与交付完整性', '');
  lines.push('| 实验臂 | 完成题数 | 交付墙钟 p50 (s) | 交付墙钟 p95 (s) | 平均夜间整编 (s) | 平均字数 | 截断篇数 (`length`) | 平均工作项数 | 平均返工数 | 并发峰值 max |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');

  const percentile = (vals: number[], p: number): string => {
    if (vals.length === 0) return '-';
    const sorted = [...vals].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.floor(p * sorted.length));
    return (sorted[idx]! / 1000).toFixed(1);
  };

  for (const [arm, metas] of Object.entries(input.metasByArm)) {
    if (metas.length === 0) continue;
    const walls = metas.map(m => m.wallClockMs);
    const sleeps = metas.filter(m => typeof m.sleepConsolidationMs === 'number' && m.sleepConsolidationMs > 0).map(m => m.sleepConsolidationMs!);
    const avgSleep = sleeps.length ? (sleeps.reduce((s, x) => s + x, 0) / sleeps.length / 1000).toFixed(1) : '-';
    const avgChars = Math.round(metas.reduce((s, m) => s + m.articleChars, 0) / metas.length);
    const truncCount = metas.filter(m => m.truncatedLength).length;
    const workitems = metas.filter(m => typeof m.workitemsTotal === 'number').map(m => m.workitemsTotal!);
    const avgWorkitems = workitems.length ? (workitems.reduce((s, x) => s + x, 0) / workitems.length).toFixed(1) : '-';
    const reworks = metas.filter(m => typeof m.reworkCount === 'number').map(m => m.reworkCount!);
    const avgReworks = reworks.length ? (reworks.reduce((s, x) => s + x, 0) / reworks.length).toFixed(2) : '-';
    const peakMax = metas.reduce((mx, m) => Math.max(mx, m.concurrencyPeak ?? 1), 0);
    lines.push(
      `| \`${arm}\` | ${metas.length} | ${percentile(walls, 0.5)} | ${percentile(walls, 0.95)} | ${avgSleep} | ${avgChars} | ${truncCount} | ${avgWorkitems} | ${avgReworks} | ${peakMax} |`,
    );
  }

  // Longitudinal Self-Evolution & Dream Trajectory (for `fanout-warm`)
  const warmMetas = [...(input.metasByArm['fanout-warm'] ?? [])]
    .filter(m => m.evolution)
    .sort((a, b) => (a.evolution!.orderIndex - b.evolution!.orderIndex) || (a.completedAt ?? '').localeCompare(b.completedAt ?? ''));

  if (warmMetas.length > 0) {
    lines.push(
      '',
      '## 3. 跨项目自进化复利、活契约自检、专家复用/白板培养与夜间做梦演化轨迹（`fanout-warm`）',
      '',
      '| 顺序 | 题号与领域 | 开工前编制 (专才/白板) | 开工前技能 / 公约 / 共享模板 | 契约引用 / 验证命令 / 自检执行 | 本轮派工 (复用专才 / 培养白板 / 分身) | `skill_view` 调用 | 新毕业专才 / 技能写操作 | 返工次数 | 交付耗时 / 夜间整编 (s) | 夜间做梦状态与整编动作 |',
      '| ---: | --- | --- | --- | --- | --- | ---: | --- | ---: | ---: | --- |',
    );
    for (const m of warmMetas) {
      const ev = m.evolution!;
      const reserveBadge = ev.hiredBlankReserve ? ' (+1补席)' : '';
      const preAssets = ev.preSharedAssetsCount ?? 0;
      const postAssets = ev.postSharedAssetsCount ?? preAssets;
      const contractInfo =
        typeof ev.contractRefsDeclaredCount === 'number' || typeof ev.verifyCommandsDeclaredCount === 'number'
          ? `契约 ${ev.contractRefsDeclaredCount ?? 0} / 命令 ${ev.verifyCommandsDeclaredCount ?? 0} / 执行 ${ev.verifyRunsCount ?? 0} 次`
          : `${ev.contractsDeclaredCount ?? 0} 项 / ${ev.verifyRunsCount ?? 0} 次`;
      const reservePart = (ev.dreamReserveMoves ?? 0) > 0 ? `, 储备分流×${ev.dreamReserveMoves}` : '';
      const dreamDetail =
        ev.dreamOutcome === 'team_dream_completed'
          ? `REM整编: 去方言×${ev.dreamHarmonizeCount}, 公约×${ev.dreamPlaybookUpdates} (->${ev.postPlaybookChars}字/${postAssets}模板), 合岗×${ev.dreamForkMerges}, 转正×${ev.dreamForkPromotes}${reservePart}`
          : ev.dreamOutcome === 'team_dream_skipped'
            ? 'NREM跳过 (零摩擦顺风局)'
            : ev.dreamOutcome;
      lines.push(
        `| #${ev.orderIndex} | DRB-${ev.id} (${ev.topic}) | ${ev.preSpecialists}专 / ${ev.preBlankSlates}白${reserveBadge} | ${ev.preSkillsCount} 项 / ${ev.prePlaybookChars} 字 / ${preAssets} 模板 | ${contractInfo} | **${ev.specialistReusedWorkitems} 复用** / **${ev.blankCultivatedWorkitems} 白板** / ${ev.forkedWorkitems} 分身 | ${ev.skillViewCalls} | +${ev.newlyGraduatedSpecialists} 人 / ${ev.skillsCreatedOrPatched} 次 | ${ev.reworkCount} | ${(ev.wallClockMs / 1000).toFixed(1)} / ${(ev.sleepConsolidationMs / 1000).toFixed(1)} | ${dreamDetail} |`,
      );
    }

    // Efficiency & Rework Comparison on Anchor Probe Tasks (`fanout-warm` vs cold `fanout`)
    const coldMetas = input.metasByArm.fanout ?? [];
    const coldById = new Map(coldMetas.map(c => [c.id, c]));
    const matchedProbes = warmMetas.filter(w => coldById.has(w.id));
    if (matchedProbes.length > 0) {
      lines.push(
        '',
        '### 3.1 锚点探针题效率与返工同题配对对比（成熟 `fanout-warm` vs 零经验冷启动 `fanout`）',
        '',
        '| 探针题 | 领域阶段 | `fanout-warm` 耗时 (s) | 冷启动 `fanout` 耗时 (s) | 提速比例 | `fanout-warm` 返工 | 冷启动 `fanout` 返工 |',
        '| --- | --- | ---: | ---: | ---: | ---: | ---: |',
      );
      for (const w of matchedProbes) {
        const c = coldById.get(w.id)!;
        const speedPct = c.wallClockMs > 0 ? (((c.wallClockMs - w.wallClockMs) * 100) / c.wallClockMs).toFixed(1) : '0.0';
        lines.push(
          `| DRB-${w.id} | ${w.evolution!.topic} (第 ${w.evolution!.orderIndex} 顺位) | ${(w.wallClockMs / 1000).toFixed(1)} | ${(c.wallClockMs / 1000).toFixed(1)} | ${Number(speedPct) >= 0 ? '-' : '+'}${Math.abs(Number(speedPct)).toFixed(1)}% | ${w.reworkCount ?? 0} | ${c.reworkCount ?? 0} |`,
        );
      }
    }
  }

  // RACE Results (supports `fanout-warm`, `fanout`, and `pi-single`)
  const raceWarm = dedupById(loadJsonlSafe<RaceRow>(join(input.outDir, 'out', 'race', 'fanout-warm', 'raw_results.jsonl')).filter(r => !r.error));
  const raceCold = dedupById(loadJsonlSafe<RaceRow>(join(input.outDir, 'out', 'race', 'fanout', 'raw_results.jsonl')).filter(r => !r.error));
  const raceSingle = dedupById(loadJsonlSafe<RaceRow>(join(input.outDir, 'out', 'race', 'pi-single', 'raw_results.jsonl')).filter(r => !r.error));

  const hasAnyRace =
    (raceWarm.length > 0 && raceSingle.length > 0) ||
    (raceWarm.length > 0 && raceCold.length > 0) ||
    (raceCold.length > 0 && raceSingle.length > 0);

  if (hasAnyRace) {
    lines.push('', '## 4. RACE 报告质量配对统计与复利三段拆解');
    if (raceWarm.length > 0 && raceSingle.length > 0) {
      appendRacePairTable(
        lines,
        '### 4.1 全量主线总增益（`fanout-warm` 全能力持续进化 vs `pi-single` 单会话基线）',
        'fanout-warm',
        'pi-single',
        raceWarm,
        raceSingle,
      );
    }
    if (raceWarm.length > 0 && raceCold.length > 0) {
      appendRacePairTable(
        lines,
        '### 4.2 锚点探针：纯自进化复利与做梦净增益（成熟团队 `fanout-warm` vs 零经验冷启动 `fanout`）',
        'fanout-warm',
        'fanout',
        raceWarm,
        raceCold,
      );
    }
    if (raceCold.length > 0 && raceSingle.length > 0) {
      appendRacePairTable(
        lines,
        '### 4.3 锚点探针：纯静态多智能体扇出基座增益（零经验冷启动 `fanout` vs `pi-single`）',
        'fanout',
        'pi-single',
        raceCold,
        raceSingle,
      );
    }
  } else if (raceWarm.length > 0) {
    const avgOf = (key: keyof RaceRow): string => {
      const vals = raceWarm.map(r => r[key]).filter((v): v is number => typeof v === 'number');
      return vals.length ? ((vals.reduce((s, v) => s + v, 0) / vals.length) * 100).toFixed(2) : '-';
    };
    lines.push(
      '',
      `## 4. RACE 报告质量评分汇总（\`fanout-warm\` 单臂已评 ${raceWarm.length} 题）`,
      '',
      `| 题数 N | Overall 均值 | Comprehensiveness | Insight | Instruction Following | Readability | 超越专家参考稿 (>50%) 题数 |`,
      '| ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
      `| ${raceWarm.length} | **${avgOf('overall_score')}%** | ${avgOf('comprehensiveness')}% | ${avgOf('insight')}% | ${avgOf('instruction_following')}% | ${avgOf('readability')}% | ${raceWarm.filter(r => (r.overall_score ?? 0) > 0.5).length} / ${raceWarm.length} |`,
      '',
      '| 题号 | Overall | Comprehensiveness | Insight | Instruction Following | Readability |',
      '| ---: | ---: | ---: | ---: | ---: | ---: |',
      ...raceWarm.map(
        r =>
          `| DRB-${r.id} | **${((r.overall_score ?? 0) * 100).toFixed(2)}%** | ${((r.comprehensiveness ?? 0) * 100).toFixed(2)}% | ${((r.insight ?? 0) * 100).toFixed(2)}% | ${((r.instruction_following ?? 0) * 100).toFixed(2)}% | ${((r.readability ?? 0) * 100).toFixed(2)}% |`,
      ),
    );
  } else {
    lines.push(
      '',
      '## 4. 官方 RACE / FACT 评分待运行',
      '',
      `运行 \`bash ${join(input.outDir, 'run-official-eval.sh')}\` 完成 RACE 与 FACT 评分后，执行 \`npx tsx scripts/bench/drb-zh.ts --out ${input.outDir} --report-only\` 即可自动回填三段复利拆解与 Bootstrap 95% 置信区间。`,
    );
  }

  // FACT Results (supports primary `fanout-warm` or `fanout` against `pi-single` and cold probe)
  const primaryArm = existsSync(join(input.outDir, 'out', 'fact', 'fanout-warm')) ? 'fanout-warm' : 'fanout';
  const factPrimary = dedupById(loadJsonlSafe<ValidatedFactRow>(join(input.outDir, 'out', 'fact', primaryArm, 'validated.jsonl')));
  const factSingle = dedupById(loadJsonlSafe<ValidatedFactRow>(join(input.outDir, 'out', 'fact', 'pi-single', 'validated.jsonl')));
  const dedupPrimary = dedupById(loadJsonlSafe<ValidatedFactRow>(join(input.outDir, 'out', 'fact', primaryArm, 'deduplicated.jsonl')));
  const dedupSingle = dedupById(loadJsonlSafe<ValidatedFactRow>(join(input.outDir, 'out', 'fact', 'pi-single', 'deduplicated.jsonl')));

  if (factPrimary.length > 0 && factSingle.length > 0) {
    const summarizeFact = (row: ValidatedFactRow) => {
      if (row.citations_deduped && typeof row.citations_deduped === 'object') {
        let totalKnown = 0;
        let supported = 0;
        for (const grp of Object.values(row.citations_deduped)) {
          if (grp.validate_error !== null && grp.validate_error !== undefined) continue;
          for (const v of grp.validate_res ?? []) {
            if (v.result && v.result !== 'unknown') {
              totalKnown += 1;
              if (v.result === 'supported') supported += 1;
            }
          }
        }
        return {
          total: totalKnown,
          valid: supported,
          rate: totalKnown > 0 ? (supported * 100) / totalKnown : 0,
        };
      }
      if (!Array.isArray(row.citations)) return null;
      const known = row.citations.filter(c => c.validate_res === 'supported' || c.validate_res === 'unsupported');
      const supported = known.filter(c => c.validate_res === 'supported');
      return {
        total: known.length,
        valid: supported.length,
        rate: known.length > 0 ? (supported.length * 100) / known.length : 0,
      };
    };
    const singleMap = new Map(factSingle.map(r => [r.id, summarizeFact(r)]));
    const ratePairs: Array<{ a: number; b: number }> = [];
    const validCountPairs: Array<{ a: number; b: number }> = [];
    for (const fRow of factPrimary) {
      const fa = summarizeFact(fRow);
      const fb = singleMap.get(fRow.id);
      if (fa && fb) {
        ratePairs.push({ a: fa.rate, b: fb.rate });
        validCountPairs.push({ a: fa.valid, b: fb.valid });
      }
    }
    if (ratePairs.length > 0) {
      const rStat = pairedBootstrapDiff(ratePairs);
      const cStat = pairedBootstrapDiff(validCountPairs);
      lines.push('', `## 5. FACT 引用核验配对对比（\`${primaryArm} - pi-single\`）`, '');
      lines.push(`| 指标 | 配对题数 N | \`${primaryArm}\` 均值 | \`pi-single\` 均值 | 配对差均值 | Bootstrap 95% CI | 胜 / 负 / 平 |`);
      lines.push('| --- | ---: | ---: | ---: | ---: | --- | --- |');
      lines.push(
        `| Citation Accuracy (%) | ${rStat.n} | ${rStat.meanA.toFixed(2)}% | ${rStat.meanB.toFixed(2)}% | ${rStat.meanDiff >= 0 ? '+' : ''}${rStat.meanDiff.toFixed(2)}pp | [${rStat.ci95Low.toFixed(2)}, ${rStat.ci95High.toFixed(2)}] | ${rStat.wins} / ${rStat.losses} / ${rStat.ties} |`,
      );
      lines.push(
        `| Effective Citations / Task | ${cStat.n} | ${cStat.meanA.toFixed(2)} | ${cStat.meanB.toFixed(2)} | ${cStat.meanDiff >= 0 ? '+' : ''}${cStat.meanDiff.toFixed(2)} | [${cStat.ci95Low.toFixed(2)}, ${cStat.ci95High.toFixed(2)}] | ${cStat.wins} / ${cStat.losses} / ${cStat.ties} |`,
      );
    }
  } else if (dedupPrimary.length > 0 && dedupSingle.length > 0) {
    const countDedupFacts = (row: ValidatedFactRow): number => {
      if (row.citations_deduped && typeof row.citations_deduped === 'object') {
        return Object.values(row.citations_deduped).reduce(
          (sum, g) => sum + (Array.isArray(g.facts) ? g.facts.length : 0),
          0,
        );
      }
      return Array.isArray(row.citations) ? row.citations.length : 0;
    };
    const countDedupUrls = (row: ValidatedFactRow): number => {
      if (row.citations_deduped && typeof row.citations_deduped === 'object') {
        return Object.keys(row.citations_deduped).length;
      }
      return 0;
    };
    const singleDedupMap = new Map(dedupSingle.map(r => [r.id, countDedupFacts(r)]));
    const singleUrlMap = new Map(dedupSingle.map(r => [r.id, countDedupUrls(r)]));
    const dedupPairs: Array<{ a: number; b: number }> = [];
    const urlPairs: Array<{ a: number; b: number }> = [];
    for (const fRow of dedupPrimary) {
      const ca = countDedupFacts(fRow);
      const cb = singleDedupMap.get(fRow.id);
      if (typeof cb === 'number') dedupPairs.push({ a: ca, b: cb });
      const ua = countDedupUrls(fRow);
      const ub = singleUrlMap.get(fRow.id);
      if (typeof ub === 'number' && (ua > 0 || ub > 0)) urlPairs.push({ a: ua, b: ub });
    }
    if (dedupPairs.length > 0) {
      const dStat = pairedBootstrapDiff(dedupPairs);
      lines.push('', `## 5. FACT 引用抽取与去重统计（\`${primaryArm} - pi-single\`，设置 \`JINA_API_KEY\` 可继续跑原页验真）`, '');
      lines.push(`| 指标 | 配对题数 N | \`${primaryArm}\` 均值 | \`pi-single\` 均值 | 配对差均值 | Bootstrap 95% CI | 胜 / 负 / 平 |`);
      lines.push('| --- | ---: | ---: | ---: | ---: | --- | --- |');
      lines.push(
        `| 去重后独立 \`(fact, url)\` 声明数 | ${dStat.n} | ${dStat.meanA.toFixed(1)} | ${dStat.meanB.toFixed(1)} | ${dStat.meanDiff >= 0 ? '+' : ''}${dStat.meanDiff.toFixed(1)} | [${dStat.ci95Low.toFixed(1)}, ${dStat.ci95High.toFixed(1)}] | ${dStat.wins} / ${dStat.losses} / ${dStat.ties} |`,
      );
      if (urlPairs.length > 0) {
        const uStat = pairedBootstrapDiff(urlPairs);
        lines.push(
          `| 去重后被引独立 URL 数 | ${uStat.n} | ${uStat.meanA.toFixed(1)} | ${uStat.meanB.toFixed(1)} | ${uStat.meanDiff >= 0 ? '+' : ''}${uStat.meanDiff.toFixed(1)} | [${uStat.ci95Low.toFixed(1)}, ${uStat.ci95High.toFixed(1)}] | ${uStat.wins} / ${uStat.losses} / ${uStat.ties} |`,
        );
      }
    }
  }

  return `${lines.join('\n')}\n`;
}
