#!/usr/bin/env node
import fs from 'node:fs';
import net from 'node:net';
import { pathToFileURL } from 'node:url';
import { ServiceError } from './errors.mjs';
import { logOperationError, logStartup } from './diagnostics.mjs';
import { createDesktopClient, endpoint } from './desktop/client.mjs';
import { startMcpHttpServer, validOrigin } from './mcp/http.mjs';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 41191;
const DEFAULT_TIMEOUT_MS = 15000;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 120000;
const MAX_TOKEN_FILE_BYTES = 4096;

/** Return CLI usage instructions. */
export function usageText() {
	return [
		'Usage: joplin-desktop-mcp [options]',
		'',
		'Standalone HTTP MCP server for unmodified Joplin Desktop.',
		'',
		'Options:',
		'  --host <host>                     Listen host (env: MCP_HOST, default: 127.0.0.1)',
		'  --port <port>                     Listen port (env: MCP_PORT, default: 41191)',
		'  --joplin-url <url>                Joplin Desktop Web Clipper base URL (env: JOPLIN_BASE_URL; omitted = auto-discover 41184..41194)',
		'  --allow-insecure-http             Allow non-loopback http:// for --joplin-url (env: JOPLIN_ALLOW_INSECURE_HTTP=true)',
		'  --joplin-token <token>            Fixed Joplin Desktop API token (env: JOPLIN_API_TOKEN)',
		'  --joplin-token-file <path>        Path to 0600 regular file with Joplin API token (env: JOPLIN_API_TOKEN_FILE)',
		'  --bearer-token <token>            Separate client bearer token override; requires Joplin token (env: MCP_BEARER_TOKEN)',
		'  --bearer-token-file <path>        Path to 0600 regular file with bearer token; requires Joplin token (env: MCP_BEARER_TOKEN_FILE)',
		'  --allowed-origins <origins>       Comma-separated exact HTTP(S) Origins (env: MCP_ALLOWED_ORIGINS)',
		'  --allow-writes                    Enable mutation tools (env: JOPLIN_MCP_ALLOW_WRITES=true, default: false)',
		'  --allow-attachment-writes         Enable attachment writes when writes are enabled (env: JOPLIN_MCP_ALLOW_ATTACHMENT_WRITES=true|false, default: true)',
		'  --no-allow-attachment-writes      Disable create_attachment and update_attachment',
		'  --timeout-ms <ms>                 Desktop Data API timeout in ms, 1000..120000 (env: JOPLIN_TIMEOUT_MS, default: 15000)',
		'  -h, --help                        Show this help message',
	].join('\n');
}

