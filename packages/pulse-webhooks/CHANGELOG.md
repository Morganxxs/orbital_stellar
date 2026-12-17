# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- `orbital-dlq` reads a real dead-letter queue: `--database-url` (or `DATABASE_URL`) and `--table` point `list`, `dump` and `replay` at a `PostgresDeadLetterStore`, and `replay` marks the entry replayed after re-delivering it. Without a database URL it says on stderr that it is reading an empty in-memory store. `orbital-dlq list` works without the `dlq` prefix (still accepted), and `--help` no longer mentions a `RedisDeadLetterStore` that does not exist.
- The npm package now includes `migrations/` (`001_retry_queue.sql`, `002_dead_letter.sql`), the tables `PostgresRetryQueue` and `PostgresDeadLetterStore` need. The README shows how to apply them from `node_modules/@orbital-stellar/pulse-webhooks/migrations/`.

## [0.2.0] - 2026-09-23

### Added

- Initial CHANGELOG scaffold (#98).

### Changed

### Deprecated

### Removed

### Fixed

### Security
