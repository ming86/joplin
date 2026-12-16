import BaseApplication from '@joplin/lib/BaseApplication';
import { refreshFolders } from '@joplin/lib/folders-screen-utils.js';
import ResourceService from '@joplin/lib/services/ResourceService';
import { ModelType } from '@joplin/lib/BaseModel';
import Folder from '@joplin/lib/models/Folder';
import BaseItem from '@joplin/lib/models/BaseItem';
import Note from '@joplin/lib/models/Note';
import Tag from '@joplin/lib/models/Tag';
import Setting, { Env } from '@joplin/lib/models/Setting';
import { reg } from '@joplin/lib/registry.js';
import { dirname, fileExtension } from '@joplin/lib/path-utils';
import { _ } from '@joplin/lib/locale';
import { pathExists, readFile, readdirSync } from 'fs-extra';
import RevisionService from '@joplin/lib/services/RevisionService';
import shim from '@joplin/lib/shim';
import setupCommand from './setupCommand';
import BaseCommand from './base-command';
import { FolderEntity, NoteEntity } from '@joplin/lib/services/database/types';
import initializeCommandService from './utils/initializeCommandService';
import { cliUtils } from './cli-utils';
import Cache from '@joplin/lib/Cache';
import * as locker from 'proper-lockfile';
import { debuglog } from 'node:util';
import { setHeadlessPerformanceReporter } from '@joplin/lib/services/HeadlessPerformance';
import Logger from '@joplin/utils/Logger';
import ClipperServer from '@joplin/lib/ClipperServer';
import DecryptionWorker from '@joplin/lib/services/DecryptionWorker';
import SearchEngine from '@joplin/lib/services/search/SearchEngine';
import { HeadlessConfig, headlessArgv } from './headless/config';
import HeadlessSyncScheduler from './headless/HeadlessSyncScheduler';
import Synchronizer from '@joplin/lib/Synchronizer';
import HeadlessDatabaseDriver from './headless/DatabaseDriver';
import { createProfileDirectory, prepareProfile } from './headless/profile';
import { runService } from './headless/runService';
import { createHeadlessActionApi, getHeadlessAccountEmail } from './headless/status';
import { createHeadlessRevisionActions } from './headless/revisions';
import { createHeadlessMaintenanceActions } from './headless/maintenance';
import createHeadlessAttachmentActions from './headless/attachments';
import createHeadlessAttachmentReadActions from './headless/attachmentRead';
import createHeadlessConflictActions from './headless/conflicts';
import createHeadlessTrashActions from './headless/trash';
import createHeadlessAttachmentReferenceActions from './headless/attachmentReferences';
import createHeadlessQueryPageActions from './headless/queryPages';
import { createHeadlessStorageActions } from './headless/storage';
import { initializeHeadlessDiagnostics, logHeadlessError, logHeadlessInfo, flushHeadlessDiagnostics } from './headless/diagnostics';

type FolderOrNoteType = ModelType.Note | ModelType.Folder | 'folderOrNote';

type CommandMetadata = ReturnType<BaseCommand['metadata']>;


export class Application extends BaseApplication {

	private commands_: Record<string, BaseCommand> = {};
	private commandMetadata_: Record<string, CommandMetadata> = null;
	private activeCommand_: BaseCommand = null;
	private allCommandsLoaded_ = false;
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Dynamic GUI type with many optional methods
	private gui_: any = null;
	private cache_ = new Cache();
	private headlessConfig_: HeadlessConfig | null = null;
	private headlessInitialized_ = false;
	private headlessBackground_ = false;
	private headlessStop_: Promise<void> | null = null;
	private headlessStopController_: AbortController | null = null;

	protected override createDatabaseDriver() {
		return this.headlessConfig_ ? new HeadlessDatabaseDriver(this.headlessConfig_.databaseKey) : super.createDatabaseDriver();
	}

	protected override backgroundServicesEnabled() {
		return this.headlessBackground_ || super.backgroundServicesEnabled();
	}

	protected override async onServicesStopped() {
		if (!this.headlessConfig_) return;
		await Setting.saveAll();
		Setting.cancelScheduleSave();
		await this.database_.close();
	}

