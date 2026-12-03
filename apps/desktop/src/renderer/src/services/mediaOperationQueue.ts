export class MediaOperationCancelledError extends Error {
  constructor() {
    super('A operação de mídia foi cancelada porque a sessão foi encerrada.');
    this.name = 'AbortError';
  }
}

/** Serializes complete SDP exchanges, including the server response. */
export class MediaOperationQueue {
  private tail: Promise<void> = Promise.resolve();
  private generation = 0;

  invalidate(): void { this.generation++; }

  run<T>(operation: () => Promise<T>): Promise<T> {
    const generation = this.generation;
    const result = this.tail.then(() => {
      if (generation !== this.generation) throw new MediaOperationCancelledError();
      return operation();
    });
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }
}
