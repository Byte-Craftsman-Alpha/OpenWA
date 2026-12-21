import type { IncomingMessage, ServerResponse } from 'http';

/**
 * Vercel Function entrypoint forwarding all requests to the pre-compiled NestJS app (`dist/serverless.js`).
 * Compiling with `nest build` preserves TypeScript `emitDecoratorMetadata` required by NestJS DI.
 */
export const config = {
  api: {
    bodyParser: false,
  },
};

// eslint-disable-next-line @typescript-eslint/no-require-imports
const handler = require('../dist/serverless').default as (
  req: IncomingMessage,
  res: ServerResponse,
) => Promise<void>;

export default async function vercelHandler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  await handler(req, res);
}
