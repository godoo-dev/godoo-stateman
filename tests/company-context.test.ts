import { describe, expect, it } from 'vitest';
import { readAuthorizedCompanyContext } from '../src/index.js';
import { FakeClient } from './fake-client.js';

function client(companies: unknown = [3, 1, 2]): FakeClient {
  const fake = new FakeClient();
  fake.schema['res.users'] = { company_ids: { type: 'many2many', relation: 'res.company' } };
  fake.uid = fake.seed('res.users', { company_ids: companies });
  return fake;
}

describe('readAuthorizedCompanyContext', () => {
  it('defaults to the full authorized set and keeps the base context', async () => {
    const result = await readAuthorizedCompanyContext(client().connection(), { baseContext: { lang: 'es_ES' } });
    expect(result).toEqual({ authorizedCompanies: [3, 1, 2], context: { lang: 'es_ES', allowed_company_ids: [3, 1, 2] } });
  });

  it('preserves caller order for an explicit scope', async () => {
    const result = await readAuthorizedCompanyContext(client().connection(), { companies: [2, 3] });
    expect(result.context.allowed_company_ids).toEqual([2, 3]);
  });

  it('preserves a caller-supplied base allowed_company_ids order', async () => {
    const result = await readAuthorizedCompanyContext(client().connection(), { baseContext: { lang: 'es_ES', allowed_company_ids: [2, 3] } });
    expect(result.context).toEqual({ lang: 'es_ES', allowed_company_ids: [2, 3] });
    expect(result.authorizedCompanies).toEqual([3, 1, 2]);
  });

  it('lets options.companies override the base allowed_company_ids', async () => {
    const result = await readAuthorizedCompanyContext(client().connection(), { companies: [1], baseContext: { allowed_company_ids: [2, 3] } });
    expect(result.context.allowed_company_ids).toEqual([1]);
  });

  it.each([
    [{ baseContext: { allowed_company_ids: [] } }, 'COMPANY_CONTEXT'],
    [{ baseContext: { allowed_company_ids: [1, 1] } }, 'COMPANY_CONTEXT'],
    [{ baseContext: { allowed_company_ids: [9] } }, 'COMPANY_ACCESS'],
    [{ baseContext: { allowed_company_ids: 'all' } }, 'COMPANY_CONTEXT'],
    [{ baseContext: { allowed_company_ids: null } }, 'COMPANY_CONTEXT'],
    [{ companies: [] }, 'COMPANY_CONTEXT'],
    [{ companies: [1, 1] }, 'COMPANY_CONTEXT'],
    [{ companies: [9] }, 'COMPANY_ACCESS'],
    [{ companies: [0] }, 'INVALID_RECORD_ID'],
    [{ baseContext: { force_company: 1 } }, 'COMPANY_CONTEXT'],
  ])('rejects %j', async (options, code) => {
    await expect(readAuthorizedCompanyContext(client().connection(), options)).rejects.toMatchObject({ code });
  });

  it('rejects an unreadable authorization', async () => {
    await expect(readAuthorizedCompanyContext(client(false).connection())).rejects.toMatchObject({ code: 'COMPANY_ACCESS' });
  });
});
