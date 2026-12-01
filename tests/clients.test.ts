import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  disableServer,
  enableServer,
  scanAllClients,
  unwrapServer,
  wrapServer,
} from '../dist/clients.js';
import { PulseDb } from '../dist/db.js';
import { getBackupsDir } from '../dist/paths.js';

describe('Multi-client Config Discovery, Vault & Wrapping', () => {
  let tmpDir: string;
  let cursorPath: string;
  let claudeCodePath: string;
  let db: PulseDb;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-pulse-clients-'));
    process.env.MCP_PULSE_HOME = path.join(tmpDir, 'pulse-home');

    cursorPath = path.join(tmpDir, 'cursor-mcp.json');
    claudeCodePath = path.join(tmpDir, 'claude.json');

    fs.writeFileSync(
      cursorPath,
      JSON.stringify(
        {
          mcpServers: {
            fsTool: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem'], env: { ROOT: '/tmp' } },
          },
        },
        null,
        2
      ),
      'utf8'
    );

    fs.writeFileSync(
      claudeCodePath,
      JSON.stringify(
        {
          numStartups: 42,
          userID: 'keep-me-intact',
          mcpServers: {
            gitTool: { command: 'uvx', args: ['mcp-server-git'] },
          },
        },
        null,
        2
      ),
      'utf8'
    );

    process.env.MCP_PULSE_CLIENTS_JSON = JSON.stringify({
      cursor: cursorPath,
      'claude-code': claudeCodePath,
    });
    db = new PulseDb();
  });

  afterEach(() => {
    db.close();
    delete process.env.MCP_PULSE_HOME;
    delete process.env.MCP_PULSE_CLIENTS_JSON;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('scans clients, wraps idempotently, creates backups, and unwraps cleanly', () => {
    const scan1 = scanAllClients(db);
    assert.equal(scan1.clientsFound.length, 2);
    assert.equal(scan1.servers.length, 2);

    const w1 = wrapServer(db, 'cursor:fsTool', '/fake/cli.js');
    assert.equal(w1.wrapped, true);
    const w2 = wrapServer(db, 'cursor:fsTool', '/fake/cli.js');
    assert.equal(w2.wrapped, true);
    assert.equal(w2.reason, 'Already wrapped');

    const cursorAfterWrap = JSON.parse(fs.readFileSync(cursorPath, 'utf8'));
    assert.equal(cursorAfterWrap.mcpServers.fsTool.command, process.execPath);
    assert.deepEqual(cursorAfterWrap.mcpServers.fsTool.args, [
      '/fake/cli.js',
      'proxy',
      '--server-id',
      'cursor:fsTool',
    ]);

    // Rescanning while wrapped must NOT clobber original command in DB
    scanAllClients(db);
    assert.equal(db.getServer('cursor:fsTool')?.command, 'npx');

    const backups = fs.readdirSync(getBackupsDir());
    assert.ok(backups.length >= 1);

    unwrapServer(db, 'cursor:fsTool');
    const cursorAfterUnwrap = JSON.parse(fs.readFileSync(cursorPath, 'utf8'));
    assert.equal(cursorAfterUnwrap.mcpServers.fsTool.command, 'npx');
    assert.deepEqual(cursorAfterUnwrap.mcpServers.fsTool.args, [
      '-y',
      '@modelcontextprotocol/server-filesystem',
    ]);
    assert.deepEqual(cursorAfterUnwrap.mcpServers.fsTool.env, { ROOT: '/tmp' });
  });

  it('handles disable/enable with disabled flag vs vault removal while preserving .claude.json keys', () => {
    scanAllClients(db);

    // Cursor supports disabled: true
    disableServer(db, 'cursor:fsTool');
    const cursorDisabled = JSON.parse(fs.readFileSync(cursorPath, 'utf8'));
    assert.equal(cursorDisabled.mcpServers.fsTool.disabled, true);
    enableServer(db, 'cursor:fsTool');
    const cursorEnabled = JSON.parse(fs.readFileSync(cursorPath, 'utf8'));
    assert.equal(cursorEnabled.mcpServers.fsTool.disabled, undefined);

    // Claude Code removes entry into vault and preserves unrelated top-level keys
    disableServer(db, 'claude-code:gitTool');
    const claudeDisabled = JSON.parse(fs.readFileSync(claudeCodePath, 'utf8'));
    assert.equal(claudeDisabled.numStartups, 42);
    assert.equal(claudeDisabled.userID, 'keep-me-intact');
    assert.equal(claudeDisabled.mcpServers.gitTool, undefined);

    // Re-scanning keeps vaulted server visible as disabled
    scanAllClients(db);
    assert.equal(db.getServer('claude-code:gitTool')?.enabled, false);

    // Re-enable restores from vault
    enableServer(db, 'claude-code:gitTool');
    const claudeEnabled = JSON.parse(fs.readFileSync(claudeCodePath, 'utf8'));
    assert.equal(claudeEnabled.mcpServers.gitTool.command, 'uvx');
    assert.deepEqual(claudeEnabled.mcpServers.gitTool.args, ['mcp-server-git']);
  });

  it('prunes ghost servers deleted from configs and avoids backup filename collisions', () => {
    scanAllClients(db);
    assert.ok(db.getServer('cursor:fsTool'));

    // Rapid consecutive writes produce distinct backup files
    disableServer(db, 'cursor:fsTool');
    enableServer(db, 'cursor:fsTool');
    disableServer(db, 'cursor:fsTool');
    const cursorBackups = fs
      .readdirSync(getBackupsDir())
      .filter((f) => f.startsWith('cursor-'));
    assert.equal(cursorBackups.length, 3);

    // Manually remove fsTool from cursor config (and keep claude-code vaulted server intact)
    disableServer(db, 'claude-code:gitTool');
    fs.writeFileSync(cursorPath, JSON.stringify({ mcpServers: {} }, null, 2), 'utf8');

    scanAllClients(db);
    assert.equal(db.getServer('cursor:fsTool'), null);
    assert.equal(db.getServer('claude-code:gitTool')?.enabled, false);
  });
});