	/** Drain the private API and background workers, reporting the stage if shutdown fails. */
	private async stopHeadless() {
		if (!this.headlessInitialized_) return;
		if (!this.headlessStop_) {
			this.headlessStop_ = (async () => {
				logHeadlessInfo('shutdown', 'started');
				let stage = 'drain-api';
				try {
					this.headlessBackground_ = false;
					this.headlessStopController_?.abort();
					BaseItem.setLocalChangeHandler(null);
					await ClipperServer.instance().stop({ graceful: true });
					stage = 'drain-sync';
					const syncTimersStopped = reg.cancelTimers();
					if (await reg.syncTarget().syncStarted()) {
						const synchronizer = await reg.syncTarget().synchronizer();
						await synchronizer.cancel();
						await synchronizer.waitForSyncToFinish();
					}
					await syncTimersStopped;
					reg.setSyncSchedulingPolicy(null);
					this.deinitRedux();
					stage = 'stop-workers-and-database';
					await super.destroy();
					this.headlessInitialized_ = false;
					logHeadlessInfo('shutdown', 'completed');
				} catch (error) {
					logHeadlessError('shutdown', stage, error);
					throw error;
				}
			})();
		}
		await this.headlessStop_;
	}

	/** Run the authenticated private API with the native headless background services. */
	public async runHeadlessService() {
		if (!this.headlessConfig_) throw new Error('serve requires JOPLIN_HEADLESS=1 and an encrypted profile.');
		const clipper = ClipperServer.instance();
		const logger = new Logger();
		logger.setLevel(Logger.LEVEL_NONE);
		clipper.setLogger(logger);
		// Status is registered before startup installs the scheduler; read the instance when called.
		let syncScheduler: HeadlessSyncScheduler | null = null;
		this.headlessStopController_ = new AbortController();
		const extraActions = Object.assign(Object.create(null),
			createHeadlessRevisionActions(),
			createHeadlessMaintenanceActions(),
			createHeadlessAttachmentActions(),
			createHeadlessAttachmentReadActions({ signal: this.headlessStopController_.signal }),
			createHeadlessConflictActions(),
			createHeadlessTrashActions(),
			createHeadlessAttachmentReferenceActions(),
			createHeadlessQueryPageActions(),
			createHeadlessStorageActions(),
		);
		clipper.initialize(createHeadlessActionApi(
			() => ({ ...this.store().getState(), syncPending: reg.syncSchedulingPending() ?? this.store().getState().syncPending }),
			async () => (await DecryptionWorker.instance().decryptionDisabledItems()).length,
			async () => getHeadlessAccountEmail(Setting.value('sync.target'), async () => {
				const fileApi = await reg.syncTarget().fileApi();
				return fileApi.driver().api();
			}),
			extraActions,
			() => syncScheduler?.status ?? { kind: null, lastPeriodicFullSync: null },
		));
		clipper.setDispatch(action => this.dispatch(action));
		await runService({
			start: async () => {
				reg.setSyncSchedulingPolicy((run, pendingChanged) => {
					syncScheduler = new HeadlessSyncScheduler((options, wifiCheck) => run({
						...options,
						onError: (error, stage) => logHeadlessError('sync', stage, error),
					}, wifiCheck), pendingChanged, this.headlessConfig_.syncIntervalSeconds * 1000, error => {
						logHeadlessError('sync', 'schedule-recurring', error);
						this.stdout('headless: sync scheduling failed');
					});
					return syncScheduler;
				});
				BaseItem.setLocalChangeHandler(() => {
					void reg.scheduleSync(reg.syncAsYouTypeInterval(), { syncSteps: Synchronizer.partialSyncSteps }).catch(error => {
						logHeadlessError('sync', 'schedule-local-change', error);
						this.stdout('headless: sync scheduling failed');
					});
				});
				this.headlessBackground_ = true;
				await this.applySettingsSideEffects();
				await DecryptionWorker.instance().scheduleStart();
				await SearchEngine.instance().syncTables();
				ResourceService.runInBackground();
				RevisionService.instance().runInBackground();
				await Setting.saveAll();
				await clipper.start({ returnWhenListening: true });
				void reg.scheduleSync(0).catch(error => {
					logHeadlessError('sync', 'schedule-startup', error);
					this.stdout('headless: sync scheduling failed');
				});
			},
			stop: () => this.stopHeadless(),
			ready: () => {
				logHeadlessInfo('startup', 'private-api-ready');
				this.stdout('headless: private API ready; synchronization and decryption may still be pending');
			},
			timedOut: () => {
				logHeadlessInfo('shutdown', 'timed-out');
				this.stdout('headless: shutdown timed out; exiting without claiming a clean checkpoint');
				void flushHeadlessDiagnostics().finally(() => process.exit(1));
			},
		});
	}

