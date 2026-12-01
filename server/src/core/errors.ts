export type ErrorCode =
  | "unauthorized"
  /** The token is good and bound to a signing key, and the request didn't prove the key. Answered 401, like no token at all, under its own name so a client can tell "refused for the key" from "this token is gone". */
  | "key_required"
  | "not_allowed"
  | "not_found"
  | "unknown_agent"
  | "bad_request"
  | "wrong_status"
  | "conflict"
  | "too_large"
  | "rate_limited"
  | "setup_required"
  | "folder_off";

export const HTTP_STATUS: Record<ErrorCode, number> = {
  unauthorized: 401,
  key_required: 401,
  not_allowed: 403,
  not_found: 404,
  unknown_agent: 400,
  bad_request: 400,
  wrong_status: 409,
  conflict: 409,
  too_large: 413,
  rate_limited: 429,
  setup_required: 503,
  folder_off: 403,
};

/** Every surface answers these as `{ error: code, message }`. Messages are plain sentences without pronouns. */
export class PorticoError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "PorticoError";
  }
}
