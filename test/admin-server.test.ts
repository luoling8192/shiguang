import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createAdminServer } from '../src/admin-server.js';
import { silentLogger } from '../src/logger.js';
import { readyPublication } from '../src/domain.js';
import { config, createHarness, draft } from './fixtures.js';

test('admin HTTP boundary exposes health while protecting operational data', async () => {
  const harness = createHarness({ getItem: async () => null });
  const server = createAdminServer({
    adminToken: config.ADMIN_TOKEN,
    service: harness.service,
    logger: silentLogger,
    startedAt: '2026-09-18T00:00:00.000Z',
  });

  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;

    const health = await fetch(`${base}/healthz`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: 'ok' });

    const unauthorized = await fetch(`${base}/admin/status`);
    assert.equal(unauthorized.status, 401);

    const headers = { authorization: `Bearer ${config.ADMIN_TOKEN}` };
    const status = await fetch(`${base}/admin/status`, { headers });
    assert.equal(status.status, 200);
    const body = (await status.json()) as {
      publications: unknown[];
      startedAt: string;
      currentWork: unknown;
    };
    assert.equal(body.startedAt, '2026-09-18T00:00:00.000Z');
    assert.deepEqual(body.publications, []);
    assert.equal(body.currentWork, null);

    const missing = await fetch(`${base}/admin/publish/999`, { method: 'POST', headers });
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), { error: 'story_not_found' });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    harness.cleanup();
  }
});

test('admin status separates missing article sources from publication failures without exposing text', async () => {
  const harness = createHarness();
  const server = createAdminServer({
    adminToken: config.ADMIN_TOKEN,
    service: harness.service,
    logger: silentLogger,
  });
  try {
    harness.repository.savePublication({
      ...readyPublication(
        { ...draft, article: { text: '', source: 'unavailable', readingMinutes: null } },
        harness.runtime.now(),
      ),
      state: 'published',
      page: { path: 'existing', url: 'https://telegra.ph/existing' },
      messageId: 42,
    });
    harness.repository.setSetting(
      `article_recovery:${draft.story.id}`,
      JSON.stringify({
        attempts: 2,
        lastAttempt: harness.runtime.now(),
        nextRetry: harness.runtime.now() + 600_000,
        article: null,
        lastError: 'article_recovery_unavailable',
      }),
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${address.port}/admin/status`, {
      headers: { authorization: `Bearer ${config.ADMIN_TOKEN}` },
    });
    const body = (await response.json()) as {
      publications: { articleSource: string; articleCharacters: number }[];
      articleRecoveries: unknown[];
      failures: unknown[];
    };
    assert.equal(body.publications[0]?.articleSource, 'unavailable');
    assert.equal(body.publications[0]?.articleCharacters, 0);
    assert.deepEqual(body.failures, []);
    assert.deepEqual(body.articleRecoveries, [
      {
        id: draft.story.id,
        attempts: 2,
        nextRetry: harness.runtime.now() + 600_000,
        code: 'article_recovery_unavailable',
        phase: 'source',
      },
    ]);
    assert.equal(JSON.stringify(body).includes('Article text'), false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    harness.cleanup();
  }
});

test('admin recover endpoints trigger batch and single-story recovery', async () => {
  const recoveredIds: number[] = [];
  const harness = createHarness({
    extractArticle: async (item) => {
      recoveredIds.push(item.id);
      return draft.article;
    },
    summarize: async (item, article, comments) => ({
      ...structuredClone(draft),
      story: item,
      article,
      comments,
    }),
    savePage: async (_draft, existing) => existing ?? { path: 'p', url: 'https://telegra.ph/p' },
    editMessage: async () => {},
  });
  const server = createAdminServer({
    adminToken: config.ADMIN_TOKEN,
    service: harness.service,
    logger: silentLogger,
  });

  try {
    const saveUnavailable = (id: number, code: string) => {
      harness.repository.savePublication({
        ...readyPublication(
          {
            ...structuredClone(draft),
            story: { ...draft.story, id },
            article: { text: '', source: 'unavailable', readingMinutes: null, failureCode: code },
          },
          harness.runtime.now(),
        ),
        state: 'published',
        publishedAt: harness.runtime.now(),
        page: { path: `p-${id}`, url: `https://telegra.ph/p-${id}` },
        messageId: id + 100,
      });
      harness.repository.setSetting(
        `article_recovery:${id}`,
        JSON.stringify({
          attempts: 12,
          lastAttempt: harness.runtime.now(),
          nextRetry: harness.runtime.now() + 3_600_000,
          article: null,
          lastError: code,
        }),
      );
    };
    saveUnavailable(101, 'firecrawl_http_402');
    saveUnavailable(102, 'firecrawl_http_403');
    saveUnavailable(103, 'firecrawl_http_402');

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const headers = {
      authorization: `Bearer ${config.ADMIN_TOKEN}`,
      'content-type': 'application/json',
    };

    // Single-story recovery
    const single = await fetch(`${base}/admin/recover/101`, { method: 'POST', headers });
    assert.equal(single.status, 200);
    assert.deepEqual(await single.json(), { id: 101, status: 'updated' });
    assert.equal(harness.repository.getPublication(101)?.draft.article.source, 'article');

    // Batch recovery skips permanent 403 by default and recovers remaining 402
    const batch = await fetch(`${base}/admin/recover`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ failureCodes: ['firecrawl_http_402'] }),
    });
    assert.equal(batch.status, 202);
    assert.deepEqual(await batch.json(), { accepted: true, queued: 1, storyIds: [103] });

    // Wait for async recovery to complete
    for (let i = 0; i < 50 && harness.service.isRunning; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(harness.repository.getPublication(103)?.draft.article.source, 'article');
    assert.equal(harness.repository.getPublication(102)?.draft.article.source, 'unavailable');
    assert.deepEqual(recoveredIds, [101, 103]);

    // Missing story returns 404
    const missing = await fetch(`${base}/admin/recover/999`, { method: 'POST', headers });
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), { error: 'story_not_found' });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    harness.cleanup();
  }
});
