import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { errorCode } from '../errors.js';
import type { Logger } from '../logger.js';
import {
  type ReadingService,
  type ReadingTransport,
  type ReadingUpdate,
  readingUpdateSchema,
} from './service.js';
import type { ReadingStore } from './store.js';

const maxPendingReadingUpdates = 25;

export class ReadingPoller {
  private abort = new AbortController();
  private running: Promise<void> | null = null;
  private lastPollAt: string | null = null;
  private normalTail: Promise<void> = Promise.resolve();
  private readonly pending = new Set<Promise<void>>();
  private feedbackSync: Promise<void> | null = null;
  private scheduledDelivery: Promise<void> | null = null;

  constructor(
    private readonly store: ReadingStore,
    private readonly transport: ReadingTransport,
    private readonly service: Pick<
      ReadingService,
      | 'accepts'
      | 'isImmediate'
      | 'handle'
      | 'reportFailure'
      | 'syncFeedback'
      | 'initializeCommands'
      | 'sendDueRecommendations'
    >,
    private readonly logger: Logger,
  ) {}

  start(): void {
    if (this.running) return;
    this.running = this.run();
  }

  async stop(): Promise<void> {
    this.abort.abort();
    await this.running;
    await this.normalTail;
    await this.feedbackSync;
    await this.scheduledDelivery;
  }

  status() {
    return {
      enabled: true,
      polling: this.running !== null && !this.abort.signal.aborted,
      lastPollAt: this.lastPollAt,
    };
  }

  async pollOnce(signal?: AbortSignal): Promise<void> {
    await this.poll(signal);
    await this.normalTail;
    await this.feedbackSync;
    await this.scheduledDelivery;
  }

  private async poll(signal?: AbortSignal): Promise<void> {
    this.deliverScheduled();
    this.synchronizeFeedback();
    // A saturated normal queue pauses fetching until one operation finishes.
    while (this.pending.size >= maxPendingReadingUpdates) {
      if (signal?.aborted) return;
      await Promise.race(this.pending);
    }
    if (signal?.aborted) return;
    const limit = maxPendingReadingUpdates - this.pending.size;
    const raw = await this.transport.call(
      'getUpdates',
      {
        offset: this.store.offset,
        timeout: 20,
        limit,
        allowed_updates: ['message', 'callback_query'],
      },
      signal,
    );
    const updates = z
      .array(z.object({ update_id: z.number().int() }).passthrough())
      .max(limit)
      .parse(raw);
    this.lastPollAt = new Date().toISOString();
    for (const rawUpdate of updates) {
      if (signal?.aborted) return;
      if (rawUpdate.update_id < this.store.offset) continue;
      // Claim before effects: an interrupted send must not be replayed after restart.
      this.store.offset = rawUpdate.update_id + 1;
      const parsed = readingUpdateSchema.safeParse(rawUpdate);
      if (!parsed.success || !this.service.accepts(parsed.data)) continue;
      if (this.service.isImmediate(parsed.data)) await this.handle(parsed.data);
      else this.enqueue(parsed.data);
    }
  }

  private enqueue(update: ReadingUpdate): void {
    const operation = this.normalTail.then(() => this.handle(update));
    this.normalTail = operation;
    this.pending.add(operation);
    void operation.then(
      () => {
        this.pending.delete(operation);
      },
      () => {
        this.pending.delete(operation);
      },
    );
  }

  private async handle(update: ReadingUpdate): Promise<void> {
    try {
      await this.service.handle(update);
    } catch (error) {
      this.logger.error('reading_update_failed', {
        updateId: update.update_id,
        code: errorCode(error),
      });
      try {
        await this.service.reportFailure(update);
      } catch (notificationError) {
        this.logger.warn('reading_error_notification_failed', {
          code: errorCode(notificationError),
        });
      }
    }
    this.synchronizeFeedback();
  }

  private deliverScheduled(): void {
    if (this.scheduledDelivery || this.abort.signal.aborted) return;
    this.scheduledDelivery = this.service.sendDueRecommendations().then(
      () => {
        this.scheduledDelivery = null;
      },
      (error) => {
        this.scheduledDelivery = null;
        this.logger.warn('reading_scheduled_delivery_failed', { code: errorCode(error) });
      },
    );
  }

  private synchronizeFeedback(): void {
    if (this.feedbackSync || this.abort.signal.aborted) return;
    this.feedbackSync = this.service.syncFeedback(this.abort.signal).then(
      () => {
        this.feedbackSync = null;
      },
      (error) => {
        this.feedbackSync = null;
        if (!this.abort.signal.aborted)
          this.logger.warn('reading_feedback_sync_failed', { code: errorCode(error) });
      },
    );
  }

  private async run(): Promise<void> {
    this.logger.info('reading_bot_started');
    let commandsInitialized = false;
    while (!this.abort.signal.aborted) {
      try {
        if (!commandsInitialized) {
          try {
            await this.service.initializeCommands();
            commandsInitialized = true;
          } catch (error) {
            this.logger.warn('reading_command_menu_failed', { code: errorCode(error) });
          }
        }
        await this.poll(this.abort.signal);
      } catch (error) {
        if (this.abort.signal.aborted) break;
        this.logger.warn('reading_poll_failed', { code: errorCode(error) });
        try {
          await delay(5000, undefined, { signal: this.abort.signal });
        } catch {
          break;
        }
      }
    }
  }
}
