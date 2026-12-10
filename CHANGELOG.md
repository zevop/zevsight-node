# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `flushOnSignals(logger)` and `flushTransport(logger)` in
  `@zevsight/node/pino`: send the transport's last lines when the process is
  stopped by `SIGTERM`/`SIGINT`, including when NestJS's
  `enableShutdownHooks` re-raises the signal after its hooks

### Fixed

- `handleExit` no longer closes the client as soon as `SIGTERM` arrives when
  the app handles the signal itself: it sends what it holds and keeps
  sending lines logged during a graceful drain, then sends the rest when the
  signal is re-raised
- `handleExit` now runs before `process.once` signal handlers, so it no
  longer re-raises the signal while one of them is still shutting the app
  down
- The pino transport lost its last batch when the process was killed by a
  signal (nothing was sent from a NestJS app stopped with `SIGTERM`)

### Documentation

- `ZEVSIGHT_REGION` and `ZEVSIGHT_ENDPOINT` apply to the pino transport too
- Resource attributes are searchable as `resource.<key>:`

## [0.1.0] - 2026-11-25

### Added

- `ZevSight` client: batched, gzipped delivery to the ingest API with
  client-side UUIDv7 ids and per-batch Idempotency-Key (exactly-once storage
  across retries)
- Retries with jittered exponential backoff; honours `Retry-After`; splits a
  batch on 413; bounded buffer that drops the oldest lines and reports it
- `onError` for refused lines, failed batches and dropped lines; `onQuota`
- Flush on `beforeExit`, `SIGTERM` and `SIGINT`, and `close()` with a deadline
- pino transport at `@zevsight/node/pino`
- `heartbeat()` and `withHeartbeat()` for cron jobs and workers
- ESM + CJS builds with TypeScript types
