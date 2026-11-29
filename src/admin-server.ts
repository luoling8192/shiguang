import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { z } from 'zod';
import type { DigestService, RecoverArticlesOptions } from './application/digest-service.js';
import { ApplicationError, errorCode, errorStatus } from './errors.js';
import type { Logger } from './logger.js';
import { renderTelegramMessage, renderTelegraphPage } from './presentation.js';
import type { ReaderApi } from './reader-api/router.js';
import type { FeedbackCounts } from './recommendations/store.js';

const MAX_ADMIN_BODY_BYTES = 64_000;
const recoverRequestSchema = z.object({
  storyIds: z.array(z.number().int().positive().safe()).max(200).optional(),
  limit: z.number().int().positive().max(200).optional(),
  failureCodes: z.array(z.string().trim().min(1)).max(50).optional(),
  includePermanent: z.boolean().optional(),
});

interface AdminServerOptions {
  adminToken: string;
  service: DigestService;
  logger: Logger;
  startedAt?: string;
  stopping?: () => boolean;
  readingStatus?: () => unknown;
  firecrawlStatus?: () => unknown;
  channelFeedbackEnabled?: boolean;
  channelFeedbackCounts?: (storyId: number) => FeedbackCounts;
  bindChannelPreview?: (storyId: number, messageId: number) => void;
  sendReadingPreview?: () => Promise<void>;
  readerApi?: ReaderApi;
}

export function createAdminServer(options: AdminServerOptions): Server {
  const startedAt = options.startedAt ?? new Date().toISOString();

  return createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (url.pathname === '/healthz') {
      const stopping = options.stopping?.() ?? false;
      respondJson(response, stopping ? 503 : 200, { status: stopping ? 'stopping' : 'ok' });
      return;
    }

    if (options.readerApi && (await options.readerApi.handle(request, response, url))) return;

    if (!authorized(request, options.adminToken)) {
      respondJson(response, 401, { error: 'Unauthorized' });
      return;
    }

    try {
      const previewBinding = url.pathname.match(
        /^\/admin\/channel-feedback\/preview\/([^/]+)\/([^/]+)$/,
      );
      if (previewBinding && request.method === 'POST' && options.bindChannelPreview) {
        const storyId = Number(previewBinding[1]);
        const messageId = Number(previewBinding[2]);
        if (
          !/^[1-9]\d*$/.test(previewBinding[1] ?? '') ||
          !/^[1-9]\d*$/.test(previewBinding[2] ?? '') ||
          !Number.isSafeInteger(storyId) ||
          !Number.isSafeInteger(messageId)
        ) {
          respondJson(response, 400, { error: 'invalid_preview_binding' });
          return;
        }
        options.bindChannelPreview(storyId, messageId);
        respondJson(response, 200, { bound: true, storyId, messageId });
        return;
      }
      if (
        url.pathname === '/admin/reading/send' &&
        request.method === 'POST' &&
        options.sendReadingPreview
      ) {
        await options.sendReadingPreview();
        respondJson(response, 200, { sent: true });
        return;
      }
      if (url.pathname === '/admin/reading' && request.method === 'GET') {
        respondJson(response, 200, options.readingStatus?.() ?? { enabled: false });
        return;
      }
      await routeAdminRequest(
        request,
        response,
        url,
        options.service,
        startedAt,
        options.logger,
        options.channelFeedbackEnabled === true,
        options.channelFeedbackCounts,
        options.firecrawlStatus,
      );
    } catch (error) {
      const code = errorCode(error);
      options.logger.error('admin_failed', { code });
      respondJson(response, errorStatus(error), { error: code });
    }
  });
}

