/** Normalize the authenticated profile email without inventing an identity. */
function profileEmail(status) {
	return typeof status?.accountEmail === 'string' && status.accountEmail.trim() ? status.accountEmail : null;
}

/** Remove only MCP-level identity fields from a known account record. */
function stripIdentityFields(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
	if (!Object.hasOwn(value, 'accountId') && !Object.hasOwn(value, 'accountEmail')) return value;
	const { accountId: _accountId, accountEmail: _accountEmail, ...record } = value;
	return record;
}

/** Project a known result collection without traversing note or revision metadata. */
function stripIdentityRows(value, key) {
	if (!Array.isArray(value[key])) return value;
	const rows = value[key];
	if (!rows.some(row => row && typeof row === 'object' && !Array.isArray(row)
		&& (Object.hasOwn(row, 'accountId') || Object.hasOwn(row, 'accountEmail')))) return value;
	return { ...value, [key]: rows.map(stripIdentityFields) };
}

/**
 * Present result identities at the MCP boundary without an auxiliary backend lookup.
 * `get_status` keeps the bound account id and exposes a normalized email. Other tools
 * omit identity fields from their result root and known row collections only.
 */
export function createAccountResultPresenter() {
	return function present(toolName, value) {
		if (!value || typeof value !== 'object' || Array.isArray(value) || Object.hasOwn(value, 'error')) return value;
		if (toolName === 'get_status') return { ...value, accountEmail: profileEmail(value) };

		let result = stripIdentityFields(value);
		for (const key of ['items', 'attachments']) result = stripIdentityRows(result, key);
		return result;
	};
}
