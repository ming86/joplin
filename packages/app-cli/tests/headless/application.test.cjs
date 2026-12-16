const { test } = require('node:test');
const assert = require('node:assert/strict');
const load = require('./loadSource.cjs');

// Exercise the real application wiring with fake Joplin workers. These are not sync integration tests.
function fixture(options = {}) {
	const events = [];
	const diagnostics = [];
	const schedulerStatus = { kind: null, lastPeriodicFullSync: null };
	const profileCalls = [];
	const settingValues = {
		'sync.target': 9,
		'sync.9.username': 'app-client-uuid',
		'sync.10.username': 'cloud-internal-user-id',
		'sync.10.userEmail': 'cached@example.invalid',
	};
	class Base {
		store() { return { getState: () => ({
			syncStarted: false, syncPending: true, syncReport: { errors: [] },
			notLoadedMasterKeys: [], decryptionWorker: { state: 'idle' },
		}) }; }
		createDatabaseDriver() { return 'stock-driver'; }
		backgroundServicesEnabled() { return false; }
		async applySettingsSideEffects() { events.push(`background:${this.backgroundServicesEnabled()}`); }
		deinitRedux() { events.push('detach-redux'); }
		async destroy() { events.push('stop-workers'); await this.onServicesStopped(); events.push('reset-models'); }
	}
	class Logger { setLevel() {} }
	class Driver { constructor(key) { this.key = key; } }
	let attachmentReadSignal;
	const instance = {
		initialize(actions) { this.actions = actions; }, setLogger() {}, setDispatch() {},
		async start(options) { assert.equal(options.returnWhenListening, true); events.push('listen'); },
		async stop(options) {
			assert.equal(options.graceful, true);
			assert.equal(attachmentReadSignal?.aborted, true);
			events.push('drain-api');
		},
	};
	const empty = {};
	const mocks = Object.fromEntries([
		'@joplin/lib/folders-screen-utils.js', '@joplin/lib/BaseModel', '@joplin/lib/models/Folder',
		'@joplin/lib/models/BaseItem', '@joplin/lib/Synchronizer', './headless/HeadlessSyncScheduler', '@joplin/lib/models/Note', '@joplin/lib/models/Tag',
		'@joplin/lib/path-utils', '@joplin/lib/locale', 'fs-extra', '@joplin/lib/shim',
		'./setupCommand', './base-command', './utils/initializeCommandService', './cli-utils',
		'./headless/config', './headless/profile', 'proper-lockfile',
	].map(name => [name, empty]));
	Object.assign(mocks, {
		'@joplin/lib/BaseApplication': Base,
		'@joplin/lib/Cache': class {},
		'@joplin/lib/models/BaseItem': { setLocalChangeHandler: handler => events.push(handler ? 'attach-local-sync' : 'detach-local-sync') },
		'@joplin/utils/Logger': Logger,
		'./headless/DatabaseDriver': Driver,
		'./headless/HeadlessSyncScheduler': class { get status() { return schedulerStatus; } },
		'./headless/revisions': { createHeadlessRevisionActions: () => ({}) },
		'./headless/maintenance': { createHeadlessMaintenanceActions: () => ({}) },
		'./headless/attachments': { default: () => ({}), __esModule: true },
		'./headless/attachmentRead': { default: opts => { attachmentReadSignal = opts?.signal; return { prepareAttachmentRead: async () => ({}) }; }, __esModule: true },
		'./headless/conflicts': () => ({}),
		'./headless/trash': () => ({}),
		'./headless/attachmentReferences': () => ({}),
		'./headless/queryPages': { default: () => ({}), __esModule: true },
		'./headless/storage': { createHeadlessStorageActions: () => ({ storageSummary: async () => ({}) }) },
		'./headless/diagnostics': {
			logHeadlessInfo: (...args) => diagnostics.push(args),
			logHeadlessError: (...args) => diagnostics.push(args),
			initializeHeadlessDiagnostics: async () => {},
			flushHeadlessDiagnostics: async () => {},
		},
		'./headless/status': load('packages/app-cli/app/headless/status.ts', { './diagnostics': { logHeadlessError: (...args) => diagnostics.push(args) } }),
		'@joplin/lib/ClipperServer': { instance: () => instance },
		'@joplin/lib/services/DecryptionWorker': { instance: () => ({
			scheduleStart: async () => events.push('decrypt'),
			decryptionDisabledItems: async () => [{ id: 'never-exposed' }],
		}) },
		'@joplin/lib/services/search/SearchEngine': { instance: () => ({ syncTables: async () => events.push('fts') }) },
		'@joplin/lib/services/HeadlessPerformance': { setHeadlessPerformanceReporter: () => {} },
		'@joplin/lib/services/ResourceService': { runInBackground: () => events.push('resources') },
		'@joplin/lib/services/RevisionService': { instance: () => ({ runInBackground: () => events.push('revisions') }) },
		'@joplin/lib/models/Setting': {
			value: key => settingValues[key],
			saveAll: async () => events.push('save-settings'),
			cancelScheduleSave: () => events.push('cancel-settings-timer'),
		},
		'@joplin/lib/registry.js': { reg: {
			scheduleSync: async () => events.push('schedule-sync'),
			setSyncSchedulingPolicy: factory => {
				events.push(factory ? 'attach-sync-policy' : 'detach-sync-policy');
				if (factory) factory(async () => {}, () => {});
			},
			syncSchedulingPending: () => false,
			cancelTimers: async () => events.push('cancel-sync-timers'),
			syncTarget: () => ({
				fileApi: async () => ({ driver: () => ({ api: () => ({
					userId: 'server-owner-uuid',
					async loadSession() { profileCalls.push('loadSession'); },
					async exec(method, path) {
						profileCalls.push([method, path]);
						return { email: settingValues['sync.target'] === 9 ? 'server@example.invalid' : 'cloud@example.invalid' };
					},
				}) }) }),
				syncStarted: async () => true, synchronizer: async () => ({
					cancel: async () => events.push('cancel-sync'),
					waitForSyncToFinish: async () => events.push('drain-sync'),
				}),
			}),
		} },
		'./headless/runService': { runService: async operations => {
			await options.beforeStart?.(instance.actions);
			await operations.start();
			await options.afterStart?.(instance.actions, schedulerStatus);
			operations.ready(); await operations.stop();
		} },
	});
	const { Application } = load('packages/app-cli/app/app.ts', mocks);
	const app = new Application();
	app.stdout = () => events.push('ready');
	app.database_ = { close: async () => events.push('close-db') };
	return { app, events, diagnostics, profileCalls, Driver, clipper: instance, settingValues, get attachmentReadSignal() { return attachmentReadSignal; } };
}