	public gui() {
		return this.gui_;
	}

	public commandStdoutMaxWidth() {
		return this.gui().stdoutMaxWidth();
	}

	public async guessTypeAndLoadItem(pattern: string, options: { parent?: FolderEntity } | null = null) {
		let type: FolderOrNoteType = ModelType.Note;
		if (pattern.indexOf('/') === 0) {
			type = ModelType.Folder;
			pattern = pattern.substr(1);
		}
		return this.loadItem(type, pattern, options);
	}

	public async loadItem(type: FolderOrNoteType, pattern: string, options: { parent?: FolderEntity } | null = null) {
		const output = await this.loadItems(type, pattern, options);

		if (output.length > 1) {
			// output.sort((a, b) => { return a.user_updated_time < b.user_updated_time ? +1 : -1; });

			// let answers = { 0: _('[Cancel]') };
			// for (let i = 0; i < output.length; i++) {
			// 	answers[i + 1] = output[i].title;
			// }

			// Not really useful with new UI?
			throw new Error(_('More than one item match "%s". Please narrow down your query.', pattern));

			// let msg = _('More than one item match "%s". Please select one:', pattern);
			// const response = await cliUtils.promptMcq(msg, answers);
			// if (!response) return null;

			// return output[response - 1];
		} else {
			return output.length ? output[0] : null;
		}
	}

	public async loadItemOrFail(type: FolderOrNoteType, pattern: string) {
		const output = await this.loadItem(type, pattern);
		if (!output) throw new Error(_('Cannot find "%s".', pattern));
		return output;
	}

	public async loadItems(type: FolderOrNoteType, pattern: string, options: { parent?: FolderEntity } | null = null): Promise<(FolderEntity | NoteEntity)[]> {
		if (type === 'folderOrNote') {
			const folders: FolderEntity[] = await this.loadItems(ModelType.Folder, pattern, options);
			if (folders.length) return folders;
			return await this.loadItems(ModelType.Note, pattern, options);
		}

		pattern = pattern ? pattern.toString() : '';

		if (type === ModelType.Folder && (pattern === Folder.conflictFolderTitle() || pattern === Folder.conflictFolderId())) return [Folder.conflictFolder()];

		if (!options) options = {};

		const parent = options.parent ? options.parent : app().currentFolder();
		const ItemClass = BaseItem.itemClass(type);

		if (type === ModelType.Note && pattern.indexOf('*') >= 0) {
			// Handle it as pattern
			if (!parent) throw new Error(_('No notebook selected.'));
			return await Note.previews(parent.id, { titlePattern: pattern });
		} else {
			// Single item
			let item = null;
			if (type === ModelType.Note) {
				if (!parent) throw new Error(_('No notebook has been specified.'));
				item = await (ItemClass as typeof Note).loadFolderNoteByField(parent.id, 'title', pattern);
			} else {
				item = await ItemClass.loadByTitle(pattern);
			}
			if (item) return [item];

			item = await ItemClass.load(pattern); // Load by id
			if (item) return [item];

			if (pattern.length >= 2) {
				return await ItemClass.loadByPartialId(pattern);
			}
		}

		return [];
	}

	public setupCommand(cmd: BaseCommand) {
		return setupCommand(cmd, (t: string) => this.stdout(t), () => this.store(), () => this.gui());
	}

	public stdout(text: string) {
		return this.gui().stdout(text);
	}

	public async exit(code = 0) {
		const doExit = async () => {
			this.gui().exit();
			await super.exit(code);
		};

		// Give it a few seconds to cancel otherwise exit anyway
		shim.setTimeout(async () => {
			await doExit();
		}, 5000);

		if (await reg.syncTarget().syncStarted()) {
			this.stdout(_('Cancelling background synchronisation... Please wait.'));
			const sync = await reg.syncTarget().synchronizer();
			await sync.cancel();
		}

		await doExit();
	}

