// Next.js route modules may only export route handlers and segment config.
// The implementation lives in handler.ts so unit tests can import
// `handleDownloadJobRequest` without polluting the route type surface.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export { GET, DELETE } from './handler';