/** Validate a hostname or IP literal for HTTP listening. */
function isValidListenHost(value) {
	if (typeof value !== 'string' || value.length === 0 || value.trim() !== value) return false;
	if (net.isIP(value)) return true;
	if (value.length > 253 || /[/:?#@\\\s]/.test(value)) return false;
	const hostname = value.endsWith('.') ? value.slice(0, -1) : value;
	return hostname.length > 0 && hostname.split('.').every(label =>
		label.length <= 63 && /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/.test(label),
	);
}

/** Parse a strict base-10 integer string within [min, max]. */
function parseIntegerInRange(raw, min, max, label) {
	if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
		throw new ServiceError('invalid_configuration', { message: `${label} must be an integer between ${min} and ${max}` });
	}
	const value = Number(raw);
	if (!Number.isSafeInteger(value) || value < min || value > max) {
		throw new ServiceError('invalid_configuration', { message: `${label} must be an integer between ${min} and ${max}` });
	}
	return value;
}

/** Parse strict boolean strings ('true' or 'false') for env vars and --flag=value forms. */
function parseStrictBoolean(raw, label) {
	if (raw === 'true') return true;
	if (raw === 'false') return false;
	throw new ServiceError('invalid_configuration', { message: `${label} must be exactly "true" or "false"` });
}

/** Validate an inline token string (non-empty, no whitespace). */
function validateTokenValue(value, label) {
	if (typeof value !== 'string' || value.length === 0 || /\s/.test(value)) {
		throw new ServiceError('invalid_configuration', { message: `${label} must be a non-empty token without whitespace` });
	}
	return value;
}

/**
 * Read a secret token from a regular file with 0600-compatible private permissions (no group/other bits).
 * Rejects symlinks, directories, world/group-accessible files, oversized files, and whitespace tokens.
 */
function readPrivateTokenFile(filePath, label) {
	if (typeof filePath !== 'string' || filePath.trim().length === 0) {
		throw new ServiceError('invalid_configuration', { message: `${label} file path must be non-empty` });
	}
	const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
	let fd;
	try {
		fd = fs.openSync(filePath, openFlags);
	} catch (cause) {
		throw new ServiceError('invalid_configuration', { message: `Unable to open ${label} file`, cause });
	}
	try {
		const stat = fs.fstatSync(fd);
		if (!stat.isFile()) {
			throw new ServiceError('invalid_configuration', { message: `${label} file must be a regular file` });
		}
		if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
			throw new ServiceError('invalid_configuration', { message: `${label} file must have 0600 permissions (no group/other access)` });
		}
		if (stat.size === 0 || stat.size > MAX_TOKEN_FILE_BYTES) {
			throw new ServiceError('invalid_configuration', { message: `${label} file is empty or exceeds ${MAX_TOKEN_FILE_BYTES} bytes` });
		}
		const buffer = Buffer.alloc(MAX_TOKEN_FILE_BYTES + 1);
		const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0);
		if (bytesRead === 0 || bytesRead > MAX_TOKEN_FILE_BYTES) {
			throw new ServiceError('invalid_configuration', { message: `${label} file is empty or exceeds ${MAX_TOKEN_FILE_BYTES} bytes` });
		}
		const raw = buffer.subarray(0, bytesRead).toString('utf8').replace(/\r?\n$/, '');
		return validateTokenValue(raw, label);
	} finally {
		fs.closeSync(fd);
	}
}

/** Parse comma-separated allowed HTTP(S) origins. */
function parseAllowedOrigins(raw) {
	if (raw === undefined || raw === '') return [];
	const parts = raw.split(',').map(part => part.trim()).filter(Boolean);
	for (const origin of parts) {
		if (!validOrigin(origin)) {
			throw new ServiceError('invalid_configuration', { message: `Invalid allowed origin: ${origin}` });
		}
	}
	return [...new Set(parts)];
}

/**
 * Parse and validate CLI arguments and environment variables into a startup config object.
 * @param {string[]} argv CLI arguments excluding node and script path.
 * @param {Record<string, string | undefined>} [env] Environment map.
 */
