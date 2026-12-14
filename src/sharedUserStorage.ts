import type { MementoLike } from "./selectionStore";

export const USER_POLICIES_MEMENTO_KEY = "dripdbMcp.connectionPolicies.v1";
export const SHARED_USER_POLICIES_SECRET_KEY =
  "dripdbMcp.sharedUserPolicies.v1";

export interface DisposableLike {
  dispose(): void;
}

export interface SecretStorageLike {
  get(key: string): PromiseLike<string | undefined>;
  store(key: string, value: string): PromiseLike<void>;
  delete(key: string): PromiseLike<void>;
  onDidChange?: (listener: (e: { key: string }) => unknown) => DisposableLike;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function parsePlainObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Memento adapter backed by both profile `globalState` and application-scoped
 * `SecretStorage` (`StorageScope.APPLICATION`) so `Scope: User (All)` policies
 * are shared live across editor windows and the VS Code Agents window.
 */
export class SharedUserMemento implements MementoLike, DisposableLike {
  private readonly secretChangeSub?: DisposableLike;
  private cache: Record<string, unknown> = {};
  private hasValue = false;
  private loaded = false;
  private lastSerialized: string | undefined;
  private loadPromise: Promise<void> | undefined;
  private readonly onExternalChange?: () => void;

  constructor(
    private readonly fallbackGlobalState: MementoLike,
    private readonly secrets: SecretStorageLike,
    options?: { onExternalChange?: () => void }
  ) {
    this.onExternalChange = options?.onExternalChange;
    this.secretChangeSub = this.secrets.onDidChange?.((e) => {
      if (e.key === SHARED_USER_POLICIES_SECRET_KEY) {
        void this.handleExternalChange();
      }
    });
  }

  public ready(): Promise<void> {
    if (this.loaded) {
      return Promise.resolve();
    }
    if (!this.loadPromise) {
      this.loadPromise = this.loadInitial().finally(() => {
        this.loadPromise = undefined;
      });
    }
    return this.loadPromise;
  }

  private async mirrorFallbackGlobalState(
    value: Record<string, unknown>
  ): Promise<void> {
    try {
      await this.fallbackGlobalState.update(USER_POLICIES_MEMENTO_KEY, value);
    } catch {
      // Best-effort backup mirror.
    }
  }

  private async loadInitial(): Promise<void> {
    let rawShared: string | undefined;
    try {
      rawShared = await this.secrets.get(SHARED_USER_POLICIES_SECRET_KEY);
    } catch {
      rawShared = undefined;
    }

    if (rawShared !== undefined) {
      const parsed = parsePlainObject(rawShared);
      if (parsed !== null) {
        this.cache = parsed;
        this.hasValue = true;
        this.lastSerialized = rawShared;
        this.loaded = true;
        const legacy = this.fallbackGlobalState.get<unknown>(
          USER_POLICIES_MEMENTO_KEY,
          undefined
        );
        const legacySerialized = isPlainObject(legacy)
          ? JSON.stringify(legacy)
          : undefined;
        if (legacySerialized !== rawShared) {
          await this.mirrorFallbackGlobalState(parsed);
        }
        return;
      }
    }

    const legacy = this.fallbackGlobalState.get<unknown>(
      USER_POLICIES_MEMENTO_KEY,
      undefined
    );
    if (isPlainObject(legacy) && Object.keys(legacy).length > 0) {
      const serialized = JSON.stringify(legacy);
      this.cache = legacy;
      this.hasValue = true;
      this.lastSerialized = serialized;
      this.loaded = true;
      try {
        await this.secrets.store(SHARED_USER_POLICIES_SECRET_KEY, serialized);
      } catch {
        // Keep local globalState usable if SecretStorage write fails.
      }
      return;
    }

    // Never write "{}" to shared secrets on initial empty load so an empty
    // Agents window cannot clobber unmigrated editor-window globalState.
    this.cache = {};
    this.hasValue = false;
    this.loaded = true;
  }

  private async handleExternalChange(): Promise<void> {
    let rawShared: string | undefined;
    try {
      rawShared = await this.secrets.get(SHARED_USER_POLICIES_SECRET_KEY);
    } catch {
      return;
    }

    if (rawShared === undefined || rawShared === this.lastSerialized) {
      return;
    }

    const parsed = parsePlainObject(rawShared);
    if (parsed === null) {
      return;
    }

    this.cache = parsed;
    this.hasValue = true;
    this.loaded = true;
    this.lastSerialized = rawShared;
    await this.mirrorFallbackGlobalState(parsed);
    this.onExternalChange?.();
  }

  public get<T>(key: string, defaultValue: T): T {
    if (key === USER_POLICIES_MEMENTO_KEY) {
      if (this.loaded) {
        return this.hasValue ? (this.cache as T) : defaultValue;
      }
      return this.fallbackGlobalState.get<T>(key, defaultValue);
    }
    return this.fallbackGlobalState.get<T>(key, defaultValue);
  }

  public async update(key: string, value: unknown): Promise<void> {
    if (key !== USER_POLICIES_MEMENTO_KEY) {
      await this.fallbackGlobalState.update(key, value);
      return;
    }

    const normalized = isPlainObject(value) ? value : {};
    const serialized = JSON.stringify(normalized);
    this.cache = normalized;
    this.hasValue = true;
    this.loaded = true;
    this.lastSerialized = serialized;

    await this.mirrorFallbackGlobalState(normalized);
    try {
      await this.secrets.store(SHARED_USER_POLICIES_SECRET_KEY, serialized);
    } catch {
      // Keep local globalState write intact if SecretStorage fails transiently.
    }
  }

  public dispose(): void {
    this.secretChangeSub?.dispose();
  }
}
