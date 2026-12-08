import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { EventRecord, ModuleId } from '../../src/shared/contracts';
import { loadDb, saveDb } from './storage';

const bus = new EventEmitter();

export function emitPlatformEvent(params: {
  type: string;
  summary: string;
  projectId?: string;
  moduleId?: ModuleId;
  payload?: Record<string, unknown>;
}): EventRecord {
  const event: EventRecord = {
    id: `evt_${crypto.randomUUID().slice(0, 10)}`,
    timestamp: new Date().toISOString(),
    type: params.type,
    projectId: params.projectId,
    moduleId: params.moduleId,
    summary: params.summary,
    payload: params.payload,
  };

  const db = loadDb();
  db.events.unshift(event);
  if (db.events.length > 250) {
    db.events = db.events.slice(0, 250);
  }
  saveDb(db);

  bus.emit(params.type, event);
  bus.emit('*', event);
  return event;
}

export function onPlatformEvent(type: string, listener: (event: EventRecord) => void): () => void {
  bus.on(type, listener);
  return () => bus.off(type, listener);
}
