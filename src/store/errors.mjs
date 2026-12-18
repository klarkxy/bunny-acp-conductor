export const STORE_ERROR_CODES = Object.freeze({
  INVALID_DATA_DIR: "store_invalid_data_dir",
  CORRUPT: "store_corrupt",
  IO: "store_io_error",
  SCHEMA_TOO_NEW: "store_schema_too_new",
  MIGRATION_FAILED: "store_migration_failed",
  INVALID_STATE_TRANSITION: "invalid_state_transition",
  BINDING_CONFLICT: "binding_conflict",
  EXTERNAL_SESSION_CONFLICT: "external_session_conflict",
  TURN_NOT_FOUND: "turn_not_found",
  TURN_CONFLICT: "turn_conflict",
  RESULT_IMMUTABLE: "result_immutable",
  VALIDATION_FAILED: "store_validation_failed",
  LOCK_TIMEOUT: "store_lock_timeout"
});

export class StoreError extends Error {
  constructor(code, message, { retryable = false, details = {} } = {}) {
    if (typeof code !== "string" || code.trim() === "") {
      throw new TypeError("store error code must be a non-empty string");
    }
    if (typeof message !== "string" || message.trim() === "") {
      throw new TypeError("store error message must be a non-empty string");
    }
    super(message);
    this.name = "StoreError";
    this.code = code;
    this.retryable = Boolean(retryable);
    this.details = details;
  }

  toErrorObject() {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      details: structuredClone(this.details)
    };
  }
}

export function storeError(code, message, options) {
  return new StoreError(code, message, options);
}

export function validationError(errors, message = "Store input is invalid.") {
  return new StoreError(STORE_ERROR_CODES.VALIDATION_FAILED, message, { retryable: false, details: { errors } });
}
