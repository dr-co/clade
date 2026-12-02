export class HttpError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export function errorBody(err, requestId, env, expose = false) {
  const isHttp = err instanceof HttpError;
  const body = {
    error: {
      code: isHttp ? err.code : "INTERNAL",
      message: isHttp
        ? err.message
        : env === "production"
          ? "Internal server error"
          : err.message,
      request_id: requestId,
    },
  };

  if (expose || env !== "production") {
    if (isHttp && err.details !== undefined) body.error.details = err.details;
    body.error.stack = err.stack;
  }

  return body;
}
