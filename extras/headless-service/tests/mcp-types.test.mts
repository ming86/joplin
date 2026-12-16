import { createMcpSession } from '../mcp.mjs';
import { ServiceError, type AccountService, type StorageSummary } from '../index.mjs';
declare const service: AccountService;
const session = createMcpSession(service, { allowWrites: false, semanticEnabled: false, maxConcurrent: 4 });
void session.handle({ jsonrpc: '2.0', id: 1, method: 'ping' });
session.close();
createMcpSession(service, { allowWrites: true, allowAttachmentWrites: false });
const storage: Promise<StorageSummary> = service.storageSummary();
void storage;
void service.trashNote({ id: 'a'.repeat(32) });
void service.trashNotebook({ id: 'c'.repeat(32), recursive: true });
const error = new ServiceError('notebook_not_empty', false, 'Not empty', { details: { active_notes: 1, active_sub_notebooks: 0 } });
void error.details?.active_notes;
// @ts-expect-error Explicit boolean only.
createMcpSession(service, { allowWrites: 'yes' });
// @ts-expect-error Explicit boolean only.
createMcpSession(service, { allowAttachmentWrites: 'no' });
