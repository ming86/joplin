import {
	createAccountRegistry,
	bindEmbeddingProvider,
	ServiceError,
	type AccountConfiguration,
	type AccountTrashNoteResult,
	type AccountTrashNotebookResult,
	type CoreStorageSummary,
	type JoplinBackend,
	type NoteRevisionComparison,
	type NotebookNotEmptyDetails,
	type NoteUpdate,
	type RevisionNoteUpdate,
	type StorageSummary,
	type TrashNoteInput,
	type TrashNoteResult,
	type TrashNotebookInput,
	type TrashNotebookResult,
} from '../index.mjs';
const configs: AccountConfiguration[] = [];
const registry = createAccountRegistry(configs);
const service = registry.forPrincipal('verified-subject', 'account');
const revisionUpdate: RevisionNoteUpdate = { base_revision_id: 'a'.repeat(32), body_patch: 'patch' };
const ordinaryUpdate: NoteUpdate = { body: 'content' };
void revisionUpdate;
void ordinaryUpdate;
// @ts-expect-error Contextual body patches require the native revision precondition.
const unrevisionedPatch: NoteUpdate = { body_patch: 'patch' };
void unrevisionedPatch;
void service.search({ query: 'test', mode: 'hybrid', limit: 10 });
// @ts-expect-error Unknown modes are not silently keyword search.
void service.search({ query: 'test', mode: 'vector-ish' });
// @ts-expect-error Backends cannot be selected through search input.
void service.search({ query: 'test', baseUrl: 'https://other.invalid' });
// @ts-expect-error Upload/import fields are deliberately not exposed.
void service.createNote({ title: 'test', body: 'content', parentId: 'notebook', image_data_url: 'x' });
const provider = bindEmbeddingProvider({ id: 'space', revision: 'rev', dimensions: 2, preprocessingVersion: 'v1' }, async () => ({ data: [{ index: 0, embedding: [1, 0] }] }));
void provider.embed(['example'], 'document');
// @ts-expect-error Model purposes are explicit.
void provider.embed(['example'], 'unknown');
const comparison: NoteRevisionComparison = {
  note_id: 'a'.repeat(32),
  from_revision_id: 'b'.repeat(32),
  to_revision_id: 'c'.repeat(32),
  to_current: false,
  title_diff: '',
  body_diff: '',
  from_body_total_line_count: 2,
  to_body_total_line_count: 3,
  metadata_changes: [],
};
void comparison.from_body_total_line_count;
void service.listNoteSummaries({ notebookId: 'notebook', page: 1, limit: 30 });
void service.listConflicts({ page: 1, limit: 20 });
void service.readConflict({ id: 'b'.repeat(32) });
// @ts-expect-error Conflict inspection accepts only page options.
void service.listConflicts({ page: 1, scope: 'all' });
// @ts-expect-error Conflict reads require a conflict note id.
void service.readConflict({});
void service.createWebPlaceholder({ id: 'note', parentId: 'notebook', receipt: 'receipt' });
// @ts-expect-error Web placeholder creation must never carry user Markdown to POST.
void service.createWebPlaceholder({ id: 'note', parentId: 'notebook', receipt: 'receipt', body: 'Markdown' });
// @ts-expect-error A caller cannot select an arbitrary Data API URL through web listing.
void service.listNoteSummaries({ baseUrl: 'https://other.invalid' });

const notEmptyDetails: NotebookNotEmptyDetails = { active_notes: 2, active_sub_notebooks: 1 };
const notEmptyError = new ServiceError('notebook_not_empty', false, 'Not empty', { details: notEmptyDetails });
const activeNotesCount: number | undefined = notEmptyError.details?.active_notes;
const activeSubNotebooksCount: number | undefined = notEmptyError.details?.active_sub_notebooks;
void activeNotesCount;
void activeSubNotebooksCount;
// @ts-expect-error ServiceError details require numeric counts.
new ServiceError('notebook_not_empty', false, 'Not empty', { details: { active_notes: '2', active_sub_notebooks: 1 } });

const trashNoteInput: TrashNoteInput = { id: 'a'.repeat(32) };
const trashedNote: Promise<AccountTrashNoteResult> = service.trashNote(trashNoteInput);
void trashedNote;
// @ts-expect-error Note trashing requires an id.
void service.trashNote({});
// @ts-expect-error Note trashing rejects unknown properties.
void service.trashNote({ id: 'a'.repeat(32), base_revision_id: 'b'.repeat(32) });

const trashNotebookInput: TrashNotebookInput = { id: 'c'.repeat(32), recursive: true };
const trashedNotebook: Promise<AccountTrashNotebookResult> = service.trashNotebook(trashNotebookInput);
const trashedEmptyNotebook: Promise<AccountTrashNotebookResult> = service.trashNotebook({ id: 'c'.repeat(32) });
void trashedNotebook;
void trashedEmptyNotebook;
// @ts-expect-error recursive must be a boolean when supplied.
void service.trashNotebook({ id: 'c'.repeat(32), recursive: 'yes' });

// Legacy library delete methods stay intact on AccountService for non-MCP callers.
void service.deleteNote('a'.repeat(32));
void service.deleteNotebook('c'.repeat(32));

declare const backend: JoplinBackend;
const backendTrashedNote: Promise<TrashNoteResult> = backend.trashNote({ id: 'a'.repeat(32) });
const backendTrashedNotebook: Promise<TrashNotebookResult> = backend.trashNotebook({ id: 'c'.repeat(32), recursive: false });
const backendStorage: Promise<CoreStorageSummary> = backend.storageSummary();
const accountStorage: Promise<StorageSummary> = service.storageSummary();
void backendStorage;
void accountStorage;
void backendTrashedNote;
void backendTrashedNotebook;
void backend.deleteNote('a'.repeat(32));
void backend.deleteNotebook('c'.repeat(32));
