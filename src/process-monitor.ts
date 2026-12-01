import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { PulseDb } from './db.js';
import type { ProcessTreeInfo } from './types.js';

const execFileAsync = promisify(execFile);

export interface ProcessEntry {
  pid: number;
  ppid: number;
  rssMb: number;
  name: string;
  commandLine: string;
}

export interface ZombieCleanResult {
  killedOrphans: Array<{ serverId: string; childPid: number }>;
  clearedStaleEntries: string[];
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

export async function snapshotProcesses(): Promise<Map<number, ProcessEntry>> {
  const map = new Map<number, ProcessEntry>();

  if (process.platform === 'win32') {
    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize,Name,CommandLine | ConvertTo-Json -Compress',
        ],
        { maxBuffer: 16 * 1024 * 1024, timeout: 8000 }
      );
      const trimmed = stdout.trim();
      if (!trimmed) return map;
      const parsed = JSON.parse(trimmed) as
        | Array<{
            ProcessId: number;
            ParentProcessId: number;
            WorkingSetSize: number;
            Name?: string;
            CommandLine?: string;
          }>
        | {
            ProcessId: number;
            ParentProcessId: number;
            WorkingSetSize: number;
            Name?: string;
            CommandLine?: string;
          };
      const rows = Array.isArray(parsed) ? parsed : [parsed];
      for (const r of rows) {
        if (!r || typeof r.ProcessId !== 'number') continue;
        map.set(r.ProcessId, {
          pid: r.ProcessId,
          ppid: Number(r.ParentProcessId ?? 0),
          rssMb: Math.round(((Number(r.WorkingSetSize ?? 0) / (1024 * 1024)) * 100)) / 100,
          name: r.Name ?? '',
          commandLine: r.CommandLine ?? '',
        });
      }
    } catch {
      // Fallback: empty map if CIM query fails
    }
    return map;
  }

  try {
    const { stdout } = await execFileAsync(
      'ps',
      ['-eo', 'pid=,ppid=,rss=,comm=,args='],
      { maxBuffer: 16 * 1024 * 1024, timeout: 5000 }
    );
    for (const line of stdout.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const match = trimmed.match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/);
      if (!match) continue;
      const pid = Number(match[1]);
      const ppid = Number(match[2]);
      const rssKb = Number(match[3]);
      map.set(pid, {
        pid,
        ppid,
        rssMb: Math.round(((rssKb / 1024) * 100)) / 100,
        name: match[4] ?? '',
        commandLine: match[5] ?? '',
      });
    }
  } catch {
    // Ignore ps failures
  }
  return map;
}

export async function getProcessTreeUsage(
  rootPid: number,
  existingSnapshot?: Map<number, ProcessEntry>
): Promise<ProcessTreeInfo> {
  const snapshot = existingSnapshot ?? (await snapshotProcesses());
  if (!snapshot.has(rootPid)) {
    return { totalRssMb: 0, processCount: 0, pids: [] };
  }

  const childrenByParent = new Map<number, number[]>();
  for (const entry of snapshot.values()) {
    const list = childrenByParent.get(entry.ppid) ?? [];
    list.push(entry.pid);
    childrenByParent.set(entry.ppid, list);
  }

  const visited = new Set<number>();
  const queue: number[] = [rootPid];
  let totalRssMb = 0;

  while (queue.length > 0) {
    const pid = queue.shift()!;
    if (visited.has(pid)) continue;
    visited.add(pid);
    const entry = snapshot.get(pid);
    if (entry) {
      totalRssMb += entry.rssMb;
    }
    const children = childrenByParent.get(pid);
    if (children) {
      for (const childPid of children) {
        if (!visited.has(childPid)) {
          queue.push(childPid);
        }
      }
    }
  }

  return {
    totalRssMb: Math.round(totalRssMb * 100) / 100,
    processCount: visited.size,
    pids: Array.from(visited),
  };
}

export async function killProcessTree(pid: number): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (!isPidAlive(pid)) return;

  if (process.platform === 'win32') {
    try {
      await execFileAsync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
        timeout: 5000,
      });
      return;
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already exited
      }
      return;
    }
  }

  const tree = await getProcessTreeUsage(pid);
  const pids = tree.pids.length > 0 ? tree.pids.reverse() : [pid];
  for (const p of pids) {
    try {
      process.kill(p, 'SIGTERM');
    } catch {
      // Ignore
    }
  }

  await new Promise((resolve) => setTimeout(resolve, 400));
  for (const p of pids) {
    if (isPidAlive(p)) {
      try {
        process.kill(p, 'SIGKILL');
      } catch {
        // Ignore
      }
    }
  }
}

export async function findAndCleanOrphanedProcesses(
  db: PulseDb,
  dryRun = false
): Promise<ZombieCleanResult> {
  const active = db.listActiveProcesses();
  const killedOrphans: Array<{ serverId: string; childPid: number }> = [];
  const clearedStaleEntries: string[] = [];

  for (const proc of active) {
    const proxyAlive = isPidAlive(proc.proxyPid);
    const childAlive = proc.childPid ? isPidAlive(proc.childPid) : false;

    if (!proxyAlive) {
      if (childAlive && proc.childPid) {
        killedOrphans.push({ serverId: proc.serverId, childPid: proc.childPid });
        if (!dryRun) {
          await killProcessTree(proc.childPid);
        }
      }
      clearedStaleEntries.push(proc.serverId);
      if (!dryRun) {
        db.clearActiveProcess(proc.serverId);
      }
    }
  }

  return { killedOrphans, clearedStaleEntries };
}
