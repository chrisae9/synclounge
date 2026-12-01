import {
  closeSync, existsSync, fchmodSync, mkdirSync, openSync, readFileSync, renameSync,
  statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';

import { isSyncPreset } from './validation';

const TTL_MS = 24 * 60 * 60 * 1000;
const RECOVERY_MS = 60000;
const MAX_ROOMS = 2048;
const IDENTITY = /^[a-f0-9-]{36}$/;

// This file contains a signing secret. It must live on private, durable, single-writer storage.
export const createHostPersistence = (filePath, now = Date.now) => {
  if (!filePath) return null;
  const assertPrivateParent = () => {
    const parent = path.dirname(filePath);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    const info = statSync(parent);
    // eslint-disable-next-line no-bitwise
    if ((info.mode & 0o022) !== 0 || (process.getuid && info.uid !== process.getuid())) {
      throw new Error('Room state parent must be owned by the process user and not writable by group or others');
    }
  };
  assertPrivateParent();
  let secret = randomBytes(32).toString('hex');
  let entries = [];
  if (existsSync(filePath)) {
    if (statSync(filePath).size > 4 * 1024 * 1024) throw new Error('Room state file is too large');
    const saved = JSON.parse(readFileSync(filePath, 'utf8'));
    if (saved?.version !== 1 || !/^[a-f0-9]{64}$/.test(saved.secret)
      || !Array.isArray(saved.rooms)) throw new Error('Invalid room state file');
    secret = saved.secret;
    entries = saved.rooms.filter((entry) => {
      if (!Array.isArray(entry) || entry.length !== 2) return false;
      const [roomId, record] = entry;
      return typeof roomId === 'string' && roomId.length > 0 && roomId.length <= 256
        && record && typeof record === 'object' && !Array.isArray(record)
        && typeof record.identity === 'string' && IDENTITY.test(record.identity)
        && ['expectsPlayback', 'isPartyPausingEnabled', 'isAutoHostEnabled']
          .every((key) => typeof record[key] === 'boolean')
        && Number.isFinite(record.updatedAt) && record.updatedAt > now() - TTL_MS
        && record.updatedAt <= now() + 60000
        && (record.recoveryUntil == null || (Number.isFinite(record.recoveryUntil)
          && record.recoveryUntil > now()));
    }).slice(-MAX_ROOMS).map(([roomId, record]) => [roomId, {
      ...record,
      syncPreset: isSyncPreset(record.syncPreset)
        ? record.syncPreset : 'balanced',
    }]);
  }
  const records = new Map(entries);
  const recovery = new Map(entries.map(([roomId, record]) => (
    [roomId, { record, deadline: Math.min(now() + RECOVERY_MS, record.recoveryUntil ?? Infinity) }]
  )));
  let shuttingDown = false;
  let dirty = false;
  const persist = (strict = false) => {
    if (shuttingDown) return;
    for (const [roomId, record] of records) {
      if (record.updatedAt <= now() - TTL_MS) records.delete(roomId);
    }
    while (records.size > MAX_ROOMS) records.delete(records.keys().next().value);
    const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    let descriptor;
    let createdTemporary = false;
    try {
      assertPrivateParent();
      descriptor = openSync(temporary, 'wx', 0o600);
      createdTemporary = true;
      fchmodSync(descriptor, 0o600);
      writeFileSync(descriptor, JSON.stringify({ version: 1, secret, rooms: [...records] }));
      closeSync(descriptor);
      descriptor = undefined;
      renameSync(temporary, filePath);
      createdTemporary = false;
      dirty = false;
    } catch (error) {
      if (descriptor !== undefined) {
        try { closeSync(descriptor); } catch { /* Preserve the original write failure. */ }
      }
      if (createdTemporary) {
        try { unlinkSync(temporary); } catch { /* Retry safely on a later update. */ }
      }
      dirty = true;
      if (strict) throw error;
      // Storage trouble must not interrupt an active watch party. Later updates retry.
      console.error('Unable to persist room ownership:', error.message);
    }
  };
  persist(true);
  return {
    secret: Buffer.from(secret, 'hex'),
    getRecovery: (roomId) => {
      const claim = recovery.get(roomId);
      if (!claim || now() >= claim.deadline) {
        recovery.delete(roomId);
        return null;
      }
      return claim.record;
    },
    beginRecovery: (roomId) => {
      if (shuttingDown) return;
      for (const [id, claim] of recovery) {
        if (now() >= claim.deadline) recovery.delete(id);
      }
      const record = records.get(roomId);
      if (!record || recovery.has(roomId)) return;
      const deadline = now() + RECOVERY_MS;
      // Persist the deadline so restarting cannot renew an expired transient claim.
      const saved = { ...record, recoveryUntil: deadline };
      records.set(roomId, saved);
      recovery.set(roomId, { record: saved, deadline });
      while (recovery.size > MAX_ROOMS) recovery.delete(recovery.keys().next().value);
      persist();
    },
    remember: (roomId, record, { force = false, revokeRecovery = false } = {}) => {
      if (shuttingDown || !IDENTITY.test(record.identity)) return;
      if (revokeRecovery) recovery.delete(roomId);
      const old = records.get(roomId);
      if (!force && !dirty && old && now() - old.updatedAt < 60000) return;
      records.delete(roomId);
      records.set(roomId, { ...record, updatedAt: now() });
      persist();
    },
    remove: (roomId) => {
      if (shuttingDown) return;
      recovery.delete(roomId);
      if (records.delete(roomId)) persist();
    },
    close: () => {
      if (dirty) persist();
      shuttingDown = true;
    },
  };
};

export default createHostPersistence;
