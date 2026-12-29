#!/usr/bin/env node
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ServiceError } from './index.mjs';
import { openMcpRuntime } from './src/semantic/runtime.mjs';
import { createMcpSession } from './src/mcp/session.mjs';
import { serveStdio } from './src/mcp/stdio.mjs';
import { createPayloadCapacity } from './src/payload-capacity.mjs';
import { openUsageLog, parseUsageLogConfig } from './src/mcp/usage-log.mjs';
export { createMcpSession } from './src/mcp/session.mjs';

async function main() {
	let runtime;
	let usageLog;
	let transport;
	let stopRequested = false;
	const stop = () => {
		if (stopRequested) return;
		stopRequested = true;
		if (transport) void transport.close();
	};
	process.on('SIGTERM', stop);
	process.on('SIGINT', stop);
	try {
		try {
			if (process.argv.length !== 3) throw new ServiceError('usage_node_mcp_mjs_absolute_config_path');
			const usageLogConfig = parseUsageLogConfig(process.env);
			runtime = await openMcpRuntime(process.argv[2]);
			if (stopRequested) return;
			usageLog = await openUsageLog(usageLogConfig);
			if (stopRequested) return;
			const { service, allowWrites, allowAttachmentWrites, semanticEnabled } = runtime;
			const payloadCapacity = createPayloadCapacity();
			transport = serveStdio(createMcpSession(service, { allowWrites, allowAttachmentWrites, semanticEnabled, payloadCapacity }), { payloadCapacity, usageLog });
			if (stopRequested) void transport.close();
			const result = await transport.done;
			process.stdin.destroy();
			process.exitCode = result.failed ? 1 : 0;
		} catch (error) {
			// Never print a backend URL, token, note, input JSON or native stack trace.
			console.error(`MCP startup failed: ${error instanceof ServiceError ? error.code : 'configuration_or_transport_error'}`);
			process.exitCode = 1;
		} finally {
			try { await usageLog?.close(); } catch { console.error('MCP usage log shutdown failed'); process.exitCode = 1; }
			try { await runtime?.close(); } catch { console.error('MCP semantic shutdown failed'); process.exitCode = 1; }
		}
	} finally {
		// Retain signal handlers until usage log and lease cleanup finish.
		process.removeListener('SIGTERM', stop);
		process.removeListener('SIGINT', stop);
	}
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) void main();