	public commands(uiType: string = null) {
		if (!this.allCommandsLoaded_) {
			// eslint-disable-next-line github/array-foreach -- Old code before rule was applied
			readdirSync(__dirname).forEach(path => {
				if (path.indexOf('command-') !== 0) return;
				if (path.endsWith('.test.js')) return;
				const ext = fileExtension(path);
				if (ext !== 'js') return;

				const CommandClass = require(`./${path}`);
				let cmd = new CommandClass();
				if (!cmd.enabled()) return;
				cmd = this.setupCommand(cmd);
				this.commands_[cmd.name()] = cmd;
			});

			this.allCommandsLoaded_ = true;
		}

		if (uiType !== null) {
			const temp: Record<string, BaseCommand> = {};
			for (const n in this.commands_) {
				if (!this.commands_.hasOwnProperty(n)) continue;
				const c = this.commands_[n];
				if (!c.supportsUi(uiType)) continue;
				temp[n] = c;
			}
			return temp;
		}

		return this.commands_;
	}

	public async commandNames() {
		const metadata = await this.commandMetadata();
		const output = [];
		for (const n in metadata) {
			if (!metadata.hasOwnProperty(n)) continue;
			output.push(n);
		}
		return output;
	}

	public async commandMetadata() {
		if (this.commandMetadata_) return this.commandMetadata_;

		let output = await this.cache_.getItem('metadata') as Record<string, CommandMetadata>;
		if (output) {
			this.commandMetadata_ = output;
			return { ...this.commandMetadata_ };
		}

		const commands = this.commands();

		output = {};
		for (const n in commands) {
			if (!commands.hasOwnProperty(n)) continue;
			const cmd = commands[n];
			output[n] = cmd.metadata();
		}

		await this.cache_.setItem('metadata', output, 1000 * 60 * 60 * 24);

		this.commandMetadata_ = output;
		return { ...this.commandMetadata_ };
	}


	public hasGui() {
		return this.gui() && !this.gui().isDummy();
	}

	public findCommandByName(name: string) {
		if (this.commands_[name]) return this.commands_[name];

		let CommandClass = null;
		try {
			CommandClass = require(`${__dirname}/command-${name}.js`);
		} catch (error) {
			if (error.message && error.message.indexOf('Cannot find module') >= 0) {
				const e: Error & { type?: string } = new Error(_('No such command: %s', name));
				e.type = 'notFound';
				throw e;
			} else {
				throw error;
			}
		}

		let cmd = new CommandClass();
		cmd = this.setupCommand(cmd);
		this.commands_[name] = cmd;
		return this.commands_[name];
	}

	public dummyGui() {
		return {
			isDummy: () => {
				return true;
			},
			prompt: (initialText = '', promptString = '', options: Record<string, unknown> | null = null) => {
				return cliUtils.prompt(initialText, promptString, options);
			},
			showConsole: () => {},
			maximizeConsole: () => {},
			stdout: (text: string) => {
				// eslint-disable-next-line no-console
				console.info(text);
			},
			fullScreen: () => {},
			exit: () => {},
			showModalOverlay: () => {},
			hideModalOverlay: () => {},
			stdoutMaxWidth: () => {
				return 100;
			},
			forceRender: () => {},
			termSaveState: () => {},
			termRestoreState: () => {},
		};
	}

	public async execCommand(argv: string[]): Promise<void> {
		if (!argv.length) return this.execCommand(['help']);
		// reg.logger().debug('execCommand()', argv);
		const commandName = argv[0];
		this.activeCommand_ = this.findCommandByName(commandName);

		let outException = null;
		try {
			if (this.gui().isDummy() && !this.activeCommand_.supportsUi('cli')) throw new Error(_('The command "%s" is only available in GUI mode', this.activeCommand_.name()));
			const cmdArgs = cliUtils.makeCommandArgs(this.activeCommand_, argv);
			await this.activeCommand_.action(cmdArgs);
		} catch (error) {
			outException = error;
		}
		this.activeCommand_ = null;
		if (outException) throw outException;
	}

	public currentCommand() {
		return this.activeCommand_;
	}