export function parseCliConfig(argv = [], env = process.env) {
	const cli = {};
	const valueFlags = new Set([
		'--host',
		'--port',
		'--joplin-url',
		'--joplin-token',
		'--joplin-token-file',
		'--bearer-token',
		'--bearer-token-file',
		'--allowed-origins',
		'--timeout-ms',
	]);
	const booleanFlags = new Set([
		'--allow-insecure-http',
		'--allow-writes',
		'--allow-attachment-writes',
	]);

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === '-h' || arg === '--help') return { help: true };
		if (arg === '--no-allow-attachment-writes') {
			cli['--allow-attachment-writes'] = false;
			continue;
		}
		if (arg === '--no-allow-writes') {
			cli['--allow-writes'] = false;
			continue;
		}
		if (arg === '--no-allow-insecure-http') {
			cli['--allow-insecure-http'] = false;
			continue;
		}

		const eqIndex = arg.indexOf('=');
		const flag = eqIndex >= 0 ? arg.slice(0, eqIndex) : arg;
		const inlineValue = eqIndex >= 0 ? arg.slice(eqIndex + 1) : undefined;

		if (booleanFlags.has(flag)) {
			cli[flag] = inlineValue === undefined ? true : parseStrictBoolean(inlineValue, flag);
			continue;
		}
		if (valueFlags.has(flag)) {
			let value = inlineValue;
			if (value === undefined) {
				if (i + 1 >= argv.length) {
					throw new ServiceError('invalid_configuration', { message: `Missing value for ${flag}` });
				}
				value = argv[++i];
			}
			cli[flag] = value;
			continue;
		}
		throw new ServiceError('invalid_configuration', { message: `Unknown argument: ${arg}` });
	}

	// Host and port
	const host = cli['--host'] ?? env.MCP_HOST ?? DEFAULT_HOST;
	if (!isValidListenHost(host)) {
		throw new ServiceError('invalid_configuration', { message: 'Invalid listen host' });
	}
	const portRaw = cli['--port'] ?? env.MCP_PORT;
	const port = portRaw === undefined ? DEFAULT_PORT : parseIntegerInRange(String(portRaw), 0, 65535, 'port');

	// Boolean settings (env vars require exact "true" or "false" when set)
	const allowInsecureHttp = cli['--allow-insecure-http'] !== undefined
		? cli['--allow-insecure-http']
		: env.JOPLIN_ALLOW_INSECURE_HTTP !== undefined
			? parseStrictBoolean(env.JOPLIN_ALLOW_INSECURE_HTTP, 'JOPLIN_ALLOW_INSECURE_HTTP')
			: false;

	const allowWrites = cli['--allow-writes'] !== undefined
		? cli['--allow-writes']
		: env.JOPLIN_MCP_ALLOW_WRITES !== undefined
			? parseStrictBoolean(env.JOPLIN_MCP_ALLOW_WRITES, 'JOPLIN_MCP_ALLOW_WRITES')
			: false;

	const allowAttachmentWrites = cli['--allow-attachment-writes'] !== undefined
		? cli['--allow-attachment-writes']
		: env.JOPLIN_MCP_ALLOW_ATTACHMENT_WRITES !== undefined
			? parseStrictBoolean(env.JOPLIN_MCP_ALLOW_ATTACHMENT_WRITES, 'JOPLIN_MCP_ALLOW_ATTACHMENT_WRITES')
			: true;

	// Desktop base URL (optional; omitted triggers 41184..41194 auto-discovery)
	const rawJoplinUrl = cli['--joplin-url'] ?? env.JOPLIN_BASE_URL;
	const joplinUrl = rawJoplinUrl !== undefined && rawJoplinUrl !== ''
		? endpoint(rawJoplinUrl, allowInsecureHttp)
		: undefined;

	// Timeout (1000..120000 ms)
	const timeoutRaw = cli['--timeout-ms'] ?? env.JOPLIN_TIMEOUT_MS;
	const timeoutMs = timeoutRaw === undefined
		? DEFAULT_TIMEOUT_MS
		: parseIntegerInRange(String(timeoutRaw), MIN_TIMEOUT_MS, MAX_TIMEOUT_MS, 'timeout-ms');

	// Allowed origins
	const allowedOriginsRaw = cli['--allowed-origins'] !== undefined ? cli['--allowed-origins'] : env.MCP_ALLOWED_ORIGINS;
	const allowedOrigins = parseAllowedOrigins(allowedOriginsRaw);

	// Joplin token resolution (CLI overrides env; inline and file cannot be mixed at the same layer)
	if (cli['--joplin-token'] !== undefined && cli['--joplin-token-file'] !== undefined) {
		throw new ServiceError('invalid_configuration', { message: 'Specify either --joplin-token or --joplin-token-file, not both' });
	}
	let joplinToken;
	if (cli['--joplin-token'] !== undefined) {
		joplinToken = validateTokenValue(cli['--joplin-token'], '--joplin-token');
	} else if (cli['--joplin-token-file'] !== undefined) {
		joplinToken = readPrivateTokenFile(cli['--joplin-token-file'], '--joplin-token-file');
	} else {
		const envToken = env.JOPLIN_API_TOKEN;
		const envTokenFile = env.JOPLIN_API_TOKEN_FILE;
		if (envToken !== undefined && envTokenFile !== undefined) {
			throw new ServiceError('invalid_configuration', { message: 'Specify either JOPLIN_API_TOKEN or JOPLIN_API_TOKEN_FILE, not both' });
		}
		if (envToken !== undefined) joplinToken = validateTokenValue(envToken, 'JOPLIN_API_TOKEN');
		else if (envTokenFile !== undefined) joplinToken = readPrivateTokenFile(envTokenFile, 'JOPLIN_API_TOKEN_FILE');
	}

	// Bearer token override resolution
	if (cli['--bearer-token'] !== undefined && cli['--bearer-token-file'] !== undefined) {
		throw new ServiceError('invalid_configuration', { message: 'Specify either --bearer-token or --bearer-token-file, not both' });
	}
	let bearerToken;
	if (cli['--bearer-token'] !== undefined) {
		bearerToken = validateTokenValue(cli['--bearer-token'], '--bearer-token');
	} else if (cli['--bearer-token-file'] !== undefined) {
		bearerToken = readPrivateTokenFile(cli['--bearer-token-file'], '--bearer-token-file');
	} else {
		const envBearer = env.MCP_BEARER_TOKEN;
		const envBearerFile = env.MCP_BEARER_TOKEN_FILE;
		if (envBearer !== undefined && envBearerFile !== undefined) {
			throw new ServiceError('invalid_configuration', { message: 'Specify either MCP_BEARER_TOKEN or MCP_BEARER_TOKEN_FILE, not both' });
		}
		if (envBearer !== undefined) bearerToken = validateTokenValue(envBearer, 'MCP_BEARER_TOKEN');
		else if (envBearerFile !== undefined) bearerToken = readPrivateTokenFile(envBearerFile, 'MCP_BEARER_TOKEN_FILE');
	}

	if (bearerToken !== undefined && joplinToken === undefined) {
		throw new ServiceError('invalid_configuration', {
			message: 'Configuring a bearer token override requires configuring a Joplin API token as well',
		});
	}

	return {
		help: false,
		host,
		port,
		joplinUrl,
		allowInsecureHttp,
		joplinToken,
		bearerToken,
		allowedOrigins,
		allowWrites,
		allowAttachmentWrites,
		timeoutMs,
	};
}

