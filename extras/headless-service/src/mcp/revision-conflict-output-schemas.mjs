/** Build a closed object schema for fixed result records. */
const object = (properties, required = Object.keys(properties), description) => ({
	type: 'object',
	properties,
	required,
	additionalProperties: false,
	...(description ? { description } : {}),
});

const id = { type: 'string', pattern: '^[a-f0-9]{32}$' };
const nullableId = { type: ['string', 'null'], pattern: '^[a-f0-9]{32}$' };
const accountEmail = { type: ['string', 'null'] };
const nonNegativeInt = { type: 'integer', minimum: 0 };
const lineCount = { type: 'integer', minimum: 1 };
const sha256 = { type: 'string', pattern: '^[a-f0-9]{64}$' };
const jsonValueSchema = { type: ['string', 'number', 'boolean', 'null', 'array', 'object'] };

/** Strip nested description strings when cloning properties into oneOf variants. */
function bareProperties(properties) {
	return Object.fromEntries(Object.entries(properties).map(([key, schema]) => {
		if (!schema || typeof schema !== 'object' || !Object.hasOwn(schema, 'description')) return [key, schema];
		const { description: _description, ...rest } = schema;
		return [key, rest];
	}));
}

/** Record one side of a metadata change while preserving field presence. */
const metadataValue = {
	oneOf: [
		object({ present: { type: 'boolean', const: false } }),
		object({ present: { type: 'boolean', const: true }, value: jsonValueSchema }),
	],
};

/** UTF-16-safe body chunk fields added by the revision and conflict readers. */
const bodyChunkProperties = {
	body_total_line_count: lineCount,
	body_length: nonNegativeInt,
	body_offset: nonNegativeInt,
	body_returned_chars: nonNegativeInt,
	has_more: { type: 'boolean' },
	offset: nonNegativeInt,
	nextOffset: { type: ['integer', 'null'], minimum: 0 },
	totalLength: nonNegativeInt,
	offsetUnit: { type: 'string', const: 'utf16-code-unit' },
};

/** File metadata returned when a complete text body is stored as an MCP resource. */
const fileDescriptor = object({
	uri: { type: 'string' },
	filename: { type: 'string' },
	mime_type: { type: 'string' },
	size: nonNegativeInt,
	sha256,
	expires_at: { type: 'string', format: 'date-time' },
});

/** Full-body measurements returned when body text is omitted. */
const bodyMeasureProperties = {
	body_length: nonNegativeInt,
	body_size_bytes: nonNegativeInt,
	body_sha256: sha256,
	body_total_line_count: lineCount,
};

/**
 * Keep a union of fields visible to clients that inspect object properties, while
 * requiring one exact closed shape to match the selected output mode.
 */
function outputModeSchema(variants, description) {
	const properties = Object.assign({}, ...variants.map(variant => variant.properties));
	const sharedRequired = variants.map(variant => variant.required)
		.reduce((shared, required) => shared.filter(field => required.includes(field)));
	return {
		type: 'object',
		properties,
		required: sharedRequired,
		additionalProperties: false,
		...(description ? { description } : {}),
		oneOf: variants.map(variant => ({ ...variant, properties: bareProperties(variant.properties) })),
	};
}

/** Summary row in a single-note revision page. */
const revisionSummary = object({
	revision_id: id,
	captured_time: { type: 'integer' },
	parent_revision_id: nullableId,
	accountEmail,
});

/** One tracked metadata field changed between two revision snapshots. */
const metadataChange = object({
	field: { type: 'string' },
	from: metadataValue,
	to: metadataValue,
});

/** Current native note fields retained for every available conflict output mode. */
const conflictNoteContext = {
	id,
	parent_id: { type: 'string' },
	title: { type: 'string' },
	created_time: { type: 'integer' },
	updated_time: { type: 'integer' },
	is_todo: { type: 'integer', enum: [0, 1] },
	todo_completed: { type: 'integer' },
	markup_language: { type: 'integer' },
	is_conflict: { type: 'integer', enum: [0, 1] },
	conflict_original_id: { type: 'string' },
};