	public async loadKeymaps() {
		interface KeyMapItem {
			keys: string[];
			type: 'function' | 'prompt';
			command: string;
			cursorPosition?: number;
		}

		const defaultKeyMap: KeyMapItem[] = [
			{ keys: [':'], type: 'function', command: 'enter_command_line_mode' },
			{ keys: ['TAB'], type: 'function', command: 'focus_next' },
			{ keys: ['SHIFT_TAB'], type: 'function', command: 'focus_previous' },
			{ keys: ['UP'], type: 'function', command: 'move_up' },
			{ keys: ['DOWN'], type: 'function', command: 'move_down' },
			{ keys: ['PAGE_UP'], type: 'function', command: 'page_up' },
			{ keys: ['PAGE_DOWN'], type: 'function', command: 'page_down' },
			{ keys: ['ENTER'], type: 'function', command: 'activate' },
			{ keys: ['DELETE', 'BACKSPACE'], type: 'function', command: 'delete' },
			{ keys: ['n'], type: 'function', command: 'next_link' },
			{ keys: ['b'], type: 'function', command: 'previous_link' },
			{ keys: ['o'], type: 'function', command: 'open_link' },
			{ keys: [' '], type: 'prompt', command: 'todo toggle $n' },
			{ keys: ['tc'], type: 'function', command: 'toggle_console' },
			{ keys: ['tm'], type: 'function', command: 'toggle_metadata' },
			{ keys: ['ti'], type: 'function', command: 'toggle_ids' },
			{ keys: ['r'], type: 'prompt', command: 'restore $n' },
			{ keys: ['/'], type: 'prompt', command: 'search ""', cursorPosition: -2 },
			{ keys: ['mn'], type: 'prompt', command: 'mknote ""', cursorPosition: -2 },
			{ keys: ['mt'], type: 'prompt', command: 'mktodo ""', cursorPosition: -2 },
			{ keys: ['mb'], type: 'prompt', command: 'mkbook ""', cursorPosition: -2 },
			{ keys: ['yn'], type: 'prompt', command: 'cp $n ""', cursorPosition: -2 },
			{ keys: ['dn'], type: 'prompt', command: 'mv $n ""', cursorPosition: -2 },
			{ keys: ['z'], type: 'function', command: 'toggle_folder_collapse' },
		];

		// Filter the keymap item by command so that items in keymap.json can override
		// the default ones.
		const itemsByCommand: Record<string, KeyMapItem> = {};

		for (let i = 0; i < defaultKeyMap.length; i++) {
			itemsByCommand[defaultKeyMap[i].command] = defaultKeyMap[i];
		}

		const filePath = `${Setting.value('profileDir')}/keymap.json`;
		if (await pathExists(filePath)) {
			try {
				let configString = await readFile(filePath, 'utf-8');
				configString = configString.replace(/^\s*\/\/.*/, ''); // Strip off comments
				const keymap = JSON.parse(configString);
				for (let keymapIndex = 0; keymapIndex < keymap.length; keymapIndex++) {
					const item = keymap[keymapIndex];
					itemsByCommand[item.command] = item;
				}
			} catch (error) {
				let msg = error.message ? error.message : '';
				msg = `Could not load keymap ${filePath}\n${msg}`;
				error.message = msg;
				throw error;
			}
		}

		const output = [];
		for (const n in itemsByCommand) {
			if (!itemsByCommand.hasOwnProperty(n)) continue;
			output.push(itemsByCommand[n]);
		}

		// Map reserved shortcuts to their equivalent key
		// https://github.com/cronvel/terminal-kit/issues/101
		for (let i = 0; i < output.length; i++) {
			const newKeys = output[i].keys.map(k => {
				k = k.replace(/CTRL_H/g, 'BACKSPACE');
				k = k.replace(/CTRL_I/g, 'TAB');
				k = k.replace(/CTRL_M/g, 'ENTER');
				return k;
			});
			output[i].keys = newKeys;
		}

		return output;
	}

	// We need this special case here because by the time the `version` command
	// runs, the keychain has already been setup.
	public checkIfKeychainEnabled(argv: string[]) {
		return argv.indexOf('version') < 0;
	}

	/** Start the CLI with an encrypted dedicated profile and the supplied headless configuration. */
	public async startHeadless(argv: string[], config: HeadlessConfig) {
		this.headlessConfig_ = config;
		// Forward only typed, content-free timings despite the headless native log level of none.
		const debug = debuglog('joplin-headless');
		setHeadlessPerformanceReporter(record => debug('%s', JSON.stringify(record)));
		try {
			await this.start(argv);
		} finally {
			setHeadlessPerformanceReporter(null);
		}
	}

