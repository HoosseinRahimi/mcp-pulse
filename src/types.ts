/**
 * Built-in client ids. Project-scoped scopes append their own suffix
 * (for example `claude-code@/path/to/project`), so a client id is an open string.
 */
export type BuiltInClientId =
  | 'claude-desktop'
  | 'cursor'
  | 'antigravity'
  | 'claude-code'
  | 'windsurf'
  | 'cline'
  | 'claude-code-project'
  | 'cursor-project';

export type ClientId = string;

export type TransportKind = 'stdio' | 'remote';
export type RuntimeProcessState = 'sleeping' | 'running' | 'starting';
export type ServerRuntimeState = 'running' | 'sleeping' | 'disabled' | 'unwrapped' | 'remote';
export type ServerTier = 'essential' | 'active' | 'idle' | 'unused' | 'disabled';

export interface McpServerConfig {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  serverUrl?: string;
  disabled?: boolean;
  [key: string]: unknown;
}

export interface ServerRecord {
  id: string;
  clientId: ClientId;
  serverName: string;
  configPath: string;
  transport: TransportKind;
  command: string | null;
  args: string[];
  env: Record<string, string>;
  url: string | null;
  rawConfig: McpServerConfig;
  enabled: boolean;
  wrapped: boolean;
  pinned: boolean;
  /** Per-server override; null means "use settings.idleSleepSec". */
  idleTimeoutSec: number | null;
  lastSeenRamMb: number | null;
  estimatedTokens: number | null;
  cachedInitJson: string | null;
  cachedToolsJson: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface UsageEventRecord {
  id: number;
  serverId: string;
  clientId: ClientId;
  method: string;
  toolName: string | null;
  durationMs: number | null;
  success: boolean;
  errorMsg: string | null;
  createdAt: number;
}

export interface ToolUsageStat {
  toolName: string;
  callCount: number;
  successCount: number;
  avgDurationMs: number | null;
  lastUsedAt: number;
}

export interface ActiveProcessRecord {
  serverId: string;
  proxyPid: number;
  childPid: number | null;
  state: RuntimeProcessState;
  startedAt: number;
  lastActivityAt: number;
}

export interface ProfileRecord {
  name: string;
  description: string | null;
  serverIds: string[];
  createdAt: number;
}

export interface PolicySettings {
  inactiveDays: number;
  minFrecency: number;
  idleSleepSec: number;
  ramBudgetMb: number;
  maxActiveServers: number;
  lazySpawn: boolean;
  /** Characters per token used when estimating context cost of tool schemas. */
  charsPerToken: number;
}

export interface ProcessTreeInfo {
  totalRssMb: number;
  processCount: number;
  pids: number[];
}

export interface RankedServer {
  server: ServerRecord;
  calls7d: number;
  calls30d: number;
  totalCalls: number;
  lastUsedAt: number | null;
  frecencyScore: number;
  ramMb: number;
  ramEstimated: boolean;
  estimatedTokens: number;
  runtimeState: ServerRuntimeState;
  tier: ServerTier;
  disableScore: number;
  topTools: ToolUsageStat[];
  activeProcess: ActiveProcessRecord | null;
}

export interface PruneCandidate {
  serverId: string;
  clientId: ClientId;
  serverName: string;
  reason: string;
  frecencyScore: number;
  totalCalls: number;
  lastUsedAt: number | null;
  ramMb: number;
  ramEstimated: boolean;
  estimatedTokens: number;
  disableScore: number;
}

export interface PrunePreview {
  candidates: PruneCandidate[];
  totalRamSavedMb: number;
  totalTokensSaved: number;
  keptCount: number;
  disabledCount: number;
  /** Enabled servers whose usage can never be observed (remote or unwrapped stdio). */
  unmeasuredCount: number;
}

export interface OptimizeOptions {
  inactiveDays: number;
  minFrecency: number;
  keepTop?: number;
  ramBudgetMb?: number;
  maxActiveServers?: number;
  clientFilter?: ClientId;
}
