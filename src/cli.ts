#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { Command, InvalidArgumentError } from 'commander';
import pc from 'picocolors';
import {
  disableServer,
  enableServer,
  getDefaultCliEntryPath,
  listBackups,
  restoreBackup,
  scanAllClients,
  unwrapServer,
  wrapServer,
} from './clients.js';
import { startDashboardServer } from './dashboard.js';
import { PulseDb } from './db.js';
import { refreshThenDiagnose } from './doctor.js';
import { runHttpProxy } from './http-proxy.js';
import {
  findAndCleanOrphanedProcesses,
  getProcessTreeUsage,
  isPidAlive,
  snapshotProcesses,
} from './process-monitor.js';
import { runStdioProxy } from './proxy.js';
import { applyOptimization, previewOptimization, rankServers } from './ranking.js';
import type { ClientId } from './types.js';

function parseNonNegativeNumber(value: string): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) {
    throw new InvalidArgumentError('Must be a non-negative number');
  }
  return num;
}

function parsePort(value: string): number {
  const num = Number(value);
  if (!Number.isInteger(num) || num < 0 || num > 65535) {
    throw new InvalidArgumentError('Port must be an integer between 0 and 65535');
  }
  return num;
}

function resolveServerId(db: PulseDb, input: string): string {
  const direct = db.getServer(input);
  if (direct) return direct.id;

  const matches = db
    .listServers()
    .filter((s) => s.serverName.toLowerCase() === input.toLowerCase());

  if (matches.length === 1) return matches[0].id;
  if (matches.length > 1) {
    throw new Error(
      `Ambiguous server name "${input}". Specify one of: ${matches.map((m) => m.id).join(', ')}`
    );
  }
  throw new Error(`Server not found: "${input}". Run "mcp-pulse scan" first.`);
}

function formatTable(headers: string[], rows: string[][]): string {
  const widths = headers.map((h, idx) =>
    Math.max(h.length, ...rows.map((r) => stripAnsi(r[idx] ?? '').length))
  );
  const pad = (val: string, width: number): string => {
    const visibleLen = stripAnsi(val).length;
    return val + ' '.repeat(Math.max(0, width - visibleLen));
  };
  const headerLine = headers.map((h, i) => pc.bold(pad(h, widths[i]))).join('  ');
  const sepLine = widths.map((w) => '-'.repeat(w)).join('  ');
  const bodyLines = rows.map((row) => row.map((cell, i) => pad(cell, widths[i])).join('  '));
  return [headerLine, sepLine, ...bodyLines].join('\n');
}

