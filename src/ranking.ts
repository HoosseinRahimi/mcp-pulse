import { disableServer } from './clients.js';
import type { PulseDb } from './db.js';
import { isPidAlive } from './process-monitor.js';
import type {
  ActiveProcessRecord,
  OptimizeOptions,
  PruneCandidate,
  PrunePreview,
  RankedServer,
  ServerRecord,
  ServerRuntimeState,
  ServerTier,
  UsageEventRecord,
} from './types.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Frecency halves every 7 days, so older events are numerically irrelevant. */
const FRECENCY_WINDOW_DAYS = 60;

/**
 * Only wrapped servers report usage: stdio servers need the proxy to record calls,
 * and remote servers need the HTTP relay to be measurable at all. For anything else
 * the optimizer sees silence rather than evidence.
 */
export function isMeasurableServer(server: ServerRecord): boolean {
  return server.wrapped;
}

export function estimateDefaultRamMb(server: ServerRecord): { ramMb: number; isEstimated: boolean } {
  if (server.lastSeenRamMb !== null && server.lastSeenRamMb >= 0) {
    return { ramMb: Math.round(server.lastSeenRamMb * 10) / 10, isEstimated: false };
  }
  if (server.transport === 'remote') {
    return { ramMb: 0, isEstimated: true };
  }

  const cmd = `${server.command ?? ''} ${server.args.join(' ')}`.toLowerCase();
  if (cmd.includes('docker')) return { ramMb: 180, isEstimated: true };
  if (cmd.includes('npx') || cmd.includes('node') || cmd.includes('tsx') || cmd.includes('bun')) {
    return { ramMb: 95, isEstimated: true };
  }
  if (cmd.includes('uvx') || cmd.includes('python') || cmd.includes('pipx')) {
    return { ramMb: 75, isEstimated: true };
  }
  return { ramMb: 45, isEstimated: true };
}

export function computeFrecency(
  events: UsageEventRecord[],
  nowMs: number = Date.now(),
  halfLifeDays = 7
): number {
  let score = 0;
  for (const ev of events) {
    // Only real consumption counts. `initialize`/`tools/list` and any other
    // protocol traffic never reach the model's context, so they score zero.
    const methodWeight =
      ev.method === 'tools/call' ? 1.0 : ev.method === 'resources/read' || ev.method === 'prompts/get' ? 0.7 : 0;
    if (methodWeight === 0) continue;
    const ageDays = Math.max(0, (nowMs - ev.createdAt) / DAY_MS);
    score += methodWeight * Math.pow(0.5, ageDays / halfLifeDays);
  }
  return Math.round(score * 1000) / 1000;
}

function deriveRuntimeState(
  server: ServerRecord,
  activeProc: ActiveProcessRecord | null
): ServerRuntimeState {
  if (!server.enabled) return 'disabled';
  if (!server.wrapped) return server.transport === 'remote' ? 'remote' : 'unwrapped';
  if (
    activeProc &&
    (activeProc.state === 'running' || activeProc.state === 'starting') &&
    isPidAlive(activeProc.proxyPid) &&
    (!activeProc.childPid || isPidAlive(activeProc.childPid))
  ) {
    return 'running';
  }
  return 'sleeping';
}

function deriveTier(
  server: ServerRecord,
  frecencyScore: number,
  lastUsedAt: number | null,
  nowMs: number
): ServerTier {
  if (!server.enabled) return 'disabled';
  if (server.pinned || frecencyScore >= 5) return 'essential';
  if (frecencyScore >= 1 || (lastUsedAt !== null && nowMs - lastUsedAt <= 7 * DAY_MS)) {
    return 'active';
  }
  if (lastUsedAt !== null && nowMs - lastUsedAt <= 14 * DAY_MS) {
    return 'idle';
  }
  return 'unused';
}

