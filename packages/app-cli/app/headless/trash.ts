import HeadlessTrash, {
	HeadlessTrashRequestError,
	ListTrashRequest,
	RestoreTrashItemRequest,
	TrashNoteRequest,
	TrashNotebookNotEmptyDetails,
	TrashNotebookRequest,
} from '@joplin/lib/services/HeadlessTrash';

/** Return only known pre-mutation Trash failures in the headless error envelope. */
async function withTrashPreflightErrors<T>(operation: ()=> Promise<T>): Promise<T | { error: { code: string; message: string; applied: false; details?: TrashNotebookNotEmptyDetails } }> {
	try {
		return await operation();
	} catch (error) {
		if (!(error instanceof HeadlessTrashRequestError)) throw error;
		const payload: { code: string; message: string; applied: false; details?: TrashNotebookNotEmptyDetails } = {
			code: String(error.code),
			message: error.message,
			applied: false,
		};
		if (
			error.code === 'notebook_not_empty' &&
			error.details &&
			Number.isSafeInteger(error.details.active_notes) &&
			error.details.active_notes >= 0 &&
			Number.isSafeInteger(error.details.active_sub_notebooks) &&
			error.details.active_sub_notebooks >= 0
		) {
			payload.details = {
				active_notes: error.details.active_notes,
				active_sub_notebooks: error.details.active_sub_notebooks,
			};
		}
		return { error: payload };
	}
}

/** The fixed native Trash actions exposed by the headless service. */
export default function createHeadlessTrashActions() {
	return Object.assign(Object.create(null), {
		/** List deleted notes and notebooks with native conflict and encrypted-title metadata. */
		listTrash: (input: ListTrashRequest) => withTrashPreflightErrors(() => HeadlessTrash.listTrash(input)),
		/** Move one active note to Trash through the native Trash service. */
		trashNote: (input: TrashNoteRequest) => withTrashPreflightErrors(() => HeadlessTrash.trashNote(input)),
		/** Move an active notebook and optional recursive subtree to Trash through the native Trash service. */
		trashNotebook: (input: TrashNotebookRequest) => withTrashPreflightErrors(() => HeadlessTrash.trashNotebook(input)),
		/** Restore one deleted note through the native Trash restore service. */
		restoreNote: (input: RestoreTrashItemRequest) => withTrashPreflightErrors(() => HeadlessTrash.restoreNote(input)),
		/** Restore one deleted notebook and its deleted descendants through the native service. */
		restoreNotebook: (input: RestoreTrashItemRequest) => withTrashPreflightErrors(() => HeadlessTrash.restoreNotebook(input)),
	});
}
