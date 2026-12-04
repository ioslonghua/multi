'use strict';

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');


class StateStore {
  constructor(filename, options) {
    const opt = options || {};
    this.filename = filename;

    this.historyLimit = Math.max(1, Number(opt.historyLimit) || 5);
    this.historyIntervalMs = opt.historyIntervalMs === 0 ? 0 : Math.max(1000, Number(opt.historyIntervalMs) || 5 * 60e3);

    this.now = typeof opt.now === 'function' ? opt.now : Date.now;
    this.lastHistoryAt = 0;

    this.lastPayload = '';

    fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    this.db = new Database(filename);
    try { fs.chmodSync(filename, 0o600); } catch (_) {}
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = FULL');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('busy_timeout = 5000');
    this.db.pragma('wal_autocheckpoint = 1000');
    const check = this.db.pragma('quick_check', { simple: true });
    if (check !== 'ok') throw new Error('SQLite quick_check failed: ' + check);

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS app_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        payload TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS state_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        payload TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS state_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_state_history_created ON state_history(created_at DESC, id DESC);
    `);
    this.current = this.db.prepare('SELECT payload FROM app_state WHERE id = 1');
    this.insertHistory = this.db.prepare('INSERT INTO state_history(payload, created_at) VALUES (?, ?)');
    this.upsert = this.db.prepare(`
      INSERT INTO app_state(id, payload, updated_at) VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at
    `);
    this.trimHistory = this.db.prepare(`
      DELETE FROM state_history WHERE id NOT IN (
        SELECT id FROM state_history ORDER BY id DESC LIMIT ?
      )
    `);
    this.setMeta = this.db.prepare(`
      INSERT INTO state_meta(key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `);
    this.commit = this.db.transaction((payload, now, recordHistory) => {
      const old = this.current.get();
      if (recordHistory && old) this.insertHistory.run(old.payload, now);
      this.upsert.run(payload, now);
      this.setMeta.run('storage_version', '1');
      this.trimHistory.run(this.historyLimit);
    });
  }

  load(defaultValue) {
    const row = this.current.get();
    if (row) {
      const value = JSON.parse(row.payload);
      this.lastPayload = row.payload;
      return value;
    }
    const value = defaultValue;
    const payload = JSON.stringify(value);
    JSON.parse(payload);
    const now = this.now();
    this.commit(payload, now, false);

    this.lastPayload = payload;
    try { fs.chmodSync(this.filename, 0o600); } catch (_) {}
    return value;
  }

  save(value) {
    const payload = JSON.stringify(value);
    JSON.parse(payload);
    const now = this.now();
    if (payload === this.lastPayload) return false;
    const recordHistory = !this.lastHistoryAt || now - this.lastHistoryAt >= this.historyIntervalMs;
    this.commit(payload, now, recordHistory);
    if (recordHistory) this.lastHistoryAt = now;
    this.lastPayload = payload;
    try { fs.chmodSync(this.filename, 0o600); } catch (_) {}

    return true;
  }


  history() {
    return this.db.prepare('SELECT payload FROM state_history ORDER BY id DESC LIMIT ?')
      .all(this.historyLimit).map((row) => JSON.parse(row.payload));
  }

  checkpoint() {
    if (!this.db || !this.db.open) return;
    this.db.pragma('wal_checkpoint(PASSIVE)');
  }

  info() {
    return {
      engine: 'sqlite',
      path: this.filename,
      journalMode: this.db.pragma('journal_mode', { simple: true }),
      synchronous: this.db.pragma('synchronous', { simple: true }),
      historyLimit: this.historyLimit,

    };
  }

  close(value) {
    if (!this.db || !this.db.open) return;
    if (value !== undefined) this.save(value);
    this.db.pragma('wal_checkpoint(TRUNCATE)');
    this.db.close();
  }
}

module.exports = { StateStore };
