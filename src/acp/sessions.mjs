export class AcpSession {
  constructor({ sessionId, cwd, onListenerError = null }) {
    this.sessionId = sessionId;
    this.cwd = cwd;
    this._replaying = false;
    this._listeners = new Set();
    this._onListenerError = typeof onListenerError === "function" ? onListenerError : null;
  }

  get replaying() {
    return this._replaying;
  }

  onUpdate(listener) {
    if (typeof listener !== "function") throw new TypeError("update listener must be a function");
    this._listeners.add(listener);
    return () => {
      this._listeners.delete(listener);
    };
  }

  _deliver(update) {
    const event = Object.freeze({
      sessionId: this.sessionId,
      update,
      replay: this._replaying
    });
    for (const listener of [...this._listeners]) {
      try {
        listener(event);
      } catch (error) {
        if (this._onListenerError) {
          try {
            this._onListenerError(error);
          } catch {
            // Error reporting must not break routing to remaining listeners.
          }
        }
      }
    }
    return event;
  }
}
