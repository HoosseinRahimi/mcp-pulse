#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { Command, InvalidArgumentError } from 'commander';
import pc from 'picocolors';
import {
  disableServer,
  enableServer,
  getDefaultCliEntryPath,
  scanAllClients,
  unwrapServer,
  wrapServer,
} from './clients.js';
import { startDashboardServer } from './dashboard.js';
import { PulseDb } from './db.js';
import {
  findAndCleanOrphanedProcesses,
  getProcessTreeUsage,
  isPidAlive,
  snapshotProcesses,
} from './process-monitor.js';
import { runStdioProxy } from './proxy.js';
import { applyOptimization, previewOptimization, rankServers } from './ranking.js';
import type { ClientId, RankedServer } from './types.js';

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

function formatStateBadge(item: RankedServer): string {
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

function printRankedReport(db: PulseDb): void {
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
}

const program = new Command();

program
  .name('mcp-pulse')
  .description('Rank MCP servers by usage, sleep idle processes, and save RAM')
  .version('0.1.0');

program
  .command('scan')
  .description('Discover MCP servers across supported client config files')
  .action(() => {
    const db = new PulseDb();
    try {
      const summary = scanAllClients(db);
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

const rankAction = () => {
  const db = new PulseDb();
  try {
    scanAllClients(db);
    printRankedReport(db);
  } finally {
    db.close();
  }
};

program
  .command('rank')
  .description('Rank MCP servers by frecency, usage count, RAM, and token footprint')
  .action(rankAction);

program
  .command('status')
  .description('Alias for rank')
  .action(rankAction);

program
  .command('wrap [serverId]')
  .description('Wrap stdio MCP server(s) with mcp-pulse proxy for tracking & lazy-sleep')
  .option('--all', 'Wrap all stdio servers')
  .option('--client <client>', 'Filter by client ID when using --all')
  .action((serverId: string | undefined, opts: { all?: boolean; client?: string }) => {
    const db = new PulseDb();
    try {
      scanAllClients(db);
      const cliPath = getDefaultCliEntryPath();
      if (opts.all) {
        const targets = db
          .listServers(opts.client as ClientId | undefined)
          .filter((s) => s.transport === 'stdio');
        let wrappedCount = 0;
        for (const s of targets) {
          const res = wrapServer(db, s.id, cliPath);
          if (res.wrapped) {
            wrappedCount++;
            console.log(`${pc.green('Wrapped')} ${s.id}${res.reason ? pc.dim(` (${res.reason})`) : ''}`);
          }
        }
        console.log(pc.bold(`Done: ${wrappedCount} stdio server(s) wrapped.`));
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
  .action(
    (opts: {
      apply?: boolean;
      inactiveDays?: number;
      minFrecency?: number;
      keepTop?: number;
      ramBudget?: number;
      maxActive?: number;
      client?: string;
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

        if (preview.candidates.length === 0) {
          console.log(pc.green('All enabled MCP servers look healthy — nothing to disable.'));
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

        if (!opts.apply) {
          console.log(pc.dim('Dry-run only. Re-run with --apply to disable these servers.'));
          return;
        }

        const applied = applyOptimization(db, preview);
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
  .action(async () => {
    const db = new PulseDb();
    try {
      const active = db.listActiveProcesses();
      if (active.length === 0) {
        console.log(pc.dim('No active mcp-pulse proxy processes running.'));
        return;
      }
      const snapshot = await snapshotProcesses();
      const rows: string[][] = [];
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
        rows.push([
          proc.serverId,
          stateLabel,
          String(proc.proxyPid),
          proc.childPid ? String(proc.childPid) : '-',
          `${tree.totalRssMb.toFixed(1)} MB`,
          String(tree.processCount),
        ]);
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
  .action(async () => {
    const db = new PulseDb();
    try {
      const result = await findAndCleanOrphanedProcesses(db, false);
      console.log(
        `Killed ${result.killedOrphans.length} orphaned process tree(s), cleared ${result.clearedStaleEntries.length} stale state entry(ies).`
      );
    } finally {
      db.close();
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
    console.log(`${pc.bold(pc.cyan('MCP Pulse Dashboard'))} running at ${pc.underline(handle.url)}`);
    console.log(pc.dim('Press Ctrl+C to stop.'));

    if (opts.open) {
      if (process.platform === 'win32') {
        spawn('cmd.exe', ['/c', 'start', '', handle.url], { detached: true, stdio: 'ignore' }).unref();
      } else if (process.platform === 'darwin') {
        spawn('open', [handle.url], { detached: true, stdio: 'ignore' }).unref();
      } else {
        spawn('xdg-open', [handle.url], { detached: true, stdio: 'ignore' }).unref();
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
  .description('Internal transparent stdio proxy invoked by wrapped MCP client configs')
  .requiredOption('--server-id <id>', 'Target server ID (<clientId>:<serverName>)')
  .option('--idle-timeout <sec>', 'Idle sleep timeout in seconds', parseNonNegativeNumber)
  .option('--no-lazy', 'Disable cached-schema lazy spawning')
  .action(async (opts: { serverId: string; idleTimeout?: number; lazy?: boolean }) => {
    await runStdioProxy({
      serverId: opts.serverId,
      idleTimeoutSec: opts.idleTimeout,
      lazy: opts.lazy,
    });
  });

program.parseAsync(process.argv).catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(pc.red(`Error: ${message}`));
  process.exit(1);
});
