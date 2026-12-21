// Must be the very first import so process.env is populated (including DATABASE_URL -> DATABASE_*
// derivation and Vercel read-only-fs defaults) before AppModule or any @Processor evaluates.
import './config/load-env';
import type { IncomingMessage, ServerResponse } from 'http';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { NestFactory } from '@nestjs/core';
import { ExpressAdapter } from '@nestjs/platform-express';
import { ConfigService } from '@nestjs/config';
import { SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { applyLogLevelFromEnv, createLogger } from './common/services/logger.service';
import { configureApp } from './configure-app';
import { applyGlobalValidation } from './config/app-validation';
import { validateEnv } from './config/env.validation';
import { resolveStorageRoot } from './config/storage-root';
import {
  assertNoDefaultSecretsInProduction,
  isSwaggerEnabled,
} from './config/bootstrap-security';
import {
  createSwaggerConfig,
  documentErrorResponses,
  dropUnexpressibleOperations,
  exemptPublicOperations,
} from './config/swagger.config';
import { BullBoardAuthMiddleware } from './common/security/bull-board-auth.middleware';
import { AuthService } from './modules/auth/auth.service';
import { AuditService } from './modules/audit/audit.service';

const logger = createLogger('Serverless');

let cachedHandlerPromise: Promise<Express> | null = null;

async function createServerlessApp(): Promise<Express> {
  applyLogLevelFromEnv();
  validateEnv(process.env);

  const nonBlank = (value?: string): string | undefined => (value?.trim() ? value : undefined);
  assertNoDefaultSecretsInProduction({
    nodeEnv: process.env.NODE_ENV,
    databaseType: process.env.DATABASE_TYPE,
    databasePassword: process.env.DATABASE_PASSWORD,
    postgresBuiltIn: process.env.POSTGRES_BUILTIN,
    databaseHost: process.env.DATABASE_HOST,
    mainDatabaseType: process.env.MAIN_DATABASE_TYPE,
    mainDatabaseHost: process.env.MAIN_DATABASE_HOST,
    mainDatabasePassword: process.env.MAIN_DATABASE_PASSWORD,
    storageType: process.env.STORAGE_TYPE,
    minioBuiltIn: process.env.MINIO_BUILTIN,
    s3Endpoint: process.env.S3_ENDPOINT,
    s3AccessKey: nonBlank(process.env.S3_ACCESS_KEY_ID) || nonBlank(process.env.S3_ACCESS_KEY),
    s3SecretKey: nonBlank(process.env.S3_SECRET_ACCESS_KEY) || nonBlank(process.env.S3_SECRET_KEY),
    apiMasterKey: process.env.API_MASTER_KEY,
    allowDevApiKey: process.env.ALLOW_DEV_API_KEY,
    redisPassword: process.env.REDIS_PASSWORD,
    metricsToken: process.env.METRICS_TOKEN,
    sessionProxySecret: process.env.SESSION_PROXY_SECRET,
    apiKeyPepper: process.env.API_KEY_PEPPER,
  });

  process.env.STORAGE_LOCAL_PATH = resolveStorageRoot({
    configured: process.env.STORAGE_LOCAL_PATH,
    logger,
  });

  const expressApp = express();
  // Vercel terminates TLS and overwrites X-Forwarded-For from its edge.
  expressApp.set('trust proxy', 1);

  const adapter = new ExpressAdapter(expressApp);
  const app = await NestFactory.create(AppModule, adapter, {
    bodyParser: false,
    logger: createLogger('Nest'),
  });

  configureApp(app);
  applyGlobalValidation(app);

  if (isSwaggerEnabled(process.env.ENABLE_SWAGGER, process.env.NODE_ENV)) {
    const config = createSwaggerConfig();
    const document = SwaggerModule.createDocument(app, config);
    dropUnexpressibleOperations(document);
    exemptPublicOperations(document);
    documentErrorResponses(document);
    SwaggerModule.setup('api/docs', app, document);
  }

  if (process.env.QUEUE_ENABLED === 'true') {
    const bullBoardAuth = new BullBoardAuthMiddleware(
      app.get(AuthService),
      app.get(ConfigService),
      app.get(AuditService),
    );
    app.use('/api/admin/queues', (req: Request, res: Response, next: NextFunction) => {
      void bullBoardAuth.use(req, res, next);
    });
  }

  await app.init();
  logger.log('OpenWA serverless application initialized');
  return expressApp;
}

function getApp(): Promise<Express> {
  if (!cachedHandlerPromise) {
    cachedHandlerPromise = createServerlessApp().catch(err => {
      // Clear cached rejection so subsequent invocations retry initialization cleanly.
      cachedHandlerPromise = null;
      throw err;
    });
  }
  return cachedHandlerPromise;
}

/**
 * Vercel / Node HTTP serverless handler wrapping the full OpenWA NestJS application.
 */
export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    const expressApp = await getApp();
    expressApp(req, res);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error(`Serverless initialization failed: ${message}`);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          statusCode: 500,
          error: 'Internal Server Error',
          message: 'OpenWA failed to initialize. Check server logs and environment variables.',
        }),
      );
    }
  }
}
