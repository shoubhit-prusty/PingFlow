import Handlebars from 'handlebars';
import { HttpError } from '../utils/errors.js';
import { insertTemplate, listTemplates } from '../db/templates.js';

// Our own Handlebars instance, so nothing else can register global helpers
// or partials into it.
const hbs = Handlebars.create();

// Channels whose body is HTML. Their variables must be HTML-escaped.
// SMS, push and in_app are plain text. In-app text is shown in OUR users'
// browsers, so it's deliberately not HTML at all: clients render it with
// textContent, and no tenant- or user-supplied markup can ever run there.
const HTML_CHANNELS = new Set(['email']);

// XSS (cross-site scripting) risk:
// template variables often come from END USERS, not the tenant. If a user sets
// their name to  <img src=x onerror="steal()">  and we paste it raw into HTML,
// that markup runs in whatever renders the message (a web inbox, some email
// clients) or turns into a convincing phishing link.
//   {{name}}    escapes it to &lt;img ...&gt;, shown as harmless text  (safe)
//   {{{name}}}  inserts it raw                                         (unsafe)
// So we reject templates that use the raw forms at all.
//
// Limit worth knowing: escaping does NOT make every position safe.
// <a href="{{url}}"> with url = "javascript:..." contains nothing to escape.
// URLs need their own validation (allow only https://), which we'd add with
// link support.
const UNESCAPED_SYNTAX = /\{\{\{|\{\{&/;

function assertSafeAndValid(source, field) {
  if (UNESCAPED_SYNTAX.test(source)) {
    throw new HttpError(
      400,
      'unsafe_template',
      `${field} uses unescaped output ({{{ }}} or {{& }}), which allows HTML injection. Use {{ }} instead.`,
    );
  }
  try {
    hbs.precompile(source); // parse only: catches syntax errors at save time
  } catch (err) {
    throw new HttpError(400, 'invalid_template', `${field} has a syntax error: ${err.message}`);
  }
}

export async function createTemplate(tenantId, input) {
  assertSafeAndValid(input.body, 'body');
  if (input.subject) assertSafeAndValid(input.subject, 'subject');

  try {
    return await insertTemplate(tenantId, input);
  } catch (err) {
    if (err.code === '23505') {
      // unique_violation on (tenant_id, name, channel)
      throw new HttpError(
        409,
        'template_exists',
        `A ${input.channel} template named "${input.name}" already exists`,
      );
    }
    throw err;
  }
}

export function getTemplates(tenantId) {
  return listTemplates(tenantId);
}

// Render a stored template with the notification's data.
// strict: true makes a missing variable an error instead of silently
// rendering "Hi , your order  is ready".
export function renderTemplate(template, data) {
  const escapeBody = HTML_CHANNELS.has(template.channel);
  try {
    const body = hbs.compile(template.body, { strict: true, noEscape: !escapeBody })(data);
    // Subjects are plain text, never HTML: escaping would show a literal
    // "&amp;" in the inbox for "Fish & Chips".
    const subject = template.subject
      ? hbs.compile(template.subject, { strict: true, noEscape: true })(data)
      : null;
    return { subject, body };
  } catch (err) {
    throw new HttpError(422, 'template_render_error', `Could not render template: ${err.message}`);
  }
}
