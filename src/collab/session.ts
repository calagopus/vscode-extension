import type * as vscode from 'vscode';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { log } from '../log.ts';
import { binaryArg, structuredArg } from '../wings/args.ts';
import type { WingsSocketLease } from '../wings/socketHub.ts';
import { CursorDecorations, cursorColor } from './cursors.ts';
import { TextBinding } from './textBinding.ts';

const UPDATE_CHUNK_SIZE = 12 * 1024;
const SAVE_TIMEOUT_MS = 15_000;

let nextEditorId = 0;

function normalizePath(path: string): string {
  return path.replace(/^\/+/, '');
}

export interface CollabParticipant {
  user: string;
  name: string;
  avatar: string | null;
}

export interface CollabConflict {
  hash: string | null;
  deleted: boolean;
}

export class CollabConflictError extends Error {
  constructor(readonly conflict: CollabConflict) {
    super(
      conflict.deleted
        ? 'The file was deleted on disk outside of this session. Resolve the conflict from the Calagopus notification.'
        : 'The file was changed on disk outside of this session. Resolve the conflict from the Calagopus notification.',
    );
    this.name = 'CollabConflictError';
  }
}

export interface SessionCallbacks {
  onActiveChange: () => void;
  onParticipants: (participants: CollabParticipant[]) => void;
  onDirtyChange: () => void;
  onConflict: (conflict: CollabConflict | null) => void;
  onSaved: (revisionId: number | null) => void;
  onError: (message: string) => void;
}

export class CollabSession {
  private doc: Y.Doc | null = null;
  private awareness: Awareness | null = null;
  private binding: TextBinding | null = null;
  private cursors: CursorDecorations | null = null;

  private subscribed = false;
  private subscribedThisConnection = false;
  private disposed = false;
  private dirty = false;
  private localEdits = false;
  private conflictState: CollabConflict | null = null;
  private sessionKey: string | null = null;
  private syncedEpoch: string | null = null;
  private pendingUpdates: [string, Uint8Array][] = [];
  private readonly pendingSaves = new Set<{
    resolve: () => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();

  private readonly path: string;
  private readonly editorId = String(++nextEditorId);

  constructor(
    private readonly lease: WingsSocketLease,
    private readonly document: vscode.TextDocument,
    private readonly username: string,
    private readonly callbacks: SessionCallbacks,
  ) {
    this.path = document.uri.path;

    this.lease.on('file collab sync', this.onSync);
    this.lease.on('file collab update', this.onUpdate);
    this.lease.on('file collab awareness', this.onAwareness);
    this.lease.on('file collab participants', this.onParticipants);
    this.lease.on('file collab saved', this.onSaved);
    this.lease.on('file collab conflict', this.onConflictEvent);
    this.lease.on('file collab error', this.onErrorEvent);

    this.lease.on('CONNECTION_STATE', (state: string) => {
      if (state !== 'connected') {
        this.subscribedThisConnection = false;
      }
    });
    this.lease.on('AUTH_GAP', () => {
      this.subscribedThisConnection = false;
    });
    this.lease.whenAuthenticated(() => {
      if (this.subscribedThisConnection) {
        return;
      }
      this.subscribedThisConnection = true;
      this.subscribed = true;
      this.lease.send('file collab subscribe', [this.path, this.editorId]);
    });
  }

  get active(): boolean {
    return this.doc !== null;
  }

  get isDirty(): boolean {
    return this.dirty;
  }

  get hasLocalEdits(): boolean {
    return this.localEdits;
  }

  get conflict(): CollabConflict | null {
    return this.conflictState;
  }

  private setDirty(value: boolean): void {
    if (this.dirty === value) {
      return;
    }
    this.dirty = value;
    this.callbacks.onDirtyChange();
  }

  private setConflict(value: CollabConflict | null): void {
    const current = this.conflictState;
    const unchanged =
      current === value || (!!current && !!value && current.hash === value.hash && current.deleted === value.deleted);
    if (unchanged) {
      return;
    }
    this.conflictState = value;
    this.callbacks.onConflict(value);
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const pending of this.pendingSaves) {
      clearTimeout(pending.timer);
      pending.reject(new Error('collaboration session closed'));
    }
    this.pendingSaves.clear();
    this.pendingUpdates = [];
    this.destroyDoc();
    if (this.subscribed) {
      this.lease.send('file collab unsubscribe', [this.path, this.editorId]);
    }
    this.lease.release();
  }