export function rankServers(db: PulseDb, nowMs: number = Date.now()): RankedServer[] {
  const servers = db.listServers();
  const activeProcesses = db.listActiveProcesses();
  const activeMap = new Map<string, ActiveProcessRecord>();
  for (const p of activeProcesses) {
    activeMap.set(p.serverId, p);
  }

  const cutoff7d = nowMs - 7 * DAY_MS;
  const cutoff30d = nowMs - 30 * DAY_MS;

  // Aggregated in SQL so ranking never loads the whole usage history into memory.
  const callStats = db.getCallStats(cutoff7d, cutoff30d);
  const toolStats = db.getToolBreakdownForAll(5);

  const recentEvents = db.getUsageEvents(undefined, nowMs - FRECENCY_WINDOW_DAYS * DAY_MS);
  const eventsByServer = new Map<string, UsageEventRecord[]>();
  for (const ev of recentEvents) {
    const list = eventsByServer.get(ev.serverId) ?? [];
    list.push(ev);
    eventsByServer.set(ev.serverId, list);
  }

  const ranked: RankedServer[] = servers.map((server) => {
    const stats = callStats.get(server.id);
    const events = eventsByServer.get(server.id) ?? [];
    const calls7d = stats?.calls7d ?? 0;
    const calls30d = stats?.calls30d ?? 0;
    const totalCalls = stats?.totalCalls ?? 0;
    const lastUsedAt = stats?.lastUsedAt ?? null;

    const frecencyScore = computeFrecency(events, nowMs);
    const { ramMb, isEstimated } = estimateDefaultRamMb(server);
    const estimatedTokens = server.estimatedTokens ?? (server.transport === 'stdio' ? 850 : 400);
    const activeProcess = activeMap.get(server.id) ?? null;
    const runtimeState = deriveRuntimeState(server, activeProcess);
    const tier = deriveTier(server, frecencyScore, lastUsedAt, nowMs);
    const disableScore =
      Math.round(
        ((ramMb * 0.6 + (estimatedTokens / 1000) * 20) / (frecencyScore + 0.15)) * 100
      ) / 100;

    return {
      server,
      calls7d,
      calls30d,
      totalCalls,
      lastUsedAt,
      frecencyScore,
      ramMb,
      ramEstimated: isEstimated,
      estimatedTokens,
      runtimeState,
      tier,
      disableScore,
      topTools: toolStats.get(server.id) ?? [],
      activeProcess,
    };
  });

  ranked.sort((a, b) => {
    if (b.frecencyScore !== a.frecencyScore) return b.frecencyScore - a.frecencyScore;
    if (b.totalCalls !== a.totalCalls) return b.totalCalls - a.totalCalls;
    if (a.server.pinned !== b.server.pinned) return a.server.pinned ? -1 : 1;
    return a.server.serverName.localeCompare(b.server.serverName);
  });

  return ranked;
}

