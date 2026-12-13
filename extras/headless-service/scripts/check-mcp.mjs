#!/usr/bin/env node
// Wire smoke using our small reference client; an optional note read can capture a native revision.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { StdioTestClient } from './lib/stdio-client.mjs';
let client;
try {
	assert.ok(process.argv[2], 'A configuration path is required');
	const config = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
	assert.notEqual(config.semantic?.enabled, true, 'MCP smoke requires semantic indexing to be disabled');
	client = new StdioTestClient(process.argv[2]);
	const init = await client.initialize();
	const catalog = await client.request('tools/list');
	for (const name of ['get_status', 'read_note', 'list_notes', 'list_notebooks', 'search_notes']) assert.ok(catalog.tools.some(tool => tool.name === name));
	console.log('PASS mcp-initialize-and-tool-discovery');
	for (const name of ['get_status', 'list_notebooks', 'list_notes']) assert.equal((await client.call(name)).isError, false);
	if (process.argv[3]) assert.equal((await client.call('read_note', { id: process.argv[3] })).isError, false);
	const search = await client.call('search_notes', { query: process.argv[4] ?? 'mcp', mode: 'keyword', limit: 5 });
	assert.equal(search.isError, false);
	if (process.argv[3] && process.argv[4]) assert.ok(search.structuredContent.results.some(n => n.id === process.argv[3]));
	console.log('PASS mcp-account-read-and-keyword-requests');
	await client.close(); assert.equal(client.child.exitCode, 0);
	console.log(`PASS mcp-read-smoke (protocol ${init.protocolVersion}; no model calls; optional NOTE_ID may capture a native revision snapshot)`);
} catch {
	console.error('FAIL mcp-read-smoke; inspect local configuration and service availability');
	process.exitCode = 1;
} finally { if (client) await client.close(); }