  save(options?: { force?: boolean; expectedHash?: string | null }): Promise<void> {
    if (!this.active) {
      return Promise.reject(new Error('collaboration is not active for this file'));
    }
    return new Promise((resolve, reject) => {
      const pending = {
        resolve,
        reject,
        timer: setTimeout(() => {
          this.pendingSaves.delete(pending);
          reject(new Error('timed out waiting for the panel to save the file'));
        }, SAVE_TIMEOUT_MS),
      };
      this.pendingSaves.add(pending);

      const args = [this.path];
      if (options?.force) {
        args.push('1');
        if (options.expectedHash) {
          args.push(options.expectedHash);
        }
      }
      this.lease.send('file collab save', args);
    });
  }

  reload(): void {
    if (!this.subscribed) {
      return;
    }
    this.lease.send('file collab reload', [this.path]);
  }

  private matches(path: string): boolean {
    const normalized = normalizePath(path);
    return normalized === normalizePath(this.path) || normalized === this.sessionKey;
  }

  private onSync = (
    syncPath: string,
    state: unknown,
    meta?: unknown,
    rawPath?: string,
    stateVector?: unknown,
  ): void => {
    const rawMatches = rawPath !== undefined && normalizePath(rawPath) === normalizePath(this.path);
    if (this.disposed || (!rawMatches && !this.matches(syncPath))) {
      return;
    }

    let dirty = false;
    let conflict: CollabConflict | null = null;
    let epoch: string | null = null;
    try {
      const parsed = structuredArg<{ dirty?: unknown; conflict?: CollabConflict | null; epoch?: unknown }>(
        meta ?? '{}',
      );
      dirty = Boolean(parsed.dirty);
      conflict = parsed.conflict ?? null;
      epoch = typeof parsed.epoch === 'string' ? parsed.epoch : null;
    } catch {
      // ignore
    }

    const existing = this.doc;
    if (existing && stateVector && epoch !== null && epoch === this.syncedEpoch) {
      this.sessionKey = normalizePath(syncPath);
      Y.applyUpdate(existing, binaryArg(state), 'remote');

      this.sendUpdate(Y.encodeStateAsUpdate(existing, binaryArg(stateVector)));
      this.setConflict(conflict);

      if (this.pendingSaves.size > 0) {
        this.lease.send('file collab save', [this.path]);
      }

      return;
    }

    this.setDirty(dirty);
    this.setConflict(conflict);
    this.localEdits = false;

    for (const pending of this.pendingSaves) {
      clearTimeout(pending.timer);
      pending.reject(new Error('the collaboration session resynced before the save completed'));
    }
    this.pendingSaves.clear();

    this.destroyDoc();
    this.sessionKey = normalizePath(syncPath);
    this.syncedEpoch = epoch;

    const doc = new Y.Doc();
    Y.applyUpdate(doc, binaryArg(state), 'remote');

    const awareness = new Awareness(doc);
    awareness.setLocalStateField('user', {
      name: this.username,
      color: cursorColor(doc.clientID),
    });

    const binding = new TextBinding(doc, this.document, (update) => this.sendUpdate(update));

    awareness.on(
      'update',
      ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
        if (origin === 'remote') {
          return;
        }
        const changed = added.concat(updated, removed);
        this.lease.send('file collab awareness', [this.path, encodeAwarenessUpdate(awareness, changed)]);
      },
    );

    this.doc = doc;
    this.awareness = awareness;
    this.binding = binding;
    this.cursors = new CursorDecorations(doc, awareness, this.document);

    for (const [updatePath, update] of this.pendingUpdates) {
      if (this.matches(updatePath)) {
        Y.applyUpdate(doc, update, 'remote');
      }
    }
    this.pendingUpdates = [];

