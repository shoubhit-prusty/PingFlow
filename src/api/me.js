// GET /v1/me: returns the tenant that owns the API key.
// Lets a client check "is my key working?" without side effects.
export async function meRoutes(app) {
  app.get('/me', async (request) => {
    const { id, name, api_key_prefix } = request.tenant;
    return { id, name, apiKeyPrefix: api_key_prefix };
  });
}
