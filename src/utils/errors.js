// One error type for "this request is wrong", with an HTTP status and a
// stable machine-readable code. Services throw it; the error handler turns
// it into JSON. Routes stay free of try/catch.
export class HttpError extends Error {
  constructor(statusCode, code, message, details) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

// Validate input with a zod schema; on failure throw a 400 listing every problem.
export function parseOrThrow(schema, input) {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new HttpError(
      400,
      'validation_error',
      'Request is invalid',
      result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    );
  }
  return result.data;
}

// Every error response has the same shape: { error, message, details? }.
export function errorHandler(err, request, reply) {
  if (err instanceof HttpError) {
    return reply.code(err.statusCode).send({
      error: err.code,
      message: err.message,
      ...(err.details && { details: err.details }),
    });
  }

  // Fastify's own client errors, e.g. malformed JSON body (400).
  if (err.statusCode && err.statusCode < 500) {
    return reply.code(err.statusCode).send({ error: 'bad_request', message: err.message });
  }

  // Anything else is our bug. Log the details, but don't leak them to clients.
  request.log.error({ err }, 'Unhandled error');
  return reply.code(500).send({ error: 'internal_error', message: 'Something went wrong' });
}
