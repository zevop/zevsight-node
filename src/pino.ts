import { BroadcastChannel } from 'node:worker_threads';
import build from 'pino-abstract-transport';
import { ZevSight } from './client';
import { fromPinoLevel, parseSeverity } from './levels';
import type { LogInput, ZevSightOptions } from './types';

/**
 * Options for the pino transport. Everything in ZevSightOptions except the
 * callbacks, which cannot cross into pino's transport worker thread.
 */
export interface PinoTransportOptions
  extends Omit<ZevSightOptions, 'onError' | 'onQuota' | 'fetch' | 'handleExit'> {
  /** pino's messageKey, if you changed it. Default "msg". */
  messageKey?: string;
  /** pino's errorKey, if you changed it. Default "err". */
  errorKey?: string;
}

/** Keys pino writes itself. They are mapped to dedicated fields, never to attrs. */
const PINO_KEYS = new Set(['level', 'time', 'v', 'hostname', 'pid']);
/** Objects flattened one level into attrs (`req.method`, `res.statusCode`). */
const FLATTEN = new Set(['req', 'res']);

/**
 * One pino line to one ZevSight log line.
 *
 * - `level` (number or name) → severity
 * - `time` → ts; `msg` → message (or the error's message when there is none)
 * - `err` → fields.err with type, message, stack and anything else on it
 * - `hostname`, `pid` → resource (`host.name`, `process.pid`)
 * - `req`, `res` → flattened into attrs (`req.method`, `res.statusCode`),
 *   anything nested deeper (headers) into fields
 * - `trace_id`/`span_id` (or camelCase) → the event's trace and span ids
 * - any other flat value (`context`, `responseTime`) → attrs; objects and
 *   arrays → fields
 */
export function mapPinoLine(
  obj: Record<string, unknown>,
  opts: { messageKey?: string; errorKey?: string } = {},
): LogInput {
  const messageKey = opts.messageKey ?? 'msg';
  const errorKey = opts.errorKey ?? 'err';
  const attrs: Record<string, unknown> = {};
  const fields: Record<string, unknown> = {};
  const resource: Record<string, unknown> = {};
  const out: LogInput = { message: '' };

  if (typeof obj.level === 'number') {
    const sev = fromPinoLevel(obj.level);
    if (sev) out.severity = sev;
  } else if (typeof obj.level === 'string') {
    const sev = parseSeverity(obj.level);
    if (sev) out.severity = sev;
    else attrs.level = obj.level;
  }
  if (typeof obj.time === 'number' || typeof obj.time === 'string') out.ts = obj.time;
  if (obj.hostname !== undefined) resource['host.name'] = obj.hostname;
  if (obj.pid !== undefined) resource['process.pid'] = obj.pid;

  for (const [key, value] of Object.entries(obj)) {
    if (PINO_KEYS.has(key) || value === undefined) continue;
    if (key === messageKey) {
      out.message = typeof value === 'string' ? value : safeJson(value);
      continue;
    }
    if (key === errorKey && value && typeof value === 'object') {
      fields.err = value;
      continue;
    }
    if (key === 'trace_id' || key === 'traceId') {
      out.traceId = String(value);
      continue;
    }
    if (key === 'span_id' || key === 'spanId') {
      out.spanId = String(value);
      continue;
    }
    if (FLATTEN.has(key) && value && typeof value === 'object' && !Array.isArray(value)) {
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (v === undefined || v === null) continue;
        if (typeof v === 'object') {
          const nested = (fields[key] ??= {}) as Record<string, unknown>;
          nested[k] = v;
        } else attrs[`${key}.${k}`] = v;
      }
      continue;
    }
    if (value === null || typeof value !== 'object') attrs[key] = value;
    else fields[key] = value;
  }

  if (!out.message && fields.err && typeof (fields.err as { message?: unknown }).message === 'string') {
    out.message = (fields.err as { message: string }).message;
  }
  if (Object.keys(attrs).length) out.attrs = attrs;
  if (Object.keys(fields).length) out.fields = fields;
  if (Object.keys(resource).length) out.resource = resource;
  return out;
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}

/** The channel the transport's worker and `flushTransport` talk on. */
const CHANNEL = 'zevsight:pino:flush';
/** How long the worker waits for lines still in flight from the main thread. */
const QUIET_MS = 50;
const QUIET_CAP_MS = 1_000;

type FlushMessage =
  | { type: 'flush'; id: string }
  | { type: 'ack'; id: string; worker: string }
  | { type: 'done'; id: string; worker: string };

/**
 * The pino transport. Use it as a target:
 *
 *   { target: '@zevsight/node/pino', options: { apiKey: process.env.ZEVSIGHT_INGEST_KEY } }
 *
 * It runs in pino's worker thread, batches lines like the client does, and
 * flushes what it holds when pino closes the transport, and whenever
 * `flushTransport()` asks from the main thread.
 */
