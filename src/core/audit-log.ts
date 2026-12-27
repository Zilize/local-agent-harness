import crypto from 'node:crypto';
import fs from 'node:fs';
import { SecurityAuditEvent } from '../shared/types.js';
import { ensureHarnessDirs, HarnessPaths } from './paths.js';

export type NewAuditEvent = Omit<SecurityAuditEvent, 'id' | 'timestamp'>;

export class AuditLog {
  constructor(private readonly paths: HarnessPaths) {}

  record(input: NewAuditEvent): SecurityAuditEvent {
    ensureHarnessDirs(this.paths);
    const event: SecurityAuditEvent = {
      id: `aud_${crypto.randomBytes(6).toString('hex')}`,
      timestamp: new Date().toISOString(),
      ...input
    };
    fs.appendFileSync(this.paths.auditFile, `${JSON.stringify(event)}\n`, 'utf8');
    return event;
  }

  list(options?: {
    limit?: number;
    pluginId?: string;
    sessionId?: string;
    kind?: SecurityAuditEvent['kind'];
  }): SecurityAuditEvent[] {
    if (!fs.existsSync(this.paths.auditFile)) {
      return [];
    }
    const raw = fs.readFileSync(this.paths.auditFile, 'utf8');
    const lines = raw.split('\n').filter((line) => line.trim().length > 0);
    let events: SecurityAuditEvent[] = [];

    for (const line of lines) {
      try {
        events.push(JSON.parse(line) as SecurityAuditEvent);
      } catch {
        // Ignore malformed line to keep audit reader resilient
      }
    }

    if (options?.pluginId) {
      events = events.filter((e) => e.pluginId === options.pluginId);
    }
    if (options?.sessionId) {
      events = events.filter((e) => e.sessionId === options.sessionId);
    }
    if (options?.kind) {
      events = events.filter((e) => e.kind === options.kind);
    }
    if (options?.limit && options.limit > 0 && events.length > options.limit) {
      events = events.slice(-options.limit);
    }
    return events;
  }
}