test('headless application wires one owner: initialize, listen, drain sync/workers, flush and close', async () => {
	const { app, events, diagnostics, profileCalls, clipper, settingValues, attachmentReadSignal: initialSignal } = fixture({
		async afterStart() {
			assert.equal(app.headlessStopController_.signal.aborted, false);
		},
	});
	assert.equal(initialSignal, undefined);
	app.headlessConfig_ = { databaseKey: Buffer.alloc(32) };
	app.headlessInitialized_ = true;
	await app.runHeadlessService();
	assert.deepEqual(events, [
		'attach-sync-policy', 'attach-local-sync', 'background:true', 'decrypt', 'fts', 'resources', 'revisions', 'save-settings',
		'listen', 'schedule-sync', 'ready', 'detach-local-sync', 'drain-api', 'cancel-sync-timers', 'cancel-sync',
		'drain-sync', 'detach-sync-policy', 'detach-redux', 'stop-workers', 'save-settings', 'cancel-settings-timer',
		'close-db', 'reset-models',
	]);
	assert.equal(app.backgroundServicesEnabled(), false);
	assert.deepEqual(diagnostics, [['startup', 'private-api-ready'], ['shutdown', 'started'], ['shutdown', 'completed']]);
	assert.equal(typeof clipper.actions.headless().prepareAttachmentRead, 'function');
	assert.equal(typeof clipper.actions.headless().storageSummary, 'function');
	const summary = await clipper.actions.headless().status();
	assert.equal(summary.sync.pending, false);
	assert.equal(summary.accountEmail, 'server@example.invalid');
	assert.deepEqual(profileCalls, ['loadSession', ['GET', 'api/users/server-owner-uuid']]);
	assert.equal(summary.decryption.disabledItemCount, 1);
	assert.ok(!JSON.stringify(summary).includes('never-exposed'));
	settingValues['sync.target'] = 10;
	assert.equal((await clipper.actions.headless().status()).accountEmail, 'cloud@example.invalid');
	assert.deepEqual(profileCalls.slice(-2), ['loadSession', ['GET', 'api/users/server-owner-uuid']]);
	settingValues['sync.target'] = 6;
	assert.equal((await clipper.actions.headless().status()).accountEmail, null);
	assert.equal(profileCalls.length, 4);
	await app.stopHeadless();
	assert.equal(events.filter(value => value === 'close-db').length, 1);
});

test('application status reads the scheduler instance installed after action registration', async () => {
	const { app } = fixture({
		async beforeStart(actions) {
			const summary = await actions.headless().status();
			assert.equal(summary.sync.kind, null);
			assert.equal(summary.sync.lastPeriodicFullSync, null);
		},
		async afterStart(actions, schedulerStatus) {
			schedulerStatus.kind = 'full';
			schedulerStatus.lastPeriodicFullSync = { startTime: 1000, completedTime: null };
			const summary = await actions.headless().status();
			assert.equal(summary.sync.kind, 'full');
			assert.deepEqual(summary.sync.lastPeriodicFullSync, schedulerStatus.lastPeriodicFullSync);
		},
	});
	app.headlessConfig_ = { databaseKey: Buffer.alloc(32) };
	app.headlessInitialized_ = true;
	await app.runHeadlessService();
});

test('headless driver is opt-in and standard CLI cannot accidentally invoke the daemon', async () => {
	const { app, Driver, clipper } = fixture();
	assert.equal(app.createDatabaseDriver(), 'stock-driver');
	await assert.rejects(app.runHeadlessService(), /JOPLIN_HEADLESS=1/);
	assert.equal(clipper.actions, undefined);
	const key = Buffer.alloc(32);
	app.headlessConfig_ = { databaseKey: key };
	const driver = app.createDatabaseDriver();
	assert.ok(driver instanceof Driver);
	assert.equal(driver.key, key);
});