    this.lease.send('file collab awareness', [this.path, encodeAwarenessUpdate(awareness, [doc.clientID])]);

    this.callbacks.onActiveChange();
    log.info(`collab: session active for ${this.path}`);
  };

  private onUpdate = (updatePath: string, update: unknown): void => {
    if (this.disposed) {
      return;
    }
    if (!this.doc) {
      if (this.pendingUpdates.length < 64) {
        this.pendingUpdates.push([updatePath, binaryArg(update).slice()]);
      }
      return;
    }
    if (!this.matches(updatePath)) {
      return;
    }
    Y.applyUpdate(this.doc, binaryArg(update), 'remote');
    this.setDirty(true);
  };

  private onAwareness = (awarenessPath: string, update: unknown): void => {
    if (this.disposed || !this.matches(awarenessPath) || !this.awareness) {
      return;
    }
    applyAwarenessUpdate(this.awareness, binaryArg(update), 'remote');
  };

  private onParticipants = (participantsPath: string, data: unknown): void => {
    if (this.disposed || !this.matches(participantsPath)) {
      return;
    }
    try {
      this.callbacks.onParticipants(structuredArg<CollabParticipant[]>(data));
    } catch {
      // ignore
    }
  };

  private onSaved = (savedPath: string, data: unknown): void => {
    if (!this.matches(savedPath)) {
      return;
    }
    this.setDirty(false);
    this.setConflict(null);
    this.localEdits = false;
    for (const pending of this.pendingSaves) {
      clearTimeout(pending.timer);
      pending.resolve();
    }
    this.pendingSaves.clear();

    let revisionId: number | null = null;
    try {
      revisionId = structuredArg<{ revision_id?: number | null }>(data).revision_id ?? null;
    } catch {
      // ignore
    }
    this.callbacks.onSaved(revisionId);
  };

  private onConflictEvent = (conflictPath: string, data?: unknown): void => {
    if (this.disposed || !this.matches(conflictPath)) {
      return;
    }

    let conflict: CollabConflict | null = null;
    try {
      conflict = structuredArg<CollabConflict | null>(data ?? 'null') ?? null;
    } catch {
      // ignore
    }

    if (conflict) {
      const error = new CollabConflictError(conflict);
      for (const pending of this.pendingSaves) {
        clearTimeout(pending.timer);
        pending.reject(error);
      }
      this.pendingSaves.clear();
    }
    this.setConflict(conflict);
  };

  private onErrorEvent = (errorPath: string, message: string): void => {
    if (this.disposed || !this.matches(errorPath)) {
      return;
    }

    const wasActive = this.doc !== null;
    this.pendingUpdates = [];

    if (message === 'resync') {
      this.lease.send('file collab subscribe', [this.path, this.editorId]);
      return;
    }

    this.destroyDoc();
    this.setDirty(false);
    this.setConflict(null);

    for (const pending of this.pendingSaves) {
      clearTimeout(pending.timer);
      pending.reject(new Error(message));
    }
    this.pendingSaves.clear();

    if (wasActive) {
      this.lease.send('file collab subscribe', [this.path, this.editorId]);
    } else {
      this.subscribed = false;
    }
    this.callbacks.onError(message);
    this.callbacks.onActiveChange();
  };

  private sendUpdate(update: Uint8Array): void {
    this.setDirty(true);
    this.localEdits = true;
    for (let i = 0; i < update.length; i += UPDATE_CHUNK_SIZE) {
      const finished = i + UPDATE_CHUNK_SIZE >= update.length;
      this.lease.send('file collab update', [
        this.path,
        finished ? '1' : '0',
        update.subarray(i, i + UPDATE_CHUNK_SIZE),
        this.editorId,
      ]);
    }
  }

  private destroyDoc(): void {
    this.cursors?.dispose();
    this.cursors = null;
    this.binding?.dispose();
    this.binding = null;
    this.awareness?.destroy();
    this.awareness = null;
    this.doc?.destroy();
    this.doc = null;
  }
}