export default async function zevsightTransport(options: PinoTransportOptions = {}) {
  const { messageKey, errorKey, ...clientOptions } = options;
  // The worker never sees the process's signals. pino ends the stream on a
  // normal exit and `close` below flushes; a process killed by a signal
  // takes the worker with it, which is what flushTransport() is for.
  const client = new ZevSight({ ...clientOptions, handleExit: false });
  const worker = Math.random().toString(36).slice(2);
  let lastLineAt = 0;

  const channel = new BroadcastChannel(CHANNEL);
  channel.unref();
  channel.onmessage = (event: unknown) => {
    const msg = (event as { data?: FlushMessage }).data;
    if (!msg || msg.type !== 'flush') return;
    channel.postMessage({ type: 'ack', id: msg.id, worker } satisfies FlushMessage);
    void (async () => {
      // Lines the main thread handed over just before asking may still be
      // in the shared buffer: wait until the source goes quiet, briefly.
      const until = Date.now() + QUIET_CAP_MS;
      while (Date.now() - lastLineAt < QUIET_MS && Date.now() < until) await sleep(QUIET_MS / 2);
      await client.flush().catch(() => undefined);
      channel.postMessage({ type: 'done', id: msg.id, worker } satisfies FlushMessage);
    })();
  };

  return build(
    async (source: AsyncIterable<Record<string, unknown>>) => {
      for await (const obj of source) {
        lastLineAt = Date.now();
        client.log(mapPinoLine(obj, { messageKey, errorKey }));
      }
    },
    {
      async close() {
        channel.close();
        await client.close();
      },
    },
  );
}

/** What `flushTransport` needs from a pino logger. */
export interface FlushableLogger {
  flush(cb?: (err?: Error) => void): void;
}

/**
 * Sends every line logged so far through the ZevSight pino transport, and
 * resolves once it is delivered (or after `timeoutMs`). Call it last in
 * your shutdown, in the main thread:
 *
 *   // NestJS, root module
 *   async onApplicationShutdown() { await flushTransport(PinoLogger.root); }
 *
 * Needed because a process killed by a signal runs no exit hooks: NestJS's
 * enableShutdownHooks re-raises SIGTERM/SIGINT after its own hooks, so pino
 * never closes the transport and its last batch, often the shutdown and
 * crash lines, is lost. Resolves `true` when a transport confirmed it sent
 * everything, `false` on timeout or when no ZevSight transport is running.
 */
export async function flushTransport(
  logger?: FlushableLogger | null | Array<FlushableLogger | null | undefined>,
  opts: { timeoutMs?: number } = {},
): Promise<boolean> {
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const deadline = Date.now() + timeoutMs;
  const loggers = (Array.isArray(logger) ? logger : [logger]).filter((l): l is FlushableLogger => !!l);
  // 1. Hand pino's buffer to the transport worker.
  await Promise.all(loggers.map((l) => flushLogger(l, Math.min(timeoutMs, 2_000))));
  // 2. Ask every ZevSight transport worker to send what it holds.
  return askWorkers(Math.max(deadline - Date.now(), 0));
}

/**
 * Flushes the ZevSight transport when the process gets SIGTERM or SIGINT,
 * with the same rules as the client's `handleExit`: when the app handles
 * the signal itself it only flushes and keeps sending; when nobody else
 * does (or the app re-raises it, as NestJS's enableShutdownHooks does after
 * its hooks), it sends everything, then exits by the signal. Call once,
 * right after creating the logger. Returns a function that removes it.
 */
export function flushOnSignals(
  logger: FlushableLogger | Array<FlushableLogger | null | undefined>,
  opts: { timeoutMs?: number } = {},
): () => void {
  let exiting = false;
  const onSignal = (signal: NodeJS.Signals) => {
    if (process.listenerCount(signal) > 1) {
      void flushTransport(logger, opts);
      return;
    }
    if (exiting) return;
    exiting = true;
    void flushTransport(logger, opts).finally(() => {
      remove();
      if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
    });
  };
  const signals: NodeJS.Signals[] = ['SIGTERM', 'SIGINT'];
  // Prepended, so a process.once handler registered later is still counted.
  for (const s of signals) process.prependListener(s, onSignal);
  const remove = () => {
    for (const s of signals) process.off(s, onSignal);
  };
  return remove;
}

function flushLogger(logger: FlushableLogger, capMs: number): Promise<void> {
  return new Promise((resolve) => {
    const cap = setTimeout(resolve, capMs);
    cap.unref?.();
    try {
      logger.flush(() => {
        clearTimeout(cap);
        resolve();
      });
    } catch {
      clearTimeout(cap);
      resolve();
    }
  });
}

/** How long to wait for a first worker to answer before deciding there is none. */
const ACK_WAIT_MS = 250;
/** After the first answer, how long other workers get to answer too. */
const MORE_ACKS_MS = 25;

function askWorkers(timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const id = Math.random().toString(36).slice(2);
    const channel = new BroadcastChannel(CHANNEL);
    const acked = new Set<string>();
    const done = new Set<string>();
    let collecting = true;
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    const finish = (ok: boolean) => {
      for (const t of timers) clearTimeout(t);
      channel.close();
      resolve(ok);
    };
    const settle = () => {
      if (!collecting && acked.size > 0 && done.size >= acked.size) finish(true);
    };
    channel.onmessage = (event: unknown) => {
      const msg = (event as { data?: FlushMessage }).data;
      if (!msg || msg.id !== id) return;
      if (msg.type === 'ack') {
        if (acked.size === 0) timers.push(setTimeout(() => ((collecting = false), settle()), MORE_ACKS_MS));
        acked.add(msg.worker);
      } else if (msg.type === 'done') {
        done.add(msg.worker);
        settle();
      }
    };
    timers.push(setTimeout(() => acked.size === 0 && finish(false), Math.min(ACK_WAIT_MS, timeoutMs)));
    timers.push(setTimeout(() => finish(false), timeoutMs));
    channel.postMessage({ type: 'flush', id } satisfies FlushMessage);
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