/** Exact note shape for one available conflict side output mode. */
const conflictNote = {
	type: 'object',
	oneOf: [
		object({ ...conflictNoteContext, body: { type: 'string' }, ...bodyChunkProperties }, undefined, 'Inline body chunk.'),
		object({ ...conflictNoteContext, body_total_line_count: lineCount, file: fileDescriptor }, undefined, 'Exported UTF-8 file.'),
		object({ ...conflictNoteContext, ...bodyMeasureProperties }, undefined, 'Metadata-only measurements.'),
	],
};

/** Create the status-specific result schema for one conflict side. */
function conflictSide(statuses) {
	return {
		oneOf: [
			object({ id, status: { type: 'string', const: 'available' }, note: conflictNote }, ['id', 'status', 'note'], 'Available note.'),
			...statuses.map(status => object({ id, status: { type: 'string', const: status } }, ['id', 'status'], `Unavailable: ${status}.`)),
		],
	};
}

const conflictSideSchema = conflictSide(['trashed', 'encrypted', 'locked']);
const originalSideSchema = conflictSide(['missing', 'trashed', 'encrypted', 'locked']);
originalSideSchema.oneOf.push(object({
	id: { type: 'null' },
	status: { type: 'string', const: 'unlinked' },
}, ['id', 'status'], 'Unlinked original.'));

const revisionContext = {
	note_id: id,
	revision_id: id,
	captured_time: { type: 'integer' },
	title: { type: 'string' },
	metadata: { type: 'object', additionalProperties: jsonValueSchema },
	accountEmail,
};

const compareContext = {
	accountEmail,
	note_id: id,
	from_revision_id: id,
	to_revision_id: id,
	to_current: { type: 'boolean' },
	from_body_total_line_count: lineCount,
	to_body_total_line_count: lineCount,
};

/** Success output JSON Schemas for the native revision and conflict MCP tools. */
export const revisionConflictOutputSchemas = {
	list_revisions: object({
		accountEmail,
		items: {
			type: 'array',
			items: object({
				note_id: id,
				revision_id: id,
				parent_revision_id: nullableId,
				captured_time: {
					type: 'integer', minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER,
					description: 'Native item_updated_time (Unix epoch ms); may be adjusted to preserve parent order and is not collection, synchronization, or first-observed time.',
				},
				current_title: { type: ['string', 'null'] },
				current_notebook_id: nullableId,
			}),
		},
		page: { type: 'integer', minimum: 1, maximum: 10_000_000 },
		limit: { type: 'integer', minimum: 1, maximum: 10_000_000 },
		hasMore: { type: 'boolean' },
	}),
	list_note_revisions: object({
		accountEmail,
		items: { type: 'array', items: revisionSummary },
		hasMore: { type: 'boolean' },
	}),
	read_note_revision: outputModeSchema([
		object({ ...revisionContext, body: { type: 'string' }, ...bodyChunkProperties }, undefined, 'Inline body chunk.'),
		object({ ...revisionContext, body_total_line_count: lineCount, file: fileDescriptor }, undefined, 'Exported UTF-8 file.'),
		object({ ...revisionContext, ...bodyMeasureProperties }, undefined, 'Metadata-only measurements.'),
	]),
	compare_note_revisions: outputModeSchema([
		object({
			...compareContext,
			title_diff: { type: 'string' },
			body_diff: { type: 'string' },
			metadata_changes: { type: 'array', items: metadataChange },
		}, undefined, 'Inline diffs.'),
		object({
			...compareContext,
			metadata_changes: { type: 'array', items: metadataChange },
			file: fileDescriptor,
		}, undefined, 'Exported diff file.'),
	]),
	list_conflicts: object({
		accountEmail,
		items: {
			type: 'array',
			items: object({
				id,
				title: { type: 'string' },
				conflict_original_id: { type: 'string' },
				created_time: { type: 'integer' },
				updated_time: { type: 'integer' },
			}),
		},
		hasMore: { type: 'boolean' },
	}),
	read_conflict: object({
		accountEmail,
		conflict: conflictSideSchema,
		original: originalSideSchema,
	}),
};