	/** Prepare the selected profile, run the command, and drain initialized headless services. */
	public async start(argv: string[]) {
		const headlessConfig = this.headlessConfig_;
		let release: (()=> Promise<void>) | undefined;
		let completed = false;
		let stage = 'create-profile-directory';
		try {
			if (headlessConfig) {
				process.umask(0o077);
				headlessConfig.profileDir = await createProfileDirectory(headlessConfig.profileDir);
				stage = 'initialize-diagnostics';
				await initializeHeadlessDiagnostics(headlessConfig.profileDir);
				logHeadlessInfo('startup', 'starting');
				stage = 'acquire-profile-lease';
				release = await locker.lock(headlessConfig.profileDir, {
					retries: 0,
					stale: 30000,
					update: 10000,
					onCompromised: error => {
						logHeadlessError('profile-lease', 'compromised', error);
						console.error('Headless profile lease lost; stopping immediately.');
						void flushHeadlessDiagnostics().finally(() => process.exit(1));
					},
				});
				stage = 'prepare-profile';
				await prepareProfile(headlessConfig.profileDir);
				stage = 'prepare-command';
				argv = headlessArgv(argv, headlessConfig);
			}
			stage = 'start-application';
			await this.startImpl(argv);
			completed = true;
		} catch (error) {
			if (headlessConfig) logHeadlessError('startup', stage, error);
			throw error;
		} finally {
			headlessConfig?.databaseKey.fill(0);
			await this.stopHeadless();
			// A partially initialized application exits in main.js; keep its lease until exit.
			if (release && (completed || !this.database_)) await release();
		}
	}

	private async startImpl(argv: string[]) {
		// TODO: Currently, `pluginAssetDir` needs to be set differently for each platform and requires
		// a call to Setting.setConstant. Ideally, this would be done in a way that requires users to
		// set this constant on startup.
		Setting.setConstant('pluginAssetDir', `${dirname(require.resolve('@joplin/renderer'))}/assets`);

		const keychainEnabled = !this.headlessConfig_ && this.checkIfKeychainEnabled(argv);
		argv = await super.start(argv, { keychainEnabled, setupGlobalLogger: !this.headlessConfig_ });
		this.headlessInitialized_ = !!this.headlessConfig_;

		cliUtils.setStdout((object: string) => {
			return this.stdout(object);
		});

		this.initRedux();

		// Since the settings need to be loaded before the store is created, it will never
		// receive the SETTING_UPDATE_ALL even, which mean state.settings will not be
		// initialised. So we manually call dispatchUpdateAll() to force an update.
		Setting.dispatchUpdateAll();

		if (!shim.sharpEnabled()) this.logger().warn('Sharp is disabled - certain image-related features will not be available');

		initializeCommandService(this.store(), Setting.value('env') === Env.Dev);

		// If we have some arguments left at this point, it's a command
		// so execute it.
		if (argv.length) {
			this.gui_ = this.dummyGui();

			const initialFolder = await Folder.load(Setting.value('activeFolderId'));
			await this.switchCurrentFolder(initialFolder);
			await this.applySettingsSideEffects();

			try {
				await this.execCommand(argv);
			} catch (error) {
				if (this.headlessConfig_) throw error;
				if (this.showStackTraces_) {
					console.error(error);
				} else {
					// eslint-disable-next-line no-console
					console.info(error.message);
				}
				process.exit(1);
			}

			if (this.headlessConfig_) return;

			await Setting.saveAll();
			await this.database_.close();

			// Need to call exit() explicitly, otherwise Node wait for any timeout to complete
			// https://stackoverflow.com/questions/18050095
			process.exit(0);
		} else {
			// Otherwise open the GUI
			const keymap = await this.loadKeymaps();

			const AppGui = require('./app-gui.js').default;
			this.gui_ = new AppGui(this, this.store(), keymap);
			this.gui_.setLogger(this.logger());
			await this.gui_.start();

			await refreshFolders(action => this.store().dispatch(action), '');

			const tags = await Tag.allWithNotes();

			ResourceService.runInBackground();

			RevisionService.instance().runInBackground();

			this.dispatch({
				type: 'TAG_UPDATE_ALL',
				items: tags,
			});

			this.store().dispatch({
				type: 'FOLDER_SELECT',
				id: Setting.value('activeFolderId'),
			});

			this.startRotatingLogMaintenance(Setting.value('profileDir'));
		}
	}
}

let application_: Application = null;

function app() {
	if (application_) return application_;
	application_ = new Application();
	return application_;
}

export default app;