async function routeAdminRequest(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  service: DigestService,
  startedAt: string,
  logger: Logger,
  channelFeedbackEnabled: boolean,
  channelFeedbackCounts: ((storyId: number) => FeedbackCounts) | undefined,
  firecrawlStatus: (() => unknown) | undefined,
): Promise<void> {
  if (url.pathname === '/admin/status' && request.method === 'GET') {
    respondJson(response, 200, {
      startedAt,
      autoPublish: service.automaticPublishingEnabled(),
      busy: service.isRunning,
      currentWork: service.currentWork(),
      lastCycle: service.lastCycle(),
      ...(firecrawlStatus ? { firecrawlKeys: firecrawlStatus() } : {}),
      publications: service.publications().map((publication) => ({
        id: publication.id,
        state: publication.state,
        title: publication.draft.summary.title,
        page: publication.page,
        messageId: publication.messageId,
        commentsSampled: publication.draft.comments.length,
        commentCount: publication.draft.commentCount,
        updates: publication.updates,
        articleSource: publication.draft.article.source,
        articleCharacters: publication.draft.article.text.length,
        articleFailureCode: publication.draft.article.failureCode ?? null,
      })),
      articleRecoveries: service.articleRecoveries(),
      failures: service.failures().map((failure) => ({
        id: failure.id,
        attempts: failure.attempts,
        next_retry: failure.nextRetry,
        code: failure.code,
      })),
    });
    return;
  }

  if (request.method !== 'POST') {
    respondJson(response, 404, { error: 'Not found' });
    return;
  }

  if (url.pathname === '/admin/enable') {
    service.setAutomaticPublishing(true);
    respondJson(response, 200, { autoPublish: true });
    return;
  }
  if (url.pathname === '/admin/pause') {
    service.setAutomaticPublishing(false);
    respondJson(response, 200, { autoPublish: false });
    return;
  }
  if (url.pathname === '/admin/run') {
    if (service.isRunning) {
      respondJson(response, 409, { error: 'worker_busy' });
      return;
    }
    void service.runCycle().catch((error) => {
      logger.error('cycle_failed', { code: errorCode(error) });
    });
    respondJson(response, 202, { accepted: true });
    return;
  }
  if (url.pathname === '/admin/recover') {
    if (service.isRunning) {
      respondJson(response, 409, { error: 'worker_busy' });
      return;
    }
    const recoverOptions = await parseRecoverRequest(request, url);
    const storyIds = service.previewRecoveryTargets(recoverOptions);
    if (storyIds.length === 0) {
      respondJson(response, 200, { accepted: false, queued: 0, storyIds: [] });
      return;
    }
    void service.recoverUnavailableArticles(recoverOptions).catch((error) => {
      logger.error('manual_recovery_failed', { code: errorCode(error) });
    });
    respondJson(response, 202, { accepted: true, queued: storyIds.length, storyIds });
    return;
  }

  const match = url.pathname.match(/^\/admin\/(preview|publish|recover)\/(\d+)$/);
  if (!match) {
    respondJson(response, 404, { error: 'Not found' });
    return;
  }

  const id = Number(match[2]);
  if (!Number.isSafeInteger(id) || id <= 0) {
    respondJson(response, 400, { error: 'invalid_story_id' });
    return;
  }

  if (match[1] === 'recover') {
    const outcome = await service.recoverArticle(id);
    respondJson(response, 200, outcome);
    return;
  }

  if (match[1] === 'preview') {
    const draft = await service.preview(id, url.searchParams.get('regenerate') === 'true');
    respondJson(response, 200, {
      draft,
      content: renderTelegraphPage(draft),
      message: renderTelegramMessage(
        draft,
        'https://telegra.ph/preview',
        channelFeedbackEnabled,
        channelFeedbackCounts?.(id),
      ),
    });
    return;
  }

  const publication = await service.publish(id);
  respondJson(response, 200, {
    id,
    state: publication.state,
    page: publication.page,
    messageId: publication.messageId,
  });
}

async function parseRecoverRequest(
  request: IncomingMessage,
  url: URL,
): Promise<RecoverArticlesOptions> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    size += buffer.length;
    if (size > MAX_ADMIN_BODY_BYTES) {
      throw new ApplicationError('invalid_request', 400, 'Request body too large');
    }
    chunks.push(buffer);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  let parsedBody: z.infer<typeof recoverRequestSchema> = {};
  if (raw) {
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      throw new ApplicationError('invalid_request', 400, 'Invalid JSON body');
    }
    const result = recoverRequestSchema.safeParse(json);
    if (!result.success) {
      throw new ApplicationError('invalid_request', 400, 'Invalid recovery parameters');
    }
    parsedBody = result.data;
  }

  const options: RecoverArticlesOptions = {};
  if (parsedBody.storyIds) options.storyIds = parsedBody.storyIds;
  if (parsedBody.limit !== undefined) options.limit = parsedBody.limit;
  else if (url.searchParams.has('limit')) {
    const limit = Number(url.searchParams.get('limit'));
    if (!Number.isSafeInteger(limit) || limit <= 0 || limit > 200) {
      throw new ApplicationError('invalid_request', 400, 'Invalid limit parameter');
    }
    options.limit = limit;
  }
  if (parsedBody.failureCodes) options.failureCodes = parsedBody.failureCodes;
  else if (url.searchParams.has('code')) {
    const codes = url.searchParams
      .getAll('code')
      .map((value) => value.trim())
      .filter(Boolean);
    if (codes.length > 0) options.failureCodes = codes;
  }
  if (parsedBody.includePermanent !== undefined) {
    options.includePermanent = parsedBody.includePermanent;
  } else if (url.searchParams.get('includePermanent') === 'true') {
    options.includePermanent = true;
  }
  return options;
}

function authorized(request: IncomingMessage, adminToken: string): boolean {
  const supplied = Buffer.from(request.headers.authorization ?? '');
  const expected = Buffer.from(`Bearer ${adminToken}`);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

function respondJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  response.end(JSON.stringify(body));
}
