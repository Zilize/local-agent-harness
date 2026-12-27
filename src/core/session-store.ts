import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ChatMessage, SessionCheckpoint } from '../shared/types.js';
import { ensureHarnessDirs, HarnessPaths } from './paths.js';

export class SessionStore {
  constructor(private readonly paths: HarnessPaths) {}

  private sessionFile(sessionId: string): string {
    const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, '');
    if (!safeId) {
      throw new Error(`Invalid session id: ${sessionId}`);
    }
    return path.join(this.paths.sessionsDir, `${safeId}.json`);
  }

  create(options: {
    workspaceDir: string;
    model: string;
    systemPrompt?: string;
    title?: string;
    sessionId?: string;
  }): SessionCheckpoint {
    ensureHarnessDirs(this.paths);
    const now = new Date().toISOString();
    const sessionId =
      options.sessionId ?? `ses_${crypto.randomBytes(5).toString('hex')}`;
    const messages: ChatMessage[] = [];

    if (options.systemPrompt) {
      messages.push({
        id: `msg_${crypto.randomBytes(6).toString('hex')}`,
        role: 'system',
        content: options.systemPrompt,
        timestamp: now
      });
    }

    const session: SessionCheckpoint = {
      sessionId,
      title: options.title,
      workspaceDir: path.resolve(options.workspaceDir),
      model: options.model,
      stepCount: 0,
      createdAt: now,
      updatedAt: now,
      messages
    };

    this.save(session);
    return session;
  }

  save(session: SessionCheckpoint): void {
    ensureHarnessDirs(this.paths);
    session.updatedAt = new Date().toISOString();
    const file = this.sessionFile(session.sessionId);
    const tmp = `${file}.tmp.${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
    fs.writeFileSync(tmp, `${JSON.stringify(session, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, file);
  }

  load(sessionId: string): SessionCheckpoint | null {
    const file = this.sessionFile(sessionId);
    if (!fs.existsSync(file)) {
      return null;
    }
    const raw = fs.readFileSync(file, 'utf8');
    return JSON.parse(raw) as SessionCheckpoint;
  }

  list(): SessionCheckpoint[] {
    if (!fs.existsSync(this.paths.sessionsDir)) {
      return [];
    }
    const files = fs
      .readdirSync(this.paths.sessionsDir)
      .filter((f) => f.endsWith('.json'));

    const sessions: SessionCheckpoint[] = [];
    for (const file of files) {
      try {
        const raw = fs.readFileSync(path.join(this.paths.sessionsDir, file), 'utf8');
        sessions.push(JSON.parse(raw) as SessionCheckpoint);
      } catch {
        // Skip corrupt files
      }
    }

    return sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  delete(sessionId: string): boolean {
    const file = this.sessionFile(sessionId);
    if (!fs.existsSync(file)) {
      return false;
    }
    fs.unlinkSync(file);
    return true;
  }
}
