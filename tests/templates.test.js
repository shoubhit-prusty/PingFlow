import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setupTestApp } from './helpers.js';
import { renderTemplate } from '../src/services/templates.js';

describe('Templates API', () => {
  let t;
  let apiKey;

  const orderTemplate = {
    name: 'order_confirmed',
    channel: 'email',
    subject: 'Order {{orderId}} confirmed',
    body: '<p>Hi {{name}}, your order {{orderId}} is on its way.</p>',
  };

  beforeAll(async () => {
    t = await setupTestApp();
    ({ apiKey } = await t.newTenant('Templates Tenant'));
  });

  afterAll(() => t.close());

  const post = (body, key = apiKey) =>
    t.http().post('/v1/templates').set('X-API-Key', key).send(body);

  it('creates a template (201)', async () => {
    const res = await post(orderTemplate);

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ ...orderTemplate, id: expect.any(String) });
  });

  it('rejects a duplicate name + channel (409)', async () => {
    const res = await post(orderTemplate);

    expect(res.status).toBe(409);
    expect(res.body.error).toBe('template_exists');
  });

  it('rejects an invalid body with every problem listed (400)', async () => {
    const res = await post({ name: 'bad name!', channel: 'fax' });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('validation_error');
    const paths = res.body.details.map((d) => d.path);
    expect(paths).toEqual(expect.arrayContaining(['name', 'channel', 'body']));
  });

  it('requires a subject for email templates (400)', async () => {
    const res = await post({ name: 'no_subject', body: 'hi' });

    expect(res.status).toBe(400);
    expect(res.body.details).toContainEqual({
      path: 'subject',
      message: 'subject is required for email templates',
    });
  });

  it('rejects unescaped {{{ }}} output (400)', async () => {
    const res = await post({ name: 'raw', subject: 'x', body: '<p>{{{name}}}</p>' });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('unsafe_template');
  });

  it('rejects a Handlebars syntax error (400)', async () => {
    const res = await post({ name: 'broken', subject: 'x', body: '{{#if name}}no closing tag' });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_template');
  });

  it("lists only the caller's own templates", async () => {
    const { apiKey: otherKey } = await t.newTenant('Other Tenant');
    await post({ ...orderTemplate, name: 'other_tenants_template' }, otherKey);

    const res = await t.http().get('/v1/templates').set('X-API-Key', apiKey);

    expect(res.status).toBe(200);
    expect(res.body.data.map((x) => x.name)).toEqual(['order_confirmed']);
  });
});

describe('Template rendering', () => {
  const email = { channel: 'email', subject: 'Hi {{name}}', body: '<p>Hi {{name}}</p>' };

  it('HTML-escapes variables in email bodies (XSS protection)', () => {
    const { body } = renderTemplate(email, { name: '<script>alert(1)</script>' });

    expect(body).toBe('<p>Hi &lt;script&gt;alert(1)&lt;/script&gt;</p>');
  });

  it('does not escape the subject (plain text, not HTML)', () => {
    const { subject } = renderTemplate(email, { name: 'Fish & Chips' });

    expect(subject).toBe('Hi Fish & Chips');
  });

  it('does not escape SMS bodies (plain text)', () => {
    const { body } = renderTemplate({ channel: 'sms', body: 'Hi {{name}}' }, { name: 'A&B' });

    expect(body).toBe('Hi A&B');
  });

  it('fails on a missing variable instead of rendering blanks', () => {
    expect(() => renderTemplate(email, {})).toThrow(/Could not render template/);
  });
});
