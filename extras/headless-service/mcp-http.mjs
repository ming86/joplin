#!/usr/bin/env node
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ServiceError } from './index.mjs';
import { openMcpRuntime } from './src/semantic/runtime.mjs';
import { startMcpHttpServer } from './src/mcp/http.mjs';
import { openUsageLog, parseUsageLogConfig } from './src/mcp/usage-log.mjs';

/** Run the stateless HTTP transport from one absolute configuration file. */
async function main() {
	let runtime;
	let usageLog;
	let server;
	let closeServerPromise;
	let stopRequested = false;
	let stopClosedServer = false;
	let resolveStopped;
	const stopped = new Promise(resolve => { resolveStopped = resolve; });
	const closeServer = () => closeServerPromise ??= server.close();
	const stop = () => {
		if (stopRequested) return;
		stopRequested = true;
		if (!server) {
			resolveStopped();
			return;
		}
		stopClosedServer = true;
		void closeServer().then(resolveStopped, () => {
			console.error('MCP HTTP shutdown failed');
			process.exitCode = 1;
			resolveStopped();
		});
	};

	process.on('SIGTERM', stop);
	process.on('SIGINT', stop);
	try {
		try {
			if (process.argv.length !== 3 || !path.isAbsolute(process.argv[2])) {
				throw new ServiceError('usage_node_mcp_http_mjs_absolute_config_path');
			}
			const usageLogConfig = parseUsageLogConfig(process.env);
			runtime = await openMcpRuntime(process.argv[2], { transport: 'http' });
			if (stopRequested) return;
			usageLog = await openUsageLog(usageLogConfig);
			if (stopRequested) return;
			server = await startMcpHttpServer({ service: runtime.service, allowWrites: runtime.allowWrites, allowAttachmentWrites: runtime.allowAttachmentWrites, semanticEnabled: runtime.semanticEnabled, ...runtime.httpConfig, usageLog });
			if (stopRequested) return;
			await stopped;
		} catch (error) {
			// Never print a backend URL, token, note, input JSON or native stack trace.
			console.error(`MCP startup failed: ${error instanceof ServiceError ? error.code : 'configuration_or_transport_error'}`);
			process.exitCode = 1;
		} finally {
			try {
				if (server) await closeServer();
			} catch {
				// A signal-driven close reports its failure once in stop().
				if (!stopClosedServer) { console.error('MCP HTTP shutdown failed'); process.exitCode = 1; }
			}
			try { await usageLog?.close(); } catch { console.error('MCP usage log shutdown failed'); process.exitCode = 1; }
			try { await runtime?.close(); } catch { console.error('MCP semantic shutdown failed'); process.exitCode = 1; }
		}
	} finally {
		// Retain signal handlers until server, usage log, and lease cleanup finish.
		process.removeListener('SIGTERM', stop);
		process.removeListener('SIGINT', stop);
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) void main();