export function previewOptimization(
  db: PulseDb,
  options: OptimizeOptions,
  nowMs: number = Date.now()
): PrunePreview {
  const ranked = rankServers(db, nowMs).filter(
    (r) => !options.clientFilter || r.server.clientId === options.clientFilter
  );

  const enabledServers = ranked.filter((r) => r.server.enabled);
  const alreadyDisabledCount = ranked.length - enabledServers.length;

  // Never propose disabling a server we cannot observe: an absence of recorded
  // calls is only evidence when the server actually reports calls.
  const measurableServers = enabledServers.filter((item) => isMeasurableServer(item.server));
  const unmeasuredCount = enabledServers.length - measurableServers.length;

  const selectedIds = new Set<string>();
  const reasons = new Map<string, string>();

  const inactiveCutoff = nowMs - options.inactiveDays * DAY_MS;

  // Pass 1: Inactivity & low frecency candidates (never touch pinned servers)
  for (const item of measurableServers) {
    if (item.server.pinned) continue;

    if (item.lastUsedAt === null && item.totalCalls === 0) {
      // Respect grace period for newly tracked servers before flagging as unused
      const trackedDays = (nowMs - item.server.createdAt) / DAY_MS;
      if (options.inactiveDays > 0 && trackedDays < options.inactiveDays) {
        continue;
      }
      selectedIds.add(item.server.id);
      reasons.set(item.server.id, `Unused (0 recorded calls)`);
      continue;
    }

    if (item.lastUsedAt !== null && item.lastUsedAt < inactiveCutoff) {
      const daysIdle = Math.floor((nowMs - item.lastUsedAt) / DAY_MS);
      selectedIds.add(item.server.id);
      reasons.set(item.server.id, `Inactive for ${daysIdle}d (>= ${options.inactiveDays}d)`);
      continue;
    }

    if (item.frecencyScore < options.minFrecency) {
      selectedIds.add(item.server.id);
      reasons.set(
        item.server.id,
        `Low frecency (${item.frecencyScore.toFixed(2)} < ${options.minFrecency})`
      );
    }
  }

  const getKept = (): RankedServer[] =>
    measurableServers.filter((item) => !selectedIds.has(item.server.id));

  // Pass 2: Enforce keepTop if specified (among unpinned servers, keep top N overall)
  if (options.keepTop !== undefined && options.keepTop >= 0) {
    const kept = getKept();
    const unpinnedKept = kept.filter((k) => !k.server.pinned);
    const pinnedCount = kept.length - unpinnedKept.length;
    const allowedUnpinned = Math.max(0, options.keepTop - pinnedCount);
    if (unpinnedKept.length > allowedUnpinned) {
      for (const extra of unpinnedKept.slice(allowedUnpinned)) {
        selectedIds.add(extra.server.id);
        reasons.set(extra.server.id, `Outside top ${options.keepTop} ranked servers`);
      }
    }
  }

  // Pass 3: Enforce maxActiveServers
  if (options.maxActiveServers !== undefined && options.maxActiveServers >= 0) {
    const kept = getKept();
    if (kept.length > options.maxActiveServers) {
      const evictable = kept
        .filter((k) => !k.server.pinned)
        .sort((a, b) => b.disableScore - a.disableScore);
      let excess = kept.length - options.maxActiveServers;
      for (const item of evictable) {
        if (excess <= 0) break;
        selectedIds.add(item.server.id);
        reasons.set(item.server.id, `Exceeds max active limit (${options.maxActiveServers})`);
        excess--;
      }
    }
  }

  // Pass 4: Enforce RAM budget
  if (options.ramBudgetMb !== undefined && options.ramBudgetMb > 0) {
    const totalKeptRam = (): number =>
      getKept().reduce((sum, item) => sum + item.ramMb, 0);

    if (totalKeptRam() > options.ramBudgetMb) {
      const evictable = getKept()
        .filter((k) => !k.server.pinned && k.ramMb > 0)
        .sort((a, b) => b.disableScore - a.disableScore);
      let currentRam = totalKeptRam();
      for (const item of evictable) {
        if (currentRam <= options.ramBudgetMb) break;
        selectedIds.add(item.server.id);
        reasons.set(
          item.server.id,
          `Over RAM budget (${Math.round(currentRam)} MB > ${options.ramBudgetMb} MB)`
        );
        currentRam -= item.ramMb;
      }
    }
  }

  const candidates: PruneCandidate[] = enabledServers
    .filter((item) => selectedIds.has(item.server.id))
    .sort((a, b) => b.disableScore - a.disableScore)
    .map((item) => ({
      serverId: item.server.id,
      clientId: item.server.clientId,
      serverName: item.server.serverName,
      reason: reasons.get(item.server.id) ?? 'Low efficiency score',
      frecencyScore: item.frecencyScore,
      totalCalls: item.totalCalls,
      lastUsedAt: item.lastUsedAt,
      ramMb: item.ramMb,
      ramEstimated: item.ramEstimated,
      estimatedTokens: item.estimatedTokens,
      disableScore: item.disableScore,
    }));

  const totalRamSavedMb =
    Math.round(candidates.reduce((sum, c) => sum + c.ramMb, 0) * 10) / 10;
  const totalTokensSaved = candidates.reduce((sum, c) => sum + c.estimatedTokens, 0);

  return {
    candidates,
    totalRamSavedMb,
    totalTokensSaved,
    keptCount: enabledServers.length - candidates.length,
    disabledCount: alreadyDisabledCount + candidates.length,
    unmeasuredCount,
  };
}

export function applyOptimization(
  db: PulseDb,
  preview: PrunePreview,
  cliEntryPath?: string
): { disabledIds: string[]; totalRamSavedMb: number; totalTokensSaved: number } {
  const disabledIds: string[] = [];
  for (const candidate of preview.candidates) {
    disableServer(db, candidate.serverId, cliEntryPath);
    disabledIds.push(candidate.serverId);
  }
  return {
    disabledIds,
    totalRamSavedMb: preview.totalRamSavedMb,
    totalTokensSaved: preview.totalTokensSaved,
  };
}