function stripAnsi(str: string): string {
  return str.replace(/\x1B\[[0-9;]*m/g, '');
}

function printJson(payload: unknown): void {
  console.log(JSON.stringify(payload, null, 2));
}

function formatStateBadge(item: ReturnType<typeof rankServers>[number]): string {
  switch (item.runtimeState) {
    case 'running':
      return pc.green('running');
    case 'sleeping':
      return pc.cyan('sleeping (0MB)');
    case 'disabled':
      return pc.red('disabled');
    case 'unwrapped':
      return pc.yellow('unwrapped');
    case 'remote':
      return pc.magenta('remote');
  }
}

function buildRankedPayload(db: PulseDb): Record<string, unknown> {
  const ranked = rankServers(db);
  const settings = db.getSettings();
  const preview = previewOptimization(db, {
    inactiveDays: settings.inactiveDays,
    minFrecency: settings.minFrecency,
  });
  const mostUsed = ranked.find((r) => r.totalCalls > 0) ?? null;

  return {
    servers: ranked.map((item) => ({
      id: item.server.id,
      clientId: item.server.clientId,
      serverName: item.server.serverName,
      transport: item.server.transport,
      tier: item.tier,
      runtimeState: item.runtimeState,
      enabled: item.server.enabled,
      wrapped: item.server.wrapped,
      pinned: item.server.pinned,
      calls7d: item.calls7d,
      calls30d: item.calls30d,
      totalCalls: item.totalCalls,
      lastUsedAt: item.lastUsedAt,
      frecencyScore: item.frecencyScore,
      ramMb: item.ramMb,
      ramEstimated: item.ramEstimated,
      estimatedTokens: item.estimatedTokens,
      disableScore: item.disableScore,
      topTools: item.topTools,
    })),
    mostUsedServer: mostUsed
      ? {
          id: mostUsed.server.id,
          totalCalls: mostUsed.totalCalls,
          frecencyScore: mostUsed.frecencyScore,
        }
      : null,
    potentialSavings: {
      ramMb: preview.totalRamSavedMb,
      tokens: preview.totalTokensSaved,
      candidateCount: preview.candidates.length,
    },
    unmeasuredCount: preview.unmeasuredCount,
  };
}

function printRankedReport(db: PulseDb, asJson = false): void {
  if (asJson) {
    printJson(buildRankedPayload(db));
    return;
  }

  const ranked = rankServers(db);
  if (ranked.length === 0) {
    console.log(pc.yellow('No MCP servers discovered yet. Run "mcp-pulse scan".'));
    return;
  }

  const rows = ranked.map((item, idx) => {
    const s = item.server;
    const pinMark = s.pinned ? pc.yellow(' [PIN]') : '';
    const ramStr = item.ramEstimated ? `~${item.ramMb.toFixed(0)} MB` : `${item.ramMb.toFixed(1)} MB`;
    return [
      String(idx + 1),
      `${s.serverName}${pinMark}`,
      s.clientId,
      formatStateBadge(item),
      `${item.calls7d} / ${item.totalCalls}`,
      item.frecencyScore.toFixed(2),
      ramStr,
      `~${item.estimatedTokens}`,
      item.tier,
    ];
  });

  console.log(
    formatTable(
      ['#', 'Server', 'Client', 'State', 'Calls(7d/All)', 'Frecency', 'RAM', 'Tokens', 'Tier'],
      rows
    )
  );

  const settings = db.getSettings();
  const preview = previewOptimization(db, {
    inactiveDays: settings.inactiveDays,
    minFrecency: settings.minFrecency,
  });
  const topUsed = ranked.find((r) => r.totalCalls > 0) ?? null;

  console.log('');
  if (topUsed) {
    console.log(
      `${pc.bold('Most used:')} ${pc.cyan(topUsed.server.id)} (${topUsed.totalCalls} calls, frecency ${topUsed.frecencyScore.toFixed(2)})`
    );
  } else {
    console.log(
      `${pc.bold('Most used:')} ${pc.dim('None yet (wrap servers to start tracking)')}`
    );
  }
  console.log(
    `${pc.bold('Potential savings:')} ${pc.green(`${preview.totalRamSavedMb.toFixed(1)} MB`)} RAM & ~${preview.totalTokensSaved} context tokens across ${preview.candidates.length} idle server(s). Run ${pc.cyan('mcp-pulse optimize')} to preview.`
  );
  if (preview.unmeasuredCount > 0) {
    console.log(
      pc.dim(
        `${preview.unmeasuredCount} enabled server(s) have no usage data (not wrapped) and are never auto-disabled.`
      )
    );
  }
}

const program = new Command();

program
  .name('mcp-pulse')
  .description('Rank MCP servers by usage, sleep idle processes, and save RAM')
  .version('0.2.0');


program
  .command('scan')
  .description('Discover MCP servers across supported client config files')
  .option('--json', 'Print machine-readable JSON', false)
  .action((opts: { json?: boolean }) => {
    const db = new PulseDb();
    try {
      const summary = scanAllClients(db);
      if (opts.json) {
        printJson({
          clientsFound: summary.clientsFound,
          ...buildRankedPayload(db),
        });
        return;
      }
      if (summary.clientsFound.length === 0) {
        console.log(pc.yellow('No supported MCP client config files found.'));
        return;
      }
      console.log(pc.bold('Discovered MCP Clients:'));
      for (const c of summary.clientsFound) {
        console.log(`  - ${pc.cyan(c.label)} (${c.id}): ${c.serverCount} server(s) at ${c.configPath}`);
      }
      console.log('');
      printRankedReport(db);
    } finally {
      db.close();
    }
  });

const rankAction = (opts: { json?: boolean }) => {
  const db = new PulseDb();
  try {
    scanAllClients(db);
    printRankedReport(db, opts.json === true);
  } finally {
    db.close();
  }
};

program
  .command('rank')
  .description('Rank MCP servers by frecency, usage count, RAM, and token footprint')
  .option('--json', 'Print machine-readable JSON', false)
  .action(rankAction);

program
  .command('status')
  .description('Alias for rank')
  .option('--json', 'Print machine-readable JSON', false)
  .action(rankAction);

program
  .command('wrap [serverId]')
  .description('Wrap stdio or remote MCP server(s) with mcp-pulse for tracking & lazy-sleep')
  .option('--all', 'Wrap all wrappable servers')
  .option('--client <client>', 'Filter by client ID when using --all')
  .action((serverId: string | undefined, opts: { all?: boolean; client?: string }) => {
    const db = new PulseDb();
    try {
      scanAllClients(db);
      const cliPath = getDefaultCliEntryPath();
      const wrappable = (s: ReturnType<typeof db.listServers>[number]): boolean =>
        s.transport === 'stdio' ? Boolean(s.command) : Boolean(s.url);

      if (opts.all) {
        const targets = db
          .listServers(opts.client as ClientId | undefined)
          .filter((s) => wrappable(s));
        let wrappedCount = 0;
        for (const s of targets) {
          const res = wrapServer(db, s.id, cliPath);
          if (res.wrapped) {
            wrappedCount++;
            console.log(`${pc.green('Wrapped')} ${s.id}${res.reason ? pc.dim(` (${res.reason})`) : ''}`);
          }
        }
        console.log(pc.bold(`Done: ${wrappedCount} server(s) wrapped.`));
        return;
      }

      if (!serverId) {
        throw new Error('Provide a <serverId> or pass --all');
      }
      const id = resolveServerId(db, serverId);
      const res = wrapServer(db, id, cliPath);
      console.log(
        res.wrapped
          ? `${pc.green('Wrapped')} ${id}${res.reason ? ` (${res.reason})` : ''}`
          : `${pc.yellow('Skipped')} ${id}: ${res.reason ?? 'not wrappable'}`
      );
    } finally {
      db.close();
    }
  });

program
  .command('unwrap [serverId]')
  .description('Restore original unwrapped MCP server command(s)')
  .option('--all', 'Unwrap all wrapped servers')
  .action((serverId: string | undefined, opts: { all?: boolean }) => {
    const db = new PulseDb();
    try {
      scanAllClients(db);
      if (opts.all) {
        const targets = db.listServers().filter((s) => s.wrapped);
        for (const s of targets) {
          unwrapServer(db, s.id);
          console.log(`${pc.green('Unwrapped')} ${s.id}`);
        }
        console.log(pc.bold(`Done: ${targets.length} server(s) restored.`));
        return;
      }
      if (!serverId) {
        throw new Error('Provide a <serverId> or pass --all');
      }
      const id = resolveServerId(db, serverId);
      unwrapServer(db, id);
      console.log(`${pc.green('Unwrapped')} ${id}`);
    } finally {
      db.close();
    }
  });

program
  .command('enable <serverId>')
  .description('Enable a disabled MCP server')
  .action((serverId: string) => {
    const db = new PulseDb();
    try {
      scanAllClients(db);
      const id = resolveServerId(db, serverId);
      enableServer(db, id);
      console.log(`${pc.green('Enabled')} ${id}`);
    } finally {
      db.close();
    }
  });

program
  .command('disable <serverId>')
  .description('Disable an MCP server to save RAM & context tokens')
  .action((serverId: string) => {
    const db = new PulseDb();
    try {
      scanAllClients(db);
      const id = resolveServerId(db, serverId);
      disableServer(db, id);
      console.log(`${pc.red('Disabled')} ${id}`);
    } finally {
      db.close();
    }
  });

program
  .command('pin <serverId>')
  .description('Pin a server so auto-optimization never disables it')
  .action((serverId: string) => {
    const db = new PulseDb();
    try {
      scanAllClients(db);
      const id = resolveServerId(db, serverId);
      db.setServerFlags(id, { pinned: true });
      console.log(`${pc.yellow('Pinned')} ${id}`);
    } finally {
      db.close();
    }
  });

program
  .command('unpin <serverId>')
  .description('Remove pin protection from a server')
  .action((serverId: string) => {
    const db = new PulseDb();
    try {
      scanAllClients(db);
      const id = resolveServerId(db, serverId);
      db.setServerFlags(id, { pinned: false });
      console.log(`Unpinned ${id}`);
    } finally {
      db.close();
    }
  });

program
  .command('optimize')
  .description('Preview or apply automatic disabling of rarely used MCP servers')
  .option('--apply', 'Apply changes (default is dry-run preview)', false)
  .option('--inactive-days <n>', 'Disable servers unused for >= N days', parseNonNegativeNumber)
  .option('--min-frecency <n>', 'Disable servers with frecency < N', parseNonNegativeNumber)
  .option('--keep-top <n>', 'Keep at most top N ranked servers enabled', parseNonNegativeNumber)
  .option('--ram-budget <mb>', 'Enforce maximum total MCP RAM budget in MB', parseNonNegativeNumber)
  .option('--max-active <n>', 'Maximum enabled servers', parseNonNegativeNumber)
  .option('--client <client>', 'Only optimize servers for a specific client')
  .option('--json', 'Print machine-readable JSON', false)
  .action(
    (opts: {
      apply?: boolean;
      inactiveDays?: number;
      minFrecency?: number;
      keepTop?: number;
      ramBudget?: number;
      maxActive?: number;
      client?: string;
      json?: boolean;
    }) => {
      const db = new PulseDb();
      try {
        scanAllClients(db);
        const settings = db.getSettings();
        const preview = previewOptimization(db, {
          inactiveDays: opts.inactiveDays ?? settings.inactiveDays,
          minFrecency: opts.minFrecency ?? settings.minFrecency,
          keepTop: opts.keepTop,
          ramBudgetMb: opts.ramBudget,
          maxActiveServers: opts.maxActive,
          clientFilter: opts.client as ClientId | undefined,
        });

        const applied = opts.apply ? applyOptimization(db, preview) : null;

        if (opts.json) {
          printJson({ dryRun: !opts.apply, preview, applied });
          return;
        }

        if (preview.candidates.length === 0) {
          console.log(pc.green('All enabled MCP servers look healthy — nothing to disable.'));
          if (preview.unmeasuredCount > 0) {
            console.log(
              pc.dim(
                `${preview.unmeasuredCount} server(s) have no usage data yet; wrap them to make them measurable.`
              )
            );
          }
          return;
        }

        const rows = preview.candidates.map((c) => [
          c.serverId,
          c.reason,
          c.frecencyScore.toFixed(2),
          `${c.ramMb.toFixed(1)} MB`,
          `~${c.estimatedTokens}`,
        ]);
        console.log(
          formatTable(['Server ID', 'Reason', 'Frecency', 'RAM Saved', 'Tokens Saved'], rows)
        );
        console.log('');
        console.log(
          `Projected savings: ${pc.green(`${preview.totalRamSavedMb.toFixed(1)} MB`)} RAM, ~${preview.totalTokensSaved} context tokens (${preview.keptCount} server(s) kept enabled).`
        );
        if (preview.unmeasuredCount > 0) {
          console.log(
            pc.dim(
              `${preview.unmeasuredCount} enabled server(s) have no usage data (not wrapped) and are never auto-disabled.`
            )
          );
        }

        if (!applied) {
          console.log(pc.dim('Dry-run only. Re-run with --apply to disable these servers.'));
          return;
        }

        console.log(
          pc.green(
            `Applied! Disabled ${applied.disabledIds.length} server(s), saved ~${applied.totalRamSavedMb.toFixed(1)} MB RAM.`
          )
        );
      } finally {
        db.close();
      }
    }
  );


program
  .command('ps')
  .description('List live proxied MCP processes (running vs sleeping) and tree RAM')
  .option('--json', 'Print machine-readable JSON', false)
  .action(async (opts: { json?: boolean }) => {
    const db = new PulseDb();
    try {
      const active = db.listActiveProcesses();
      if (active.length === 0) {
        if (opts.json) {
          printJson({ processes: [] });
          return;
        }
        console.log(pc.dim('No active mcp-pulse proxy processes running.'));
        return;
      }
      const snapshot = await snapshotProcesses();
      const rows: string[][] = [];
      const payload: Array<Record<string, unknown>> = [];
      for (const proc of active) {
        const proxyAlive = isPidAlive(proc.proxyPid);
        const childAlive = proc.childPid ? isPidAlive(proc.childPid) : false;
        const tree =
          proc.childPid && childAlive
            ? await getProcessTreeUsage(proc.childPid, snapshot)
            : { totalRssMb: 0, processCount: 0, pids: [] };
        const stateLabel =
          !proxyAlive && childAlive
            ? pc.red('ORPHAN')
            : !proxyAlive
              ? pc.yellow('STALE')
              : proc.state;
        payload.push({ ...proc, proxyAlive, childAlive, tree });
        rows.push([
          proc.serverId,
          stateLabel,
          String(proc.proxyPid),
          proc.childPid ? String(proc.childPid) : '-',
          `${tree.totalRssMb.toFixed(1)} MB`,
          String(tree.processCount),
        ]);
      }
      if (opts.json) {
        printJson({ processes: payload });
        return;
      }
      console.log(
        formatTable(['Server ID', 'State', 'Proxy PID', 'Child PID', 'Tree RSS', 'Procs'], rows)
      );
    } finally {
      db.close();
    }
  });

program
  .command('clean-zombies')
  .description('Kill orphaned MCP child processes and clear stale entries')
  .option('--json', 'Print machine-readable JSON', false)
  .action(async (opts: { json?: boolean }) => {
    const db = new PulseDb();
    try {
      const result = await findAndCleanOrphanedProcesses(db, false);
      if (opts.json) {
        printJson(result);
        return;
      }
      console.log(
        `Killed ${result.killedOrphans.length} orphaned process tree(s), cleared ${result.clearedStaleEntries.length} stale state entry(ies).`
      );
    } finally {
      db.close();
    }
  });

program
  .command('doctor')
  .description('Check runtime, local state, client configs and wrapped entries')
  .option('--json', 'Print machine-readable JSON', false)
  .action((opts: { json?: boolean }) => {
    const db = new PulseDb();
    try {
      const report = refreshThenDiagnose(db);
      if (opts.json) {
        printJson(report);
        return;
      }
      for (const check of report.checks) {
        const badge =
          check.status === 'ok'
            ? pc.green('ok  ')
            : check.status === 'warn'
              ? pc.yellow('warn')
              : pc.red('fail');
        console.log(`${badge}  ${check.name}: ${check.detail}`);
      }
      console.log('');
      console.log(
        report.ok
          ? pc.green('No blocking problems found.')
          : pc.red('Blocking problems found — see the "fail" lines above.')
      );
    } finally {
      db.close();
    }
  });

const backupsCmd = program.command('backups').description('Inspect timestamped config backups');

backupsCmd
  .command('list')
  .description('List backups (newest first)')
  .option('--json', 'Print machine-readable JSON', false)
  .action((opts: { json?: boolean }) => {
    const backups = listBackups();
    if (opts.json) {
      printJson({ backups });
      return;
    }
    if (backups.length === 0) {
      console.log(pc.dim('No backups yet. Any config edit creates one automatically.'));
      return;
    }
    const rows = backups.map((b) => [
      b.file,
      b.clientId,
      new Date(b.createdAt).toISOString(),
      `${(b.sizeBytes / 1024).toFixed(1)} KB`,
    ]);
    console.log(formatTable(['Backup', 'Client', 'Created', 'Size'], rows));
  });

program
  .command('restore <backup>')
  .description('Restore a client config from a backup file (current file is backed up first)')
  .action((backup: string) => {
    const result = restoreBackup(backup);
    console.log(`${pc.green('Restored')} ${result.configPath}`);
    console.log(pc.dim(`from ${result.backupPath} (${result.serverCount} server(s) in the file)`));
    if (result.safetyBackup) {
      console.log(pc.dim(`Previous contents saved to ${result.safetyBackup}`));
    }
  });

const profileCmd = program.command('profile').description('Manage named MCP server profiles');

profileCmd
  .command('list')
  .description('List saved profiles')
  .action(() => {
    const db = new PulseDb();
    try {
      const profiles = db.listProfiles();
      if (profiles.length === 0) {
        console.log(pc.dim('No profiles saved. Use "mcp-pulse profile save <name>".'));
        return;
      }
      const rows = profiles.map((p) => [
        p.name,
        String(p.serverIds.length),
        p.description ?? '',
      ]);
      console.log(formatTable(['Name', 'Servers', 'Description'], rows));
    } finally {
      db.close();
    }
  });

profileCmd
  .command('save <name>')
  .description('Save currently enabled servers into a named profile')
  .option('--desc <text>', 'Profile description')
  .action((name: string, opts: { desc?: string }) => {
    const db = new PulseDb();
    try {
      scanAllClients(db);
      const enabledIds = db
        .listServers()
        .filter((s) => s.enabled)
        .map((s) => s.id);
      const profile = db.saveProfile(name, enabledIds, opts.desc ?? null);
      console.log(pc.green(`Saved profile "${profile.name}" with ${profile.serverIds.length} server(s).`));
    } finally {
      db.close();
    }
  });

profileCmd
  .command('apply <name>')
  .description('Switch enabled servers to match a saved profile')
  .action((name: string) => {
    const db = new PulseDb();
    try {
      scanAllClients(db);
      const profile = db.getProfile(name);
      if (!profile) {
        throw new Error(`Profile not found: ${name}`);
      }
      const targetSet = new Set(profile.serverIds);
      for (const s of db.listServers()) {
        if (targetSet.has(s.id) && !s.enabled) {
          enableServer(db, s.id);
        } else if (!targetSet.has(s.id) && s.enabled && !s.pinned) {
          disableServer(db, s.id);
        }
      }
      console.log(pc.green(`Applied profile "${profile.name}".`));
    } finally {
      db.close();
    }
  });

profileCmd
  .command('delete <name>')
  .description('Delete a saved profile')
  .action((name: string) => {
    const db = new PulseDb();
    try {
      const ok = db.deleteProfile(name);
      console.log(ok ? pc.green(`Deleted profile "${name}".`) : pc.yellow(`Profile "${name}" not found.`));
    } finally {
      db.close();
    }
  });

program
  .command('dashboard')
  .description('Start the lightweight local web dashboard')
  .option('--port <port>', 'Port to listen on', parsePort, 4747)
  .option('--open', 'Open dashboard URL in default browser', false)
  .action(async (opts: { port: number; open: boolean }) => {
    const db = new PulseDb();
    scanAllClients(db);
    const handle = await startDashboardServer(db, opts.port);
    console.log(`${pc.bold(pc.cyan('MCP Pulse Dashboard'))} running at ${pc.underline(handle.openUrl)}`);
    console.log(
      pc.dim('The URL above carries this session\'s access token; open it exactly as printed and press Ctrl+C to stop.')
    );

    if (opts.open) {
      if (process.platform === 'win32') {
        spawn('cmd.exe', ['/c', 'start', '', handle.openUrl], { detached: true, stdio: 'ignore' }).unref();
      } else if (process.platform === 'darwin') {
        spawn('open', [handle.openUrl], { detached: true, stdio: 'ignore' }).unref();
      } else {
        spawn('xdg-open', [handle.openUrl], { detached: true, stdio: 'ignore' }).unref();
      }
    }

    const closeAll = async () => {
      await handle.close();
      db.close();
      process.exit(0);
    };
    process.once('SIGINT', () => void closeAll());
    process.once('SIGTERM', () => void closeAll());
  });

program
  .command('proxy')
  .description('Internal transparent proxy invoked by wrapped MCP client configs')
  .requiredOption('--server-id <id>', 'Target server ID (<clientId>:<serverName>)')
  .option('--idle-timeout <sec>', 'Idle sleep timeout in seconds', parseNonNegativeNumber)
  .option('--no-lazy', 'Disable cached-schema lazy spawning')
  .action(async (opts: { serverId: string; idleTimeout?: number; lazy?: boolean }, cmd: Command) => {
    // `--no-lazy` gives commander a default of `true`; only an explicitly passed
    // flag should override `settings.lazySpawn` from the database.
    const explicitLazy = cmd.getOptionValueSource('lazy') === 'cli' ? opts.lazy : undefined;

    // Dispatch by transport: remote servers are relayed over HTTP, stdio servers
    // are spawned and managed locally.
    let transport: string | null = null;
    const peek = new PulseDb();
    try {
      transport = peek.getServer(opts.serverId)?.transport ?? null;
    } finally {
      peek.close();
    }

    if (transport === 'remote') {
      await runHttpProxy({ serverId: opts.serverId });
      return;
    }

    await runStdioProxy({
      serverId: opts.serverId,
      idleTimeoutSec: opts.idleTimeout,
      lazy: explicitLazy,
    });
  });

program.parseAsync(process.argv).catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(pc.red(`Error: ${message}`));
  process.exit(1);
});