/** Start the HTTP MCP server and wire SIGINT/SIGTERM for graceful 5s drain. */
export async function runCli(argv = process.argv.slice(2), env = process.env) {
	const config = parseCliConfig(argv, env);
	if (config.help) {
		process.stdout.write(`${usageText()}\n`);
		return null;
	}

	const desktop = createDesktopClient({
		baseUrl: config.joplinUrl,
		allowInsecureHttp: config.allowInsecureHttp,
		skipPort: config.port,
		requestTimeoutMs: config.timeoutMs,
	});

	const server = await startMcpHttpServer({
		desktop,
		allowWrites: config.allowWrites,
		allowAttachmentWrites: config.allowAttachmentWrites,
		joplinToken: config.joplinToken,
		bearerToken: config.bearerToken,
		listenHost: config.host,
		listenPort: config.port,
		allowedOrigins: config.allowedOrigins,
	});

	logStartup({
		host: config.host,
		port: server.port,
		allowWrites: config.allowWrites,
		allowAttachmentWrites: config.allowWrites && config.allowAttachmentWrites,
		desktopBaseUrlConfigured: Boolean(config.joplinUrl),
		allowInsecureHttp: config.allowInsecureHttp,
		bearerOverrideConfigured: Boolean(config.bearerToken),
		authMode: config.joplinToken ? 'configured' : 'passthrough',
		allowedOriginCount: config.allowedOrigins.length,
	});

	let shuttingDown = false;
	const shutdown = () => {
		if (shuttingDown) return;
		shuttingDown = true;
		void server.close().finally(() => {
			process.exitCode = 0;
		});
	};
	process.once('SIGINT', shutdown);
	process.once('SIGTERM', shutdown);
	return server;
}

/** Determine whether this module is invoked directly as the Node entrypoint. */
function isMainModule() {
	if (!process.argv[1]) return false;
	try {
		return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
	} catch {
		return import.meta.url === pathToFileURL(process.argv[1]).href;
	}
}

if (isMainModule()) {
	runCli().catch(error => {
		if (error instanceof ServiceError && error.code === 'invalid_configuration') {
			process.stderr.write(`Configuration error: ${error.message}\n`);
		} else {
			logOperationError(error, { operation: 'cli_startup' });
		}
		process.exitCode = 1;
	});
}
