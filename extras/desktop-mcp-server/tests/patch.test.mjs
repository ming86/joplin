import test from 'node:test';
import assert from 'node:assert/strict';
import { applyBodyPatch, parsePatch, splitBody } from '../src/domain/patch.mjs';
import { ServiceError } from '../src/errors.mjs';

function assertPatchError(fn, expectedCode) {
	assert.throws(fn, error => {
		assert.ok(error instanceof ServiceError, `expected ServiceError, got ${error}`);
		assert.equal(error.code, expectedCode);
		assert.equal(error.outcomeUnknown, false);
		return true;
	});
}

test('splitBody retains exact CRLF, LF, lone CR, and final empty record', () => {
	assert.deepEqual(splitBody(''), [{ text: '', separator: '' }]);
	assert.deepEqual(splitBody('a\r\nb\nc\rd\n'), [
		{ text: 'a', separator: '\r\n' },
		{ text: 'b', separator: '\n' },
		{ text: 'c', separator: '\r' },
		{ text: 'd', separator: '\n' },
		{ text: '', separator: '' },
	]);
});

test('applyBodyPatch preserves CRLF, LF, and lone CR line endings and mixed unchanged hunks', () => {
	assert.equal(applyBodyPatch('a\r\nb\r\nc\r\n', '@@\r\n a\r\n-b\r\n+B\r\n c\r\n'), 'a\r\nB\r\nc\r\n');
	assert.equal(applyBodyPatch('a\nb\nc\n', '@@\n a\n-b\n+B\n c\n'), 'a\nB\nc\n');
	assert.equal(applyBodyPatch('a\rb\rc\r', '@@\n a\n-b\n+B\n c\n'), 'a\rB\rc\r');

	// Identical replacement keeps original mixed separators untouched.
	const mixed = 'one\r\ntwo\nthree\rfour';
	assert.equal(applyBodyPatch(mixed, '@@\n one\n-two\n+two\n three\n'), mixed);
});

test('applyBodyPatch handles trailing newline logical empty line and empty note', () => {
	// Adding a line after a trailing newline replaces the final empty logical line while keeping the terminator.
	assert.equal(applyBodyPatch('alpha\n', '@@\n alpha\n+\n+beta\n'), 'alpha\n\nbeta\n');
	// Removing the trailing break removes the separator by dropping the final empty record.
	assert.equal(applyBodyPatch('alpha\n', '@@\n alpha\n-\n'), 'alpha');
	// Empty body matches a single empty context line.
	assert.equal(applyBodyPatch('', '@@\n-\n+first line\n+second line'), 'first line\nsecond line');
});

test('applyBodyPatch applies multiple ordered non-overlapping hunks and parses bare @@', () => {
	const original = 'h1\nbody1\nmid\nh2\nbody2\nend\n';
	const patch = '@@\n h1\n-body1\n+BODY1\n@@\n h2\n-body2\n+BODY2\n+extra';
	assert.equal(parsePatch(patch).length, 2);
	assert.equal(applyBodyPatch(original, patch), 'h1\nBODY1\nmid\nh2\nBODY2\nextra\nend\n');
});

test('applyBodyPatch supports no-op edit where removed line is re-added verbatim', () => {
	const original = 'first\r\nsecond\r\nthird\r\n';
	assert.equal(applyBodyPatch(original, '@@\n first\n-second\n+second\n'), original);
});

test('parsePatch and applyBodyPatch reject invalid patch syntax with note_patch_invalid', () => {
	assertPatchError(() => parsePatch(''), 'note_patch_invalid');
	assertPatchError(() => parsePatch('plain text'), 'note_patch_invalid');
	assertPatchError(() => parsePatch('@@ -1,1 +1,1 @@\n-a\n+b'), 'note_patch_invalid');
	assertPatchError(() => parsePatch('@@\n context only'), 'note_patch_invalid');
	assertPatchError(() => parsePatch('@@\n+addition only'), 'note_patch_invalid');
	assertPatchError(() => parsePatch('@@\n\n-a\n+b'), 'note_patch_invalid');
	assertPatchError(() => parsePatch('@@\n?a\n+b'), 'note_patch_invalid');
	assertPatchError(() => parsePatch('@@\n-a\n+b\n@@'), 'note_patch_invalid');
});

test('applyBodyPatch reports note_patch_not_found, note_patch_ambiguous, and note_patch_order', () => {
	assertPatchError(() => applyBodyPatch('alpha\nbeta\n', '@@\n-missing\n+found'), 'note_patch_not_found');
	assertPatchError(() => applyBodyPatch('dup\nmid\ndup\n', '@@\n-dup\n+one'), 'note_patch_ambiguous');
	assertPatchError(
		() => applyBodyPatch('first\nsecond\nthird\n', '@@\n-second\n+TWO\n@@\n-first\n+ONE'),
		'note_patch_order',
	);
	assertPatchError(
		() => applyBodyPatch('first\nsecond\nthird\n', '@@\n first\n-second\n+TWO\n@@\n second\n-third\n+THREE'),
		'note_patch_order',
	);
});
